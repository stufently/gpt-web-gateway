// The ChatGPT "Intelligence" tier registry.
//
// Extracted from chatgpt.js so the mapping can be unit-tested without loading Playwright and
// the whole adapter. The two maps are mutual inverses and a test pins that: a mode present in
// one and missing from the other is precisely how Extra High and Pro used to be silently
// downgraded to `extended` — and then actively switched back down in the UI.
//
// API mode ←→ UI level:
//   instant    ←→ Instant
//   standard   ←→ Medium
//   extended   ←→ High
//   extra_high ←→ Extra High   — GONE from the 2026-12 six-position track: the walk reports it
//                               as not offered. With TIER_FALLBACK_EXTRA_HIGH=extended (set on
//                               the production deployment) it is served on High, verified, and
//                               marked in applied.thinking_fallback; without it, unverified.
//   pro        ←→ Pro
//
// Availability is PLAN-DEPENDENT: Plus exposes only the lower three. A tier that is not in
// the menu cannot be clicked; the adapter reports that as `unsupported` rather than treating
// it as a broken session.
const MODE_TO_LEVEL = {
  instant: 'instant',
  standard: 'medium',
  extended: 'high',
  extra_high: 'veryhigh',
  pro: 'pro',
};

const LEVEL_TO_MODE = {
  instant: 'instant',
  medium: 'standard',
  high: 'extended',
  veryhigh: 'extra_high',
  pro: 'pro',
};

// Modes that count as "reasoning effort was engaged" in the API echo block. Leaving this as
// `mode === 'extended'` reported effort:false for the two highest settings the product has.
const HIGH_EFFORT_MODES = new Set(['extended', 'extra_high', 'pro']);

// ---------------------------------------------------------------------------
// Slider geometry (2026-08 UI)
// ---------------------------------------------------------------------------
// ChatGPT replaced the named "Интеллект" dropdown with a POSITIONAL slider: the composer pill
// opens a popover holding an "Advanced ›" link and a track with one tick per tier. There are no
// menu items left to click by name, so a tier is now addressed by its INDEX on that track.
// This list is the only place the order is written down — weakest position first, matching the
// track left-to-right.
const LEVEL_ORDER = ['instant', 'medium', 'high', 'veryhigh', 'pro'];

// How many positions the track offers is PLAN-DEPENDENT (Plus renders three, Pro five). Fewer
// positions always means the TOP tiers are absent — the weak end is common to every plan — so
// indexes count from the START of LEVEL_ORDER.
//
// A level beyond the track's range returns null, i.e. "this account cannot select that tier".
// Clamping to the nearest position instead would be the same silent downgrade the named menu
// used to produce: asking for Pro on a 3-position track would quietly select High and report
// it as a success.
function levelIndex(level, positions = LEVEL_ORDER.length) {
  const i = LEVEL_ORDER.indexOf(level);
  if (i < 0 || !Number.isFinite(positions) || i >= positions) return null;
  return i;
}

function levelAtIndex(index, positions = LEVEL_ORDER.length) {
  if (!Number.isInteger(index) || index < 0) return null;
  if (index >= positions || index >= LEVEL_ORDER.length) return null;
  return LEVEL_ORDER[index];
}

// ---------------------------------------------------------------------------
// Slider position LABELS (2026-12 UI)
// ---------------------------------------------------------------------------
// On 2026-12-14 the track grew to six positions and stopped being one model: the popover header
// above the thumb now names model AND effort for the current position, and the positions are
// (left to right, as captured live 2026-12-18):
//
//   0 "6.2 Sol Instant"   1 "6.2 Sol Medium"   2 "6.2 Sol High"
//   3 "6.3 Astra Light"   4 "6.3 Astra Medium" 5 "6.3 Astra Pro"
//
// "Medium" appears TWICE and "Extra High" is gone, so an index can no longer be derived from
// LEVEL_ORDER at all. A tier is found by READING the header at each position instead, and the
// leftmost position whose effort word is the tier wins — "medium" is the 6.2 one, not the 6.3
// one further right. `aria-valuetext` is empty on this widget, hence the header.

