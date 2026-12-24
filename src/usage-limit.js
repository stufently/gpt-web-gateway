// The usage limit of the reasoning modes (Standard / High / Extra High).
//
// Every mode above Instant draws on an allowance of its own; when it runs out ChatGPT refuses
// those turns while Instant keeps working. That is NOT a limit on the account: it is reported
// as `reasoning_limit` (HTTP 502) and never arms the global cooldown. Pro keeps its own older
// path (`tier_limit`, src/chatgpt-tiers.js).
//
// Everything here is an ALLOW-LIST. ChatGPT does not document the wording, so a text that is
// not positively recognised as a usage limit stays what it was before — a 429 is `rate_limit`
// and arms the global cooldown. A throttle ("too many requests", "unusual activity") must
// never be read as a usage limit: that cooldown is what protects the account.
const { cooldownMs } = require('./chatgpt-tiers');

const REASONING_MODES = new Set(['standard', 'extended', 'extra_high']);

// The anti-abuse notices.
const ABUSE_RE = /unusual activity|необычн\S* активност|too many requests|слишком много запросов|too (?:fast|quickly)|slow(?:ing)? down|помедленн|слишком (?:часто|быстро)|temporarily (?:limited|restricted|blocked)|suspicious|подозрительн|access to your (?:account|conversations)/i;
// How often one may ask. Like the notices, wins over everything below, a machine code included.
const FREQUENCY_RE = /\brequests?\b|запрос|rate.?limit|\b(?:per|every|each) (?:\d+ )?(?:second|minute|hour)s?\b|в (?:секунду|минуту|час)(?![а-яё])/i;
// The pace alone, for page text: there "request" is an ordinary word.
const PACE_RE = /rate.?limit|\b(?:per|every|each) (?:\d+ )?(?:second|minute|hour)s?\b|в (?:секунду|минуту|час)(?![а-яё])/i;
// Beside a quota code "requests" may just be the unit of the allowance; a pace in it still counts.
const REQUEST_PACE_RE = /\brequests? an? (?:second|minute|hour)\b/i;
const isThrottle = (text) => ABUSE_RE.test(text) || FREQUENCY_RE.test(text);
// Another feature's limit.
const OTHER_FEATURE_RE = /\b(?:image|images|picture|file|files|upload|uploads|attachment|attachments|voice|video|memory|storage|project|projects|deep research|agent|length|context|character|characters)\b|изображени|картин|файл|вложени|голос|памят/i;

const USAGE_LIMIT_PATTERNS = [
  /\byou(?:'ve| have)? (?:reached|hit|used up|exceeded) (?:all )?(?:of )?(?:your|the|our)\b[^.\n]{0,60}\b(?:limit|cap|quota|allowance)\b/i,
  /\busage (?:limit|cap|quota) (?:has been |was |is )?(?:reached|exceeded|hit|exhausted)\b/i,
  /вы (?:достигли|исчерпали|израсходовали)[^.\n]{0,60}(?:лимит|квот)/i,
  /лимит[^.\n]{0,40}(?:исчерпан|достигнут|закончил)/i,
];
// On an image turn "you've reached your limit" is most likely the image allowance, which IS a
// global stop. Only a notice that names usage or a reasoning mode counts there.
const NAMES_REASONING_RE = /\busage (?:limit|cap)\b|\b(?:thinking|reasoning|medium|extra.?high|high)\b|лимит\S* использования|размышлен|рассужден/i;
// Machine-readable codes of a 429 body. Any other code is not a usage limit, whatever the wording.
const CODE_RE = /"code"\s*:\s*"([^"]+)"/gi;
const USAGE_CODES = new Set(['model_cap_exceeded', 'usage_limit_reached', 'usage_limit_exceeded']);

const flat = (s) => String(s || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

function isUsageLimitText(text, { image = false, pro = false } = {}) {
  const line = flat(text);
  if (!line || isThrottle(line) || OTHER_FEATURE_RE.test(line)) return false;
  // The Pro notice belongs to detectTierLimit, except in the 429 body of a Pro turn.
  if (!pro && /\bpro\b/i.test(line)) return false;
  if (image && !NAMES_REASONING_RE.test(line)) return false;
  return USAGE_LIMIT_PATTERNS.some((rx) => rx.test(line));
}

// Page text. A notice is a short line of its own that OPENS with the limit wording, so a
// reasoning summary or a prompt discussing limits does not qualify. The caller's own prompt and
// everything already on the page before this turn are subtracted, as in detectTierLimit.
const NOTICE_START_RE = /^(?:you(?:'ve| have)? |usage |вы |лимит)/i;
const NOTICE_MAX_CHARS = 300;

function detectUsageLimit(pageText, mode, { prompt = '', seen = '', image = false, cut = false } = {}) {
  if (!REASONING_MODES.has(mode)) return null;
  // Lines end where the composer ends them (promptLines), a bare CR included.
  const split = (s) => String(s || '').split(/\r\n?|\n/);
  const lines = (s) => split(s).map(flat).filter(Boolean);
  // Whole lines: a prompt that merely quotes the notice must not hide a real one.
  const known = new Set([...lines(prompt), ...lines(seen)]);
  // The first line of a tail cut by length may be the end of a longer one, e.g. of the prompt.
  const [first, ...rest] = split(pageText);
  const piece = cut ? flat(first) : '';
  const quoted = piece && [...known].some((line) => line.endsWith(piece));
  const whole = lines(cut ? rest.join('\n') : pageText).filter((line) => !known.has(line));
  // A throttle or a pace ("10 messages per minute") anywhere in the new text outranks the limit.
  // On purpose: prose naming a pace may hide a real limit and leave a timeout, which is safer than
  // sending on while throttled.
  const fresh = piece && !quoted ? [piece, ...whole] : whole;
  if (fresh.some((line) => ABUSE_RE.test(line) || PACE_RE.test(line))) return null;
  const hit = whole.find((line) => line.length <= NOTICE_MAX_CHARS
    && NOTICE_START_RE.test(line) && isUsageLimitText(line, { image }));
  return hit ? { mode, text: hit } : null;
}

// The WHOLE body of a refused conversation POST (HTTP 429): a throttle named at its end counts.
// Empty or unread body → null.
function detectUsageLimitBody(body, { pro = false } = {}) {
  // JSON escapes are decoded first: a throttle with an escaped line break in it is still one.
  const text = flat(String(body || '')
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\[nrt]/g, ' '));
  if (!text || ABUSE_RE.test(text) || PACE_RE.test(text) || REQUEST_PACE_RE.test(text)) return null;
  const codes = [...text.matchAll(CODE_RE)].map((m) => m[1].toLowerCase());
  if (codes.length) return codes.every((code) => USAGE_CODES.has(code)) ? { text } : null;
  if (isThrottle(text)) return null;
  // Judge the message only: the envelope's keys are not ChatGPT's wording.
  const message = (text.match(/"(?:message|detail)"\s*:\s*"((?:[^"\\]|\\.)*)/) || [])[1];
  const said = message || (text.startsWith('{') || text.startsWith('<') ? '' : text);
  return said && isUsageLimitText(said, { pro }) && !OTHER_FEATURE_RE.test(text) ? { text: said } : null;
}

