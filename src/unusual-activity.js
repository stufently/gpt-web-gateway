// ChatGPT's anti-abuse notice: "Our systems have detected unusual activity coming from your
// system. Please try again later." It replaces the answer (text or image) when the account
// sends too much too fast — on 2026-12-06 three parallel generation streams drew it for
// hours. The page then shows no progress, so before this module every such turn burned the
// whole budget and ended as `timeout` (504); three in a row tripped the infra failure streak
// and /health/live restarted the pod, which does not help with an upstream throttle.
//
// The notice is a rate limit and is reported as one: code `rate_limit`, HTTP 429 with
// Retry-After / `retry_after`, the global cooldown armed. `rate_limit` is a healthy failure
// for liveness (see progress.js), so the pod is left alone.
//
// The same pattern is inlined in imageOutcomePredicate (src/chatgpt.js), which runs inside
// the page and cannot import this module — keep the two in sync.
const UNUSUAL_ACTIVITY_RE = /unusual activity (coming )?from your (system|device|network|computer)|обнаружил[аи]? необычн\S* активност/i;

// Same guards as detectTierLimit: the caller's own prompt (also on the page) and any line
// already on the page before this turn are not a fresh notice.
function detectUnusualActivity(pageText, { prompt = '', seen = '' } = {}) {
  const text = String(pageText || '');
  if (!text) return null;
  const flat = (s) => String(s || '').toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
  // Prompt lines are compared whole: a prompt that quotes the notice inside a longer line
  // must not hide a real notice on its own line.
  const echoed = new Set(String(prompt || '').split('\n').map(flat).filter(Boolean));
  const before = flat(seen);
  for (const raw of text.split('\n')) {
    const line = flat(raw);
    if (!line || !UNUSUAL_ACTIVITY_RE.test(line)) continue;
    if (echoed.has(line)) continue;
    if (before && before.includes(line)) continue;
    return { text: raw.trim().replace(/\s+/g, ' ').slice(0, 300) };
  }
  return null;
}

// The message must contain "rate limit": classifyError and handleRateLimitError
// (src/routes/images.js) key on it, and the latter arms the cooldown from it.
function unusualActivityError(modelMessage) {
  const err = new Error('ChatGPT rate limit reached: unusual activity detected, try again later');
  err.code = 'rate_limit';
  err.unusualActivity = true;
  if (modelMessage) err.modelMessage = String(modelMessage).trim();
  return err;
}

module.exports = { UNUSUAL_ACTIVITY_RE, detectUnusualActivity, unusualActivityError };