// Effort word → internal level. Same vocabulary as the pill matchers in chatgpt.js (EN + RU);
// words with no API mode ("light") parse fine and simply map to no level.
const SLIDER_EFFORTS = [
  ['veryhigh', /^(extra high|very high|очень высок[а-яё]*)$/i],
  ['instant', /^(instant|мгновенн[а-яё]*)$/i],
  ['medium', /^(medium|средн[а-яё]*)$/i],
  ['high', /^(high|высокий)$/i],
  ['pro', /^pro( расширенн[а-яё]*| extended)?$/i],
  [null, /^(light|лёгк[а-яё]*|легк[а-яё]*)$/i],
];
// "<version> <model> <effort>" — "6.2 Sol Medium", "GPT-6.3 Astra Pro". The model token is
// optional so a bare "6 Pro" still parses.
const SLIDER_LABEL_RE = /^(?:gpt-)?(\d[\d.]*)\s+(.+)$/i;

// Parse one header line. Returns { label, model, effort, level } or null when the line is not a
// position label at all (null, not a guess: an unreadable label must never select a tier).
function parseSliderLabel(text) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  if (!line || line.length > 60) return null;
  const m = SLIDER_LABEL_RE.exec(line);
  if (!m) return null;
  // The whole tail as the effort FIRST ("6 Pro", "6 Extra High" — trying "<model> <effort>"
  // first read the latter as model "extra" + effort "high"), then "<model> <effort>".
  const words = m[2].split(' ');
  const tries = words.length > 1 ? [[null, m[2]], [words[0], words.slice(1).join(' ')]] : [[null, m[2]]];
  for (const [model, rest] of tries) {
    const effort = rest.toLowerCase().trim();
    const hit = SLIDER_EFFORTS.find(([, rx]) => rx.test(effort));
    if (hit) {
      return {
        label: line,
        model: `${m[1]}${model ? ` ${model.toLowerCase()}` : ''}`,
        effort,
        level: hit[0],
      };
    }
  }
  return null;
}

// First parseable label among candidate lines (the header block also holds e.g. "Consumes
// usage faster" under Pro). Model and effort may also be rendered as separate block elements,
// i.e. separate innerText lines ("6.2 Sol" / "High"), so adjacent pairs are tried as well.
function pickSliderLabel(lines) {
  const list = (lines || []).map((l) => String(l || ''));
  for (const l of list) {
    const parsed = parseSliderLabel(l);
    if (parsed) return parsed;
  }
  for (let i = 0; i + 1 < list.length; i++) {
    const parsed = parseSliderLabel(`${list[i]} ${list[i + 1]}`);
    if (parsed) return parsed;
  }
  return null;
}

// Which text lines around the thumb may hold its label. `ancestors` is what the page reported
// for each ancestor of the thumb, nearest first: { lines, textLength, isRoot }.
//
// Inside a recognised popover root every level up to the root counts — the popover is our UI.
// WITHOUT a root nothing bounds the climb to the slider, and an ancestor that is a page-level
// container carries the conversation, where a message can contain "6.2 Sol Medium" verbatim
// (Codex review). So the unrooted climb stops at CAPTION_UNROOTED_DEPTH levels and at the first
// ancestor whose text is too long to be a control.
const CAPTION_MAX_LINES = 20;
const CAPTION_UNROOTED_DEPTH = 4;
const CAPTION_UNROOTED_MAX_CHARS = 400;

function pickCaptionLines(ancestors, { inPopover = false } = {}) {
  const out = [];
  const list = Array.isArray(ancestors) ? ancestors : [];
  for (let depth = 0; depth < list.length && out.length < CAPTION_MAX_LINES; depth++) {
    const a = list[depth] || {};
    if (!inPopover) {
      if (depth >= CAPTION_UNROOTED_DEPTH) break;
      if (!(a.textLength <= CAPTION_UNROOTED_MAX_CHARS)) break;
    }
    for (const l of Array.isArray(a.lines) ? a.lines : []) if (!out.includes(l)) out.push(l);
    if (a.isRoot) break;
  }
  return out.slice(0, CAPTION_MAX_LINES);
}