const MONTH_OR_DAY_RE = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|январ|феврал|март|апрел|\bма[яй]\b|июн|июл|август|сентябр|октябр|ноябр|декабр|понедельник|вторник|сред[уы]|четверг|пятниц|суббот|воскресень/i;

// Milliseconds until the reset ChatGPT named, or null. A calendar date is NOT guessed at — the
// caller still gets the wording verbatim in model_message.
function parseUsageReset(text, now = Date.now()) {
  const msg = flat(text).toLowerCase();
  const clears = msg.match(/"(?:clears_in|resets_in_seconds|retry_after)"\s*:\s*(\d+)/);
  if (clears) return Number(clears[1]) * 1000;
  const relative = msg.match(/(?:\bin|через)\s+(\d+)\s*(day|дн|ден|hour|час|minute|min\b|минут)/);
  if (relative) {
    const unit = /^(?:day|дн|ден)/.test(relative[2]) ? 86400e3 : /^(?:hour|час)/.test(relative[2]) ? 3600e3 : 60e3;
    return Number(relative[1]) * unit;
  }
  if (MONTH_OR_DAY_RE.test(msg)) return null;
  const clock = msg.match(/(?:\bafter|\bat|\buntil|после|до|в)\s+(\d{1,2}):(\d{2})\s*(am|pm)?/);
  if (!clock) return null;
  let hours = Number(clock[1]);
  if (clock[3] === 'pm' && hours < 12) hours += 12;
  if (clock[3] === 'am' && hours === 12) hours = 0;
  const reset = new Date(now);
  reset.setHours(hours, Number(clock[2]), 0, 0);
  if (reset.getTime() <= now) reset.setDate(reset.getDate() + 1);
  return reset.getTime() - now;
}

// Which modes are known to be out of allowance. While an entry lives, a request for that mode
// is refused before anything is typed: re-sending into a known refusal is needless traffic. The
// window is short (TIER_UNAVAILABLE_COOLDOWN_SEC, 15 min) even when the reset is days away —
// the allowance can come back early, and one probe per window finds out.
const closed = new Map(); // mode -> { until, resetsAt, text }

const reasoningLimits = {
  note(mode, text, { env = process.env, now = Date.now() } = {}) {
    const resetMs = parseUsageReset(text, now);
    const resetsAt = resetMs === null ? null : now + resetMs;
    const ttl = cooldownMs(env);
    const entry = { until: resetsAt === null ? now + ttl : Math.min(now + ttl, resetsAt), resetsAt, text: flat(text).slice(0, 300) };
    if (entry.until > now) closed.set(mode, entry);
    return entry;
  },
  active(mode, now = Date.now()) {
    const entry = closed.get(mode);
    if (!entry) return null;
    if (entry.until > now) return entry;
    closed.delete(mode);
    return null;
  },
  snapshot(now = Date.now()) {
    return [...closed.keys()].map((mode) => [mode, this.active(mode, now)]).filter(([, e]) => e).map(([mode, e]) => ({
      thinking_mode: mode,
      refused_until: new Date(e.until).toISOString(),
      resets_at: e.resetsAt === null ? null : new Date(e.resetsAt).toISOString(),
    }));
  },
  _reset() { closed.clear(); },
};

// The message must never contain "rate limit": legacy matching arms the global cooldown on it.
function reasoningLimitError(mode, entry, { sent = true } = {}) {
  const reset = entry.resetsAt === null ? 'reset time not stated' : `resets at ${new Date(entry.resetsAt).toISOString()}`;
  const err = new Error(`ChatGPT usage limit reached for thinking_mode "${mode}" (${reset}${sent ? '' : '; not sent'}); instant is not affected`);
  err.code = 'reasoning_limit';
  err.thinkingMode = mode;
  err.resetsAt = entry.resetsAt;
  if (entry.text) err.modelMessage = entry.text;
  return err;
}

module.exports = {
  REASONING_MODES, isUsageLimitText, detectUsageLimit, detectUsageLimitBody, parseUsageReset,
  reasoningLimits, reasoningLimitError,
};