// Labels already seen per track length: index → label text. A position's label is only shown
// while the thumb sits on it, so without this every request would sweep the whole track. It is
// a cache, never the authority: every step re-reads the header and a disagreement drops it.
//
// It also EXPIRES (Codex review): "this tier is not on the track" answered from the map would
// otherwise hold forever, and the map only re-checks positions the thumb actually passes. After
// SLIDER_MEMO_TTL_MS the next walk re-reads the whole track.
const SLIDER_MEMO_TTL_MS = 10 * 60 * 1000;
const sliderMemo = new Map(); // positions -> { at, map: Map(index -> label) }

function memoFor(positions, now = Date.now()) {
  const entry = sliderMemo.get(positions);
  if (entry && now - entry.at <= SLIDER_MEMO_TTL_MS) return entry.map;
  const fresh = { at: now, map: new Map() };
  sliderMemo.set(positions, fresh);
  return fresh.map;
}

function liveMemos(now = Date.now()) {
  return [...sliderMemo.entries()]
    .filter(([, e]) => now - e.at <= SLIDER_MEMO_TTL_MS)
    .map(([positions, e]) => [positions, e.map]);
}

// Leftmost index whose label is `level`, but only when every index left of it is known —
// otherwise an unseen position further left could be the real answer. Returns
// { index } | { absent: true } (all positions known, none matches) | null (not enough known).
function resolveFromMemo(memo, positions, level) {
  for (let i = 0; i < positions; i++) {
    if (!memo.has(i)) return null;
    const parsed = parseSliderLabel(memo.get(i));
    if (parsed && parsed.level === level) return { index: i };
  }
  return { absent: true };
}

// Walk the slider to `level` by its labels. `io` is the page seam:
//   io.read()       → { index, positions, label: string|null } | null
//   io.press(key)   → 'ArrowLeft' | 'ArrowRight'
// Result: { status: 'selected' | 'not-offered' | 'inconclusive', index, label, moves, seen }.
//
// - 'selected' only when the header at the final position READS as the level.
// - 'not-offered' only when every position was read with a parseable label and none is the
//   level; the thumb is put back where it started, so the turn does not silently run on
//   whatever position the sweep ended on (the far right is Pro — "consumes usage faster").
// - anything else (thumb refuses to move, a label that does not parse) is 'inconclusive'.
async function walkSliderToLevel(io, level, { maxMoves, now = Date.now() } = {}) {
  let s = await io.read();
  if (!s || !Number.isInteger(s.index) || !(s.positions >= 2)) {
    return { status: 'inconclusive', reason: 'no-slider', moves: 0, seen: [] };
  }
  const positions = s.positions;
  const startIndex = s.index;
  const memo = memoFor(positions, now);
  const budget = Number.isFinite(maxMoves) ? maxMoves : positions * 4 + 4;
  let moves = 0;
  let unreadable = false;
  let jumped = false;   // a key moved the thumb by more than one position
  // A read after a key press failed: the thumb may have moved, but `s` still holds the last
  // position we SAW. From here nothing about the thumb can be claimed — least of all that it
  // was put back (Codex review: a stale `s` reported restored=true for a thumb that had moved).
  let lost = false;
  let dropped = false;  // a header disagreed with the map during this walk

  const record = (st) => {
    if (!st.label) { unreadable = true; return; }
    const known = memo.get(st.index);
    // The UI changed under us: everything we believed about the other positions is suspect.
    if (known !== undefined && known !== st.label) { memo.clear(); dropped = true; }
    memo.set(st.index, st.label);
  };
  const isTarget = (st) => {
    const parsed = st && parseSliderLabel(st.label);
    return !!parsed && parsed.level === level;
  };
  // One step; returns false when the thumb did not move (end of track or refused).
  const step = async (dir) => {
    if (lost || moves >= budget) return false;
    await io.press(dir > 0 ? 'ArrowRight' : 'ArrowLeft');
    moves++;
    const next = await io.read();
    if (!next || !Number.isInteger(next.index)) { lost = true; return false; }
    if (next.index === s.index) return false;
    // One key = one position. Anything else skipped a label we never read, so neither "first
    // match from the left" nor "not on the track" can be claimed any more (Codex review).
    const expected = s.index + (dir > 0 ? 1 : -1);
    s = next;
    record(s);
    if (s.index !== expected) { jumped = true; return false; }
    return true;
  };
  const moveTo = async (index) => {
    while (s.index !== index) {
      if (!await step(index > s.index ? 1 : -1)) return false;
    }
    return true;
  };
  const result = (status, extra = {}) => ({
    status, index: s.index, label: s.label || null, moves,
    seen: Array.from({ length: positions }, (_, i) => memo.get(i) || null), ...extra,
  });
  // A walk that cannot put the thumb back is never 'not-offered': the turn would run on
  // whatever position it stopped at (possibly Pro) while the caller sees a clean "unsupported".
  const giveUp = async (status, reason) => {
    if (lost) return result('inconclusive', { reason: `${reason}+lost-read`, restored: false });
    await moveTo(startIndex);
    if (lost) return result('inconclusive', { reason: `${reason}+lost-read`, restored: false });
    const restored = s.index === startIndex;
    if (!restored) return result('inconclusive', { reason: `${reason}+not-restored`, restored });
    return result(status, { reason, restored });
  };

  record(s);

  // Fast path: the cache knows where the level is (or that it is not on this track).
  const known = resolveFromMemo(memo, positions, level);
  if (known && known.absent && !unreadable) return result('not-offered', { reason: 'memo' });
  if (known && Number.isInteger(known.index)) {
    if (s.index === known.index && isTarget(s)) return result('selected');
    // A header that disagreed on the way means the track changed: the remembered index may no
    // longer be the LEFTMOST match (a new "Sol Medium" left of the remembered "Astra Medium"),
    // so the target is only confirmed by a full sweep (Codex review).
    dropped = false;
    if (await moveTo(known.index) && !dropped && isTarget(s)) return result('selected');
    // The cache lied or the thumb stuck — fall through to a full sweep with a clean slate.
    memo.clear();
    record(s);
    jumped = false;
  }

  // Full sweep: to the left end, then right until the first matching label. "First" only counts
  // when every position left of it was READ: an unreadable "6.2 Sol Medium" must not let the
  // walk settle on "6.3 Astra Medium" and report it verified (Codex review).
  while (await step(-1)) { /* walk left, recording labels */ }
  if (lost || s.index !== 0) return giveUp('inconclusive', 'stuck-left');
  // Skipping positions on the way LEFT is harmless: the sweep reads them on the way right.
  jumped = false;
  unreadable = !s.label;
  if (isTarget(s)) return result('selected');
  while (await step(1)) {
    if (isTarget(s)) {
      if (unreadable) return giveUp('inconclusive', 'unreadable-before-match');
      return result('selected');
    }
  }
  if (lost) return giveUp('inconclusive', 'lost-read');
  if (jumped) return giveUp('inconclusive', 'skipped-position');
  if (s.index !== positions - 1) return giveUp('inconclusive', 'stuck-right');
  if (unreadable) return giveUp('inconclusive', 'unreadable-label');
  return giveUp('not-offered', 'sweep');
}

// Does the pill text agree with the position the slider would pick for `level`? Two positions
// can share an effort word ("6.2 Sol Medium" / "6.3 Astra Medium") and the pill matcher only
// sees the effort, so without this an account left on the 6.3 Medium would count as already
// on `standard`. With no complete knowledge of the track there is nothing to contradict the
// pill, so it agrees.
//
// `strict` decides what "nothing known yet" means. The "already on this tier, skip the menu"
// shortcut is strict: right after a restart an account left on the 6.3 Medium would otherwise be
// accepted as `standard` without ever opening the slider (Codex review) — one walk then teaches
// the map. Verification AFTER a walk is lenient: the walk itself just read the header, and the
// legacy index path has no labels to compare against.
function pillAgreesWithSlider(pillText, level, { strict = false, now = Date.now() } = {}) {
  const pill = parseSliderLabel(pillText);
  if (!pill || pill.level !== level) return true;   // plain "medium": nothing to disambiguate
  for (const [positions, memo] of liveMemos(now)) {
    const hit = resolveFromMemo(memo, positions, level);
    if (hit && Number.isInteger(hit.index)) {
      const want = parseSliderLabel(memo.get(hit.index));
      return !!want && want.model === pill.model;
    }
  }
  return !strict;
}

// ---------------------------------------------------------------------------
// Automatic downgrade when a tier is not actually available
// ---------------------------------------------------------------------------
// Pro has its own quota and it runs out. Before this, a `pro` request that the account
// could no longer serve produced whatever the composer pill happened to show (usually
// the previous chat's level) with `thinking_verified: false` — i.e. the caller silently
// got a weaker answer than any tier it would have chosen deliberately.
//
// The fallback is one hop and explicit: pro → extra_high, the next tier down. It is NOT
// a general "retry everything cheaper" policy; by default a request for extra_high that fails
// stays a failure, because the caller asking for it has no cheaper intent to infer. The
// 2026-12 UI has no Extra High at all, so deployments on it set TIER_FALLBACK_EXTRA_HIGH=extended
// (and pro then chains pro → extra_high → extended, the middle hop answered from the map).
const DEFAULT_TIER_FALLBACKS = { pro: 'extra_high' };

// Per-tier override, e.g. TIER_FALLBACK_PRO=extended. An empty value or off/none/false
// disables the downgrade for that tier and restores the old "report what the UI shows"
// behavior.
const DISABLED_FALLBACK = new Set(['', 'off', 'none', 'no', 'false', '0', 'disable', 'disabled']);

function fallbackFor(mode, env = process.env) {
  const raw = env[`TIER_FALLBACK_${String(mode).toUpperCase()}`];
  if (raw === undefined) return DEFAULT_TIER_FALLBACKS[mode] || null;
  const s = String(raw).toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (DISABLED_FALLBACK.has(s)) return null;
  if (!MODE_TO_LEVEL[s]) {
    console.warn(`[tiers] TIER_FALLBACK_${String(mode).toUpperCase()}="${raw}" is not a known mode — using default`);
    return DEFAULT_TIER_FALLBACKS[mode] || null;
  }
  return s;
}

// Ordered list of tiers to try for a requested mode, best first. Cycle-safe: a mistyped
// env pair (pro→extra_high, extra_high→pro) yields each tier once instead of hanging.
function fallbackChainFor(mode, env = process.env) {
  const chain = [];
  let cur = mode;
  while (cur && MODE_TO_LEVEL[cur] && !chain.includes(cur)) {
    chain.push(cur);
    cur = fallbackFor(cur, env);
  }
  return chain.length ? chain : [mode];
}

// Wording that marks a menu item as quota-limited rather than merely missing. Used ONLY
// to label the reason in logs and metrics — never to decide a downgrade on its own. A
// regex over UI copy is far too weak a basis for refusing to click the tier the caller
// paid for; the decision comes from an explicit aria-disabled item or from the pill not
// moving after the click.
const LIMIT_HINT_RE = /(limit|лимит|исчерпан|недоступ|unavailable|resets?\b|upgrade|обновит)/i;

const DEFAULT_COOLDOWN_MS = 900 * 1000;

// ChatGPT can also reveal the exhausted quota only AFTER the prompt is sent: the tier stays
// selectable, the turn produces no answer, and a notice appears instead. Patterns are
// deliberately narrow (the tier word AND limit wording in one phrase) because the check runs
// against page text that already contains the caller's own prompt.
const TIER_LIMIT_PATTERNS = [
  /(reached|hit|used)\s+(all\s+)?(your|the)\s+[^.\n]{0,30}\bpro\b[^.\n]{0,30}(limit|quota)/i,
  /\bpro\b[^.\n]{0,40}(limit reached|limit is reached|quota (?:is )?(?:reached|exhausted))/i,
  /(limit|quota)[^.\n]{0,40}\bpro\b[^.\n]{0,40}(reached|exhausted|reset)/i,
  /(достигл[аи]?|исчерпан[аоы]?|закончил[аси]{0,3})[^.\n]{0,40}\bpro\b/i,
  /\bpro\b[^.\n]{0,40}(лимит[^.\n]{0,20}(исчерпан|закончил|достигн)|исчерпан)/i,
  /лимит[^.\n]{0,20}\bpro\b/i,
];

// Returns the tier whose limit the page is reporting, or null.
//
// Three guards, because the input is page text that also contains the caller's own prompt
// AND, on a continued conversation, everything said before:
//   - `armedFor` restricts the check to the tier we actually ran on;
//   - `prompt` is subtracted, so asking Pro to "расскажи, как работают лимиты Pro" cannot
//     abort its own request. Without this the loose patterns matched the question itself;
//   - `seen` (the page text captured BEFORE this turn) is subtracted, so a notice from an
//     earlier turn cannot kill every following request in the same conversation.
function detectTierLimit(pageText, armedFor, { prompt = '', seen = '' } = {}) {
  if (armedFor !== 'pro') return null;
  const text = String(pageText || '');
  if (!text) return null;
  const flat = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const echoed = flat(prompt);
  const before = flat(seen);
  for (const raw of text.split('\n')) {
    const line = flat(raw);
    if (!line) continue;
    if (!TIER_LIMIT_PATTERNS.some((rx) => rx.test(line))) continue;
    // The line is (part of) what we just sent — the user bubble, not a notice.
    if (echoed && echoed.includes(line)) continue;
    // ...or it was already on the page before we sent anything.
    if (before && before.includes(line)) continue;
    return { tier: 'pro', text: raw.trim().replace(/\s+/g, ' ').slice(0, 300) };
  }
  return null;
}

function cooldownMs(env = process.env) {
  const raw = String(env.TIER_UNAVAILABLE_COOLDOWN_SEC ?? '').trim();
  // An EMPTY value means "not configured" — Number('') is 0, which would have silently
  // disabled the memo for the very common `VAR=""` in a k8s manifest.
  if (!raw) return DEFAULT_COOLDOWN_MS;
  const n = Number(raw);
  // An explicit 0 disables the memo (probe the tier on every request); garbage keeps the default.
  if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  console.warn(`[tiers] TIER_UNAVAILABLE_COOLDOWN_SEC="${raw}" is not a number — using ${DEFAULT_COOLDOWN_MS / 1000}s`);
  return DEFAULT_COOLDOWN_MS;
}

// Remembers "this tier was not available just now" so a run of pro requests does not each
// pay ~2-4 s of opening the menu and failing to select. Availability is an ACCOUNT property,
// so this deliberately survives page and browser-context rebuilds; only time or a verified
// selection clears it.
const unavailable = new Map(); // mode -> { until, reason }
const strikes = new Map();     // `${mode}\0${slotId}` -> { reason, count }
const fallbacks = new Map();   // "from>to" -> count

// Consecutive observations are per tab. Two slots watching the same tier must not
// add their failures together, and one slot's success at selecting it must not
// wipe the other's series. The memo itself stays account-wide.
function strikeKey(mode, slotId) {
  const id = Number.isInteger(slotId) ? slotId : 0;
  return `${mode}\0${id}`;
}

function slotIdFrom(opts) {
  if (Number.isInteger(opts)) return opts;
  if (opts && Number.isInteger(opts.slotId)) return opts.slotId;
  return 0;
}

function clearStrikes(mode) {
  const prefix = `${mode}\0`;
  for (const key of [...strikes.keys()]) {
    if (key.startsWith(prefix)) strikes.delete(key);
  }
}

const tierAvailability = {
  markUnavailable(mode, reason, { env = process.env, now = Date.now() } = {}) {
    const ttl = cooldownMs(env);
    if (ttl <= 0) return;
    unavailable.set(mode, { until: now + ttl, reason: reason || 'unavailable' });
  },
  // Record evidence that a tier is unavailable and memoize it only once `stickyAfter`
  // consecutive observations agree. A single unverified click is a weak signal — Playwright
  // and the ChatGPT UI both produce them transiently, and a 15-minute memo on that basis
  // would downgrade every Pro request for a quarter of an hour over one flake (Codex review).
  // Absence of the item is nearly as weak on its own: the menu counts as "open" at two
  // visible levels, so an incomplete render looks exactly like a missing tier.
  noteUnavailable(mode, reason, opts = {}) {
    const { stickyAfter = 1, env = process.env, now = Date.now() } = opts;
    const slotId = slotIdFrom(opts);
    // A reason that never memoizes still BREAKS the streak — "consecutive" has to mean
    // consecutive. Returning early here made not-offered → click-not-applied → not-offered
    // count as two agreeing observations (Codex review).
    const key = strikeKey(mode, slotId);
    if (!Number.isFinite(stickyAfter)) {
      strikes.delete(key);
      return 0;
    }
    const prev = strikes.get(key);
    const count = prev && prev.reason === reason ? prev.count + 1 : 1;
    strikes.set(key, { reason, count });
    if (count >= stickyAfter) this.markUnavailable(mode, reason, { env, now });
    return count;
  },
  strikesFor(mode, opts) {
    const entry = strikes.get(strikeKey(mode, slotIdFrom(opts)));
    return entry ? entry.count : 0;
  },
  // A verified selection is proof the tier is back for the account — clear the memo
  // immediately. Only this slot's series ends. A neighbour that has not selected the
  // tier keeps its own count, or one success would erase the other's observations.
  markAvailable(mode, opts) {
    unavailable.delete(mode);
    strikes.delete(strikeKey(mode, slotIdFrom(opts)));
  },
  isCoolingDown(mode, { now = Date.now() } = {}) {
    const entry = unavailable.get(mode);
    if (!entry) return false;
    if (entry.until <= now) {
      unavailable.delete(mode);
      // Evidence expires with the memo: a fresh window needs fresh confirmations, otherwise
      // one sighting after every expiry re-blocks the tier forever.
      clearStrikes(mode);
      return false;
    }
    return true;
  },
  reasonFor(mode) {
    const entry = unavailable.get(mode);
    return entry ? entry.reason : null;
  },
  recordFallback(from, to) {
    const key = `${from}>${to}`;
    fallbacks.set(key, (fallbacks.get(key) || 0) + 1);
  },
  snapshot({ now = Date.now() } = {}) {
    return {
      cooldowns: [...unavailable.entries()]
        .filter(([, v]) => v.until > now)
        .map(([mode, v]) => ({ mode, seconds_left: Math.round((v.until - now) / 1000), reason: v.reason })),
      fallbacks: [...fallbacks.entries()].map(([key, count]) => {
        const [from, to] = key.split('>');
        return { from, to, count };
      }),
    };
  },
  // Tests only — module state must not leak between cases.
  _reset() {
    unavailable.clear();
    strikes.clear();
    fallbacks.clear();
  },
};

module.exports = {
  MODE_TO_LEVEL,
  LEVEL_TO_MODE,
  HIGH_EFFORT_MODES,
  LEVEL_ORDER,
  levelIndex,
  levelAtIndex,
  parseSliderLabel,
  pickSliderLabel,
  pickCaptionLines,
  walkSliderToLevel,
  pillAgreesWithSlider,
  _resetSliderMemo: () => sliderMemo.clear(),
  DEFAULT_TIER_FALLBACKS,
  fallbackFor,
  fallbackChainFor,
  LIMIT_HINT_RE,
  detectTierLimit,
  cooldownMs,
  DEFAULT_COOLDOWN_MS,
  tierAvailability,
};
