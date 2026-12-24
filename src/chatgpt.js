const { getContext, saveSession, closeBrowser, browserFingerprint, maybeHideWebdriverOnPage } = require('./browser');
const { autoLogin } = require('./auto-login');
const {
  sessionHealth, createLoginThrottle, recordLoginFailure, decideSessionAction, shouldRebuildContext,
} = require('./session-health');
const { normalizeThinkingMode, envFlag } = require('./params');
const {
  looksLikeCloudflareChallenge, titleSettled, safeHeaders, nextLoadAction, retryGapMs,
  challengeGraceExpired, effectiveGapMs,
} = require('./cloudflare');
const { solveTurnstile } = require('./turnstile');
const {
  COMPOSER_SEL, COMPOSER_VISIBLE_SEL, SYSTEM_HINT_SEL, SEND_BUTTON_SEL, FILE_INPUT_SEL, ATTACHMENT_REMOVE_SEL,
  TIER_TRIGGER_SEL, TIER_TRIGGER_VISIBLE_SEL, TIER_CAPTION_RE, stripTierCaption, readComposerText,
} = require('./composer-dom');
const { SseAccumulator, parseSseBody, extractAssistantFromMapping, extractTurnAnswer, describeTurn, turnFingerprint, isValidConversationId } = require('./lib/conversation-read');
const { trimConversationData } = require('./lib/conversation-trim');
// Liveness heartbeat for /health/live — named `liveness` to avoid clashing with the
// local `progress` indicator object inside waitAndExtractImage.
const { progress: liveness } = require('./progress');
const { detectUnusualActivity, unusualActivityError } = require('./unusual-activity');
const {
  REASONING_MODES, isUsageLimitText, detectUsageLimit, detectUsageLimitBody, reasoningLimits, reasoningLimitError,
} = require('./usage-limit');
const fs = require('fs');
const crypto = require('crypto');

const CHATGPT_URL = 'https://chatgpt.com';

// Configurable timeouts (ChatGPT Image 2.0 thinking mode can take longer)
function safePositiveInt(envValue, defaultValue) {
  const n = parseInt(envValue, 10);
  return Number.isFinite(n) && n > 0 ? n : defaultValue;
}
function safeNonNegativeInt(envValue, defaultValue) {
  const n = Number(envValue);
  return String(envValue ?? '').trim() && Number.isInteger(n) && n >= 0 ? n : defaultValue;
}
const GENERATION_TIMEOUT_MS = safePositiveInt(process.env.GENERATION_TIMEOUT_SEC, 240) * 1000;
// Adaptive second-chance budget: applied only when first wait timed out AND we can
// still observe an active generation indicator (stop-button / "Creating image…").
const GENERATION_RETRY_TIMEOUT_MS = safePositiveInt(process.env.GENERATION_RETRY_TIMEOUT_SEC, 90) * 1000;
// Hard ceiling for the whole image wait (first window + all adaptive extensions).
// ChatGPT Pro image generation can take several minutes; as long as an active
// generation indicator (stop-button) keeps showing, we extend in RETRY-sized chunks
// up to this cap instead of giving up after a single extension.
const GENERATION_MAX_TIMEOUT_MS = safePositiveInt(process.env.GENERATION_MAX_TIMEOUT_SEC, 600) * 1000;
const CHAT_COMPLETION_TIMEOUT_MS = safePositiveInt(process.env.CHAT_COMPLETION_TIMEOUT_SEC, 360) * 1000;
// Cloudflare interstitial policy (see src/cloudflare.js for the measurements behind it).
// The challenge verdict is decided per navigation, so a fresh `goto` after a pause is the
// way through; sitting on the interstitial is not, and doing only that cost a 34-hour outage.
// Two, not more, on purpose. Both measured recoveries came on the SECOND navigation, and the
// whole sequence has to fit inside the caller's clock: page load + CHAT_COMPLETION_TIMEOUT_SEC
// (360) + CHAT_COMPLETION_RETRY_TIMEOUT_SEC (120) must stay under the ~600 s clients allow.
// That leaves ~90 s for the page, which fits two attempts (2 × grace + one gap = 75 s) and not
// three (157.5 s) — a budget too small for the configured attempts makes the last ones
// unreachable dead code, which is exactly what the first cut of this release shipped.
// scripts/test-cloudflare.js asserts both halves of that arithmetic.
const CF_LOAD_ATTEMPTS = safePositiveInt(process.env.CF_LOAD_ATTEMPTS, 2);
// Floor for starting (or continuing) a navigation: below this there is no point beginning one.
const MIN_LOAD_ATTEMPT_MS = 5000;
// What a retry needs reserved for itself before the gap is allowed to eat the rest of the
// budget: a navigation plus a look at the result. Bigger than the bare floor above, because a
// retry that gets 5 s to load ChatGPT is a retry in name only.
const RETRY_ATTEMPT_RESERVE_MS = 20000;
const CF_RETRY_GAP_MS = safePositiveInt(process.env.CF_RETRY_GAP_SEC, 45) * 1000;
// Grace before giving up on THIS navigation: a challenge that clears itself does so in
// seconds. Kept small on purpose — the budget belongs to the retries, not to the waiting.
const CF_CHALLENGE_GRACE_MS = safePositiveInt(process.env.CF_CHALLENGE_GRACE_SEC, 15) * 1000;
// Ceiling for one attempt at clicking the interactive checkbox, carved out of the same page
// budget as everything else. Kept well under a retry gap: the click is cheap, and the point is
// to try it BEFORE burning a navigation, not to replace the navigation with a long wait.
const CF_TURNSTILE_BUDGET_MS = safePositiveInt(process.env.CF_TURNSTILE_BUDGET_SEC, 20) * 1000;
// Below this a solve would be cut off mid-settle and report a false negative, so it is skipped
// and the budget goes to the retry that already exists.
const MIN_TURNSTILE_SOLVE_MS = 8000;
// Wall-clock ceiling for the whole retry sequence — navigations included, not just the waits.
// 90 s is what is left of a ~600 s client budget after CHAT_COMPLETION_TIMEOUT_SEC (360) and
// its adaptive extension (120). Raise it only together with the client/ingress timeouts;
// otherwise the request dies on the caller's clock while the server is still politely retrying.
const CF_LOAD_BUDGET_MS = safePositiveInt(process.env.CF_LOAD_BUDGET_SEC, 90) * 1000;
// Adaptive second-chance budget for text turns: applied only when the base wait
// elapsed AND ChatGPT is still actively streaming/thinking (stop-button visible).
// Mirrors GENERATION_RETRY_TIMEOUT_MS for image generation — extended/long reasoning
// can outlast the base window, and we'd rather wait than cut an in-progress answer.
const CHAT_COMPLETION_RETRY_TIMEOUT_MS = safePositiveInt(process.env.CHAT_COMPLETION_RETRY_TIMEOUT_SEC, 120) * 1000;
// Stuck-generation guard: grant the adaptive extension ONLY if the page showed some text
// progress within this window. A stale/stuck UI can keep the stop-button visible forever
// (incident 2026-07-10: a trivial prompt hung 499s and head-of-line-blocked the queue) —
// stop-button alone is not proof of live generation.
const CHAT_STALL_WINDOW_MS = safePositiveInt(process.env.CHAT_STALL_WINDOW_SEC, 120) * 1000;
// Text-turn retry budget. A repeated page_load_failed signals a poisoned service-worker
// app-shell cache that survives in the browser context, so a fresh page alone won't help —
// the catch block escalates to a full context rebuild (see TEXT_HARD_RESET_ENABLED).
const CHATGPT_TEXT_RETRY_ATTEMPTS = safePositiveInt(process.env.CHATGPT_TEXT_RETRY_ATTEMPTS, 4);
const TEXT_STALL_RETRIES = safeNonNegativeInt(process.env.TEXT_STALL_RETRIES, 1);
const PAGE_RECYCLE_AFTER_JOBS = safeNonNegativeInt(process.env.PAGE_RECYCLE_AFTER_JOBS, 50);
// Hard browser-context reset is unsafe in CDP mode (we'd close the user's external Chrome).
// Env override (`CHATGPT_TEXT_HARD_RESET=false`) disables it without a release.
const TEXT_HARD_RESET_ENABLED =
  (process.env.CHATGPT_TEXT_HARD_RESET || 'true') !== 'false' &&
  (process.env.BROWSER_MODE || 'default') !== 'cdp';
// Image 2.0 standard mode renders in 10-25s (was 60-120s for Image 1.5) → shorter render wait OK
const RENDER_WAIT_MS = safePositiveInt(process.env.RENDER_WAIT_SEC, 15) * 1000;
// After generation is detected, how long to keep polling for the NEW image in the assistant
// reply before failing with `no_new_image`. A fixed short wait used to fall through to "last
// image in the DOM", which in an edit is the caller's own upload (2026-11-17: thinking-mode
// edits returned the input picture as the result). Thinking-mode edits can take minutes.
const IMAGE_RESULT_WAIT_MS = safePositiveInt(process.env.IMAGE_RESULT_WAIT_SEC, 150) * 1000;
const IMAGE_RESULT_POLL_MS = 3000;
// Echo guard: an image whose 32x32 RGB thumbnail is within this delta (0-255) of an uploaded
// file in EVERY channel of EVERY cell is the upload itself (re-encoded/resized by ChatGPT), not
// a result. Max, not mean: a mean hides a local edit (a 48x48 mark removed from 1024x1024 moves
// the mean by ~0.5), while one changed cell of a 32x32 grid moves its max by the full contrast.
// Re-encode noise averages out inside a cell. Changes far below one cell (1/32 of a side) can
// look like an echo — that ends in `no_new_image`, never in a wrong picture.
const IMAGE_ECHO_MAX_DIFF = (() => {
  const n = Number(process.env.IMAGE_ECHO_MAX_DIFF);
  return Number.isFinite(n) && n >= 0 ? n : 10;
})();
// Snapshots may contain prompts and chat history — opt-in only
const DEBUG_SNAPSHOTS_ENABLED = process.env.DEBUG_SNAPSHOTS === '1' || process.env.DEBUG_SNAPSHOTS === 'true';
const DEBUG_SNAPSHOT_DIR = process.env.DEBUG_SNAPSHOT_DIR || '/tmp/chatgpt-debug';
const STALL_SNAPSHOTS_ENABLED = process.env.STALL_SNAPSHOTS !== '0';
const STALL_SNAPSHOT_KEEP = safePositiveInt(process.env.STALL_SNAPSHOT_KEEP, 20);
// Stream-rescue (2026-07-11): новый рендерер ChatGPT может не дорисовать текст ответа
// в headless-странице (submit подтверждён, сервер ответил — видно из другого клиента,
// а в DOM пустой <p data-start data-end> внутри result-thinking). Если стрим не принёс
// ни символа за это окно — перезагружаем страницу: готовый ответ приходит статически
// и извлекается обычным путём. Окно меньше stall-abort (120с), чтобы rescue успел
// отработать до объявления сессии деградировавшей.
const CHAT_STREAM_RESCUE_MS = safePositiveInt(process.env.CHAT_STREAM_RESCUE_SEC, 60) * 1000;
// A Stop button seen this recently still means "generating" to the rescue gate. One probe
// per poll can miss it (2026-10-29: the control was absent on the screenshot and present in
// the HTML saved a moment later), and a reload during an extra_high run cuts the generation:
// the reloaded page shows only the reasoning line, no Stop, and the turn stalls into a 504.
const RESCUE_STOP_RECENT_MS = safePositiveInt(process.env.CHAT_RESCUE_STOP_RECENT_SEC, 30) * 1000;
// Top reasoning tiers can think for minutes with the visible text unchanged.
const HEAVY_THINKING_MODES = new Set(['extra_high', 'pro']);
// Background-answer poll (2.16.4, 2026-10-29): on heavy prompts ChatGPT closes the SSE POST
// before the first answer byte and finishes the turn server-side; the page never renders it
// and a reload does not either (the turn then stalled into a 504). Instead of reloading, the
// gateway reads the conversation from inside the page (its own cookies + access token) every
// interval until the answer of THIS turn is complete. Budgets count from submit; reload stays
// the fallback when the endpoint refuses (401/403/404) or keeps failing.
const BG_POLL_INTERVAL_MS = safePositiveInt(process.env.CHAT_BG_POLL_INTERVAL_SEC, 15) * 1000;
const BG_POLL_BUDGET_MS = {
  heavy: safePositiveInt(process.env.CHAT_BG_POLL_HEAVY_SEC, 600) * 1000,
  thinking: safePositiveInt(process.env.CHAT_BG_POLL_THINKING_SEC, 420) * 1000,
  instant: safePositiveInt(process.env.CHAT_BG_POLL_SEC, 240) * 1000,
};
const BG_POLL_FETCH_TIMEOUT_MS = 10000;
const BG_POLL_MAX_ERRORS = 3;
// Empty turn (2.16.7, 2026-10-30): stream_status says COMPLETE, the branch holds only
// reasoning (last `thoughts` message stuck in_progress) and no answer text. In production
// such a branch never changed again over 17–33 polls (up to 600 s) and ended in a 504. After
// this many consecutive polls with an identical branch fingerprint the turn fails at once as
// `empty_turn`. Any change on the branch — a thought growing, a new node, a status flip —
// restarts the count, so a turn ChatGPT is still writing is never cut.
const BG_POLL_EMPTY_POLLS = safePositiveInt(process.env.CHAT_BG_POLL_EMPTY_POLLS, 3);
// Early poll (2.16.8): the response stream of this turn closed with no answer text — start the
// conversation poll this long after the close instead of waiting a whole CHAT_STREAM_RESCUE_SEC
// of page silence. In production every empty turn sat ~60 s idle between the stream close and
// the first poll, so an empty_turn surfaced ~130 s after submit. Read-only: the reload rescue
// keeps its own window.
const BG_POLL_EARLY_GRACE_MS = safePositiveInt(process.env.CHAT_BG_POLL_EARLY_SEC, 5) * 1000;
// Empty-turn retry (2.16.8): an empty_turn is resent once in a new chat when the request
// budget allows it. The budget counts from the moment the request reached the gateway (queue
// included) and caps the retry's own wait; a retry is not started with less than the minimum
// left. 600 s is the client budget the other timeouts are sized against.
const CHAT_REQUEST_BUDGET_MS = safePositiveInt(process.env.CHAT_REQUEST_BUDGET_SEC, 600) * 1000;
const EMPTY_TURN_RETRIES = safeNonNegativeInt(process.env.CHAT_EMPTY_TURN_RETRIES, 1);
const EMPTY_TURN_RETRY_MIN_MS = safePositiveInt(process.env.CHAT_EMPTY_TURN_RETRY_MIN_SEC, 180) * 1000;
// One more resend after the same-mode ones (2.16.9), in instant mode: an empty turn is a turn
// with reasoning only, and instant has no reasoning phase. Same rules and budget as the others;
// the client sees it as applied.thinking_mode "instant" + thinking_fallback reason "empty_turn".
// It follows a same-mode resend only: CHAT_EMPTY_TURN_RETRIES=0 still turns every resend off.
const EMPTY_TURN_INSTANT_RETRY = EMPTY_TURN_RETRIES > 0
  && safeNonNegativeInt(process.env.CHAT_EMPTY_TURN_INSTANT_RETRY, 1) > 0 ? 1 : 0;
const EMPTY_TURN_RETRIES_TOTAL = EMPTY_TURN_RETRIES + EMPTY_TURN_INSTANT_RETRY;
function emptyTurnRetryLabel(n) {
  return `${n}/${EMPTY_TURN_RETRIES_TOTAL}${n > EMPTY_TURN_RETRIES ? ' (instant)' : ''}`;
}
// What must still be left when the resend is about to be sent (after page prep and pacing).
const EMPTY_TURN_SEND_MIN_MS = 60000;
function streamStatusComplete(streamStatus) {
  return typeof streamStatus === 'string' && /"status"\s*:\s*"COMPLETE"/.test(streamStatus);
}
// Classic path first (known payload shape); the app itself now loads `/conversations/{id}`.
const BG_POLL_PATHS = ['/backend-api/conversation/{id}', '/backend-api/conversations/{id}'];
// A user message created before this turn's capture opened (minus clock skew) belongs to a
// previous turn. The capture opens before the prompt is typed, the previous turn finished
// before it, so only skew can blur the line. Without a capture: submit minus 120 s.
const BG_POLL_CLOCK_SKEW_SEC = 2;
const BG_POLL_NO_CAPTURE_SLACK_SEC = 120;
function turnNotBeforeSec(capture, startMs) {
  if (capture && capture.startedAt) return Math.floor(capture.startedAt / 1000) - BG_POLL_CLOCK_SKEW_SEC;
  return Math.floor(startMs / 1000) - BG_POLL_NO_CAPTURE_SLACK_SEC;
}

// ==== Session validity checking (see probeSessionState / the watchdog below) ====
// /api/auth/session is authoritative but occasionally hiccups; one 4 s shot used to fall
// straight through to DOM guessing. Retry it instead, with a bounded total budget
// (attempts × timeout + delays ≈ 13 s worst case) that still cannot wedge the queue.
const SESSION_PROBE_ATTEMPTS = safePositiveInt(process.env.SESSION_PROBE_ATTEMPTS, 3);
const SESSION_PROBE_TIMEOUT_MS = safePositiveInt(process.env.SESSION_PROBE_TIMEOUT_SEC, 4) * 1000;
const SESSION_PROBE_RETRY_DELAY_MS = safePositiveInt(process.env.SESSION_PROBE_RETRY_DELAY_MS, 500);
// Last-resort DOM confirmation of a LOGOUT only (never of a login).
const SESSION_PROBE_DOM_TIMEOUT_MS = safePositiveInt(process.env.SESSION_PROBE_DOM_TIMEOUT_MS, 2000);
// Grace added to the in-page budget before Node gives up on page.evaluate() itself.
const SESSION_PROBE_DEADLINE_SLACK_MS = safePositiveInt(process.env.SESSION_PROBE_DEADLINE_SLACK_MS, 2000);
// Hard cap on how long a request may wait for an in-flight watchdog probe to release the
// page. Belt and braces: the probe is already bounded, but a request must never be able to
// hang on a background timer, whatever future bug shows up in the probe.
const SESSION_LEASE_WAIT_MS = safePositiveInt(process.env.SESSION_LEASE_WAIT_MS, 15000);
// Hard cap on waiting for a stale page to close before its replacement is built.
const PAGE_CLOSE_DEADLINE_MS = safePositiveInt(process.env.PAGE_CLOSE_DEADLINE_MS, 5000);
// Traffic-independent session watchdog: without it, a dead session is only discovered by
// a real request failing — which is how a 34 h outage stayed invisible behind green
// probes. Exports gpt_web_gateway_session_valid. Read-only, never logs in by itself.
const SESSION_WATCHDOG_ENABLED = envFlag('SESSION_WATCHDOG', true);
const SESSION_WATCHDOG_INTERVAL_MS = safePositiveInt(process.env.SESSION_WATCHDOG_INTERVAL_SEC, 300) * 1000;
// Cooldown after a FAILED auto-login: fail-closed checks plus a blocked login screen
// (Cloudflare/captcha/lockout) would otherwise retry the login on every single request.
const AUTO_LOGIN_RETRY_COOLDOWN_MS = safePositiveInt(process.env.AUTO_LOGIN_RETRY_COOLDOWN_SEC, 120) * 1000;
// How many consecutive INCONCLUSIVE checks on the request path before we stop refusing
// politely and escalate to a destructive re-login. Keeps a flaky /api/auth/session from
// wiping a working session, without letting a permanently unverifiable one wedge forever.
const SESSION_UNKNOWN_ESCALATE = safePositiveInt(process.env.SESSION_UNKNOWN_ESCALATE, 3);
const loginThrottle = createLoginThrottle({ cooldownMs: AUTO_LOGIN_RETRY_COOLDOWN_MS });

// envFlag comes from ./params (single shared implementation, unit-tested there).

// Default ON (verified live 2026-07-18; set READ_VIA_BACKEND_API=0 to opt out):
// read the assistant answer from ChatGPT's own backend-api traffic instead of
// scraping the DOM. Passive interception: page.on('response') for finished
// payloads + an injected fetch tee for live SSE deltas. The DOM extractor stays
// as the fallback either way.
const READ_VIA_BACKEND_API = envFlag('READ_VIA_BACKEND_API', true);

// Default 0 = off (verified live 2026-07-18: route fires, mapping shrinks, chat
// unbroken — server-side context is untouched, this only speeds up tab loading):
// rewrite GET /backend-api/conversation/{id} responses so ChatGPT renders only the
// last N messages of the active branch. Long conversations freeze the tab (and slow
// every multi-turn request); trimming keeps them snappy. Pure transform:
// src/lib/conversation-trim.js (ported from the chatgpt-multi extension).
const CONVERSATION_TRIM_LIMIT = (() => {
  const n = parseInt(process.env.CONVERSATION_TRIM_LIMIT, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
})();

// Default 0 = off (account-wide side effect — deliberate opt-in): once per process,
// PATCH the account settings that control ChatGPT "memory" to false, so chat history
// stops leaking into answers and the gateway behaves closer to a stateless API.
// Verified live 2026-07-18: 'hive_referenced_in_internal_knowledge' (reference chat
// history) PATCHes fine (200); 'sunshine' (saved memories) returned 403 on the test
// account — server-gated, disable it manually in ChatGPT settings if needed. Logged
// best-effort, never a hard failure.
const DISABLE_CHATGPT_MEMORY = envFlag('DISABLE_CHATGPT_MEMORY');
// PATCH /backend-api/settings/account_user_setting?feature=<f>&value=false
const MEMORY_DISABLE_FEATURES = ['hive_referenced_in_internal_knowledge', 'sunshine'];

// One browser tab per pool slot. Capture, recovery and the page itself live on the
// slot: a chunk or a conversation id from tab A must not land in tab B. Playwright
// events arrive outside the job's async context, so the slot is closed over by the
// page hooks rather than read from ambient storage.
const slotsById = new Map();
const pageToSlot = new WeakMap();

function createSlot(id) {
  return {
    id,
    page: null,
    pagePromise: null,
    jobId: undefined,
    epoch: undefined,
    capture: null,
    lastConversationFetch: null,
    staleStreams: new Set(),
    recoveryState: 'healthy',
    pendingReset: null,
    menuFailures: 0,
    backendResponses: [],
    completedJobs: 0,
    recycleAfterJob: false,
  };
}

function getSlot(id) {
  const slotId = Number.isInteger(id) ? id : 0;
  let slot = slotsById.get(slotId);
  if (!slot) {
    slot = createSlot(slotId);
    slotsById.set(slotId, slot);
  }
  return slot;
}

// Fake pages used by the unit tests are never bound. They share slot 0, which is
// what the old module globals were: one capture, one menu-failure streak.
function slotOf(page) {
  if (page && pageToSlot.has(page)) return pageToSlot.get(page);
  return getSlot(0);
}

function jobFromOptions(options) {
  const job = options && options.job;
  if (!job) return { slotId: 0, jobId: undefined, epoch: undefined };
  return {
    slotId: Number.isInteger(job.slotId) ? job.slotId : 0,
    jobId: job.jobId,
    epoch: job.epoch,
  };
}

function adoptJob(options) {
  const job = jobFromOptions(options);
  const slot = getSlot(job.slotId);
  slot.jobId = job.jobId;
  slot.epoch = job.epoch;
  return slot;
}

function bindPage(slot, p) {
  slot.page = p;
  if (p) pageToSlot.set(p, slot);
  return p;
}

// ==== Backend-api passive reading (READ_VIA_BACKEND_API=1) ====
// One capture per text turn on THIS slot. completeText() calls beginBackendCapture
// before submit; the page-level hooks below feed that slot's capture only.

function activeCapture(slot) {
  return slot.capture;
}

function rememberConversation(slot, snap) {
  slot.lastConversationFetch = { ...snap, at: Date.now() };
}

function beginBackendCapture(slot = getSlot(0)) {
  if (!READ_VIA_BACKEND_API) return null;
  slot.capture = new SseAccumulator();
  // First fresh (non-stale) stream observed after this point becomes THE stream of
  // this turn; chunks from any other stream id are ignored.
  slot.capture.boundStream = null;
  slot.capture.startedAt = Date.now();
  return slot.capture;
}

function endBackendCapture(slot = getSlot(0)) {
  const cap = slot.capture;
  if (cap && cap.boundStream) slot.staleStreams.add(cap.boundStream);
  if (slot.staleStreams.size > 500) slot.staleStreams.clear(); // unbounded-growth guard
  slot.capture = null;
}

const SINGLE_CONVERSATION_PATH_RE = /^\/backend-api\/conversation\/[0-9a-f-]+$/i;
const CONVERSATION_POST_PATH_RE = /^\/backend-api\/(f\/)?conversation$/;

function conversationIdFromUrl(url) {
  const m = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(url || '');
  return m ? m[1].toLowerCase() : null;
}

// Passive listener: GET conversation JSON (rendered after reloads / conversation opens)
// and finished SSE bodies (authoritative once the stream closed — merged into the live
// capture in case the injected tee missed chunks).
function onBackendResponse(slot, p, response) {
  return (async () => {
    let pathname;
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      return;
    }
    if (!pathname.includes('/backend-api/')) return;
    const method = response.request().method();
    const status = response.status ? response.status() : (response.ok() ? 200 : 0);
    const ct = response.headers ? (response.headers()['content-type'] || '') : '';
    const at = Date.now();
    slot.backendResponses.push({ at, method, path: pathname.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}/gi, '<id>'), status, ct });
    if (slot.backendResponses.length > 30) slot.backendResponses.shift();
    // A closing page can still emit responses after this slot has been reused.
    if (p !== slot.page) return;
    // Snapshot before any await: a late body belongs to this turn, even if a
    // different capture is active when the body eventually arrives.
    const cap = activeCapture(slot);
    if (method === 'GET' && SINGLE_CONVERSATION_PATH_RE.test(pathname)) {
      if (!response.ok()) {
        if (cap) console.log(`[backend-read] slot=${slot.id} conversation GET status=${status}`);
        return;
      }
      const data = await response.json().catch(() => null);
      if (p !== slot.page) return;
      if (cap) {
        const nodes = Object.values(data?.mapping || {});
        const last = data?.mapping?.[data.current_node]?.message
          || nodes.filter(node => node.message).at(-1)?.message;
        console.log(`[backend-read] slot=${slot.id} conversation GET status=${status} messages=${nodes.length} last_role=${last?.author?.role || 'none'} last_status=${last?.status || 'none'}`);
      }
      // Inside a turn, only that turn's answer counts: the background poll's own GETs land
      // here too, and on a continuation the tree still holds the previous reply.
      const snap = !data ? null
        : cap ? extractTurnAnswer(data, { notBeforeSec: turnNotBeforeSec(cap) })
          : extractAssistantFromMapping(data);
      // A body that resolves after its turn ended belongs to that turn only: remembering it would
      // hand an abandoned conversation's late answer to the next turn on this slot (e.g. the
      // empty-turn resend — Codex review).
      if (snap && snap.lastAssistantText && activeCapture(slot) === cap) {
        rememberConversation(slot, snap);
      }
      return;
    }
    if (method === 'POST' && CONVERSATION_POST_PATH_RE.test(pathname)) {
      if (!cap) return;
      cap.postStatus = { status, contentType: ct, at };
      // Remember acceptance across multiple responses: a later failure must
      // never erase evidence that the server could have begun generation.
      if (status >= 200 && status < 300) cap.postAccepted = true;
      if (status < 200 || status >= 300 || !ct.includes('text/event-stream')) {
        const failure = { status, contentType: ct, snippet: '' };
        let bodyRead;
        failure.bodyRead = new Promise(resolve => { bodyRead = resolve; });
        cap.postFailure = failure;
        let timer;
        let body = null;
        try {
          body = await Promise.race([
            response.text(),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); }),
          ]);
        } catch {} finally { clearTimeout(timer); }
        bodyRead(); // waiters resume after the snippet below is set
        if (p !== slot.page) return;
        if (body !== null) {
          const whole = String(body).replace(/\s+/g, ' ').trim();
          failure.snippet = whole.slice(0, 300);
          // Classified whole or not at all; a longer body is an HTML page, not a limit notice.
          failure.body = whole.length <= 4000 ? whole : '';
        }
        console.log(`[backend-read] slot=${slot.id} conversation POST status=${status} ct=${ct} body=${body === null ? '<unread>' : JSON.stringify(failure.snippet)}`);
        return;
      }
      // Snapshot the capture BEFORE awaiting the body: the response event fires when
      // headers arrive (inside the right turn), but text() resolves only when the
      // stream ends — by then a NEW turn's capture may be current. Merging into the
      // snapshot keeps a late body from bleeding into the wrong turn (Codex P1).
      // The event fires when headers arrive and text() resolves only when the stream ends,
      // so the stream is "open" in between: the server is still generating this turn. A
      // reload in that window cuts a live generation (2026-10-29, extra_high runs).
      // Counted, not flagged: closing one of two overlapping streams must not clear the other.
      cap.openStreams = (cap.openStreams || 0) + 1;
      let body = null;
      try {
        body = await response.text().catch(() => null);
      } finally {
        cap.openStreams--;
      }
      if (p === slot.page && body) cap.merge(parseSseBody(body));
      // After the merge, so a reader that sees the close also sees the stream's last text.
      if (!streamOpen(cap)) cap.streamEndedAt = Date.now();
    }
  })().catch(() => {});
}

function streamOpen(capture) {
  return !!(capture && capture.openStreams > 0);
}

// Which limit a 429 reports is written in its body, and the body is read after the headers are
// published. Reasoning modes wait for it (bounded by the 5 s read timeout); Instant has nothing
// to tell apart and keeps failing at once.
async function settlePostFailure(capture) {
  const failure = capture?.postFailure;
  if (failure?.status === 429 && failure.bodyRead && capture.thinkingMode && capture.thinkingMode !== 'instant') {
    await failure.bodyRead;
  }
}

function throwBackendPostFailure(capture, onSubmitted = null) {
  const failure = capture?.postFailure;
  if (!failure || (failure.status >= 200 && failure.status < 300)) return;
  // A refused POST still left the browser: do not classify it as a safe
  // pre-submit retry when no user bubble appeared in the DOM.
  if (onSubmitted) onSubmitted();
  if (failure.status === 429) {
    const mode = capture.thinkingMode;
    const usage = detectUsageLimitBody(failure.body, { pro: mode === 'pro' });
    if (usage && mode === 'pro') {
      tierAvailability.noteUnavailable('pro', 'quota-banner', { stickyAfter: 1 });
      const limit = new Error('ChatGPT reported the pro tier limit for this account');
      limit.code = 'tier_limit';
      limit.modelMessage = usage.text.slice(0, 300);
      throw limit;
    }
    // The whole body, not just the message: the reset may be a separate field.
    if (usage && REASONING_MODES.has(mode)) throw reasoningLimitError(mode, reasoningLimits.note(mode, failure.body));
  }
  const err = new Error(`ChatGPT conversation POST ${failure.status}${failure.status === 429 ? ' rate limit' : ''}: ${failure.snippet}`);
  err.code = failure.status === 429 ? 'rate_limit' : 'server_error';
  if (failure.status === 429) err.modelMessage = failure.snippet;
  throw err;
}

function logStallBackend(slot, capture) {
  const entries = slot.backendResponses.filter(entry => entry.at >= capture?.startedAt);
  const summary = entries.map(entry => `${entry.method} ${entry.path} ${entry.status}`).join(', ');
  console.log(`[stall-diag] slot=${slot.id} backend-api since submit: ${summary || 'none'}`);
}

// Injected into every document at document_start: clones the SSE response of
// POST /backend-api/conversation and streams the CLONE's chunks to Node
// (page.on('response') only yields the body after the stream ends). The ORIGINAL
// Response object is returned to the app untouched — no reconstruction, so
// type/redirected/url survive and a mid-read failure can't hand the app a locked
// body (Codex review). Each read stream carries a unique id so Node can bind
// chunks to exactly one turn's capture.
function backendFetchTeeInitScript() {
  if (window.__gwgFetchTeed) return;
  window.__gwgFetchTeed = true;
  // Chunks that arrive before the exposeFunction binding exists in THIS world.
  //
  // Under patchright `page.evaluate` defaults to an isolated world, and the binding is not
  // installed in the main world — where this script runs — until Node touches that world once
  // (measured: `typeof window.__gwgSseChunk` is `undefined` at t0/50/250/1000/2500 ms, and
  // `function` immediately after a single main-world evaluate; see
  // docs/2026-07-29-patchright-compat-probe.md). Without a buffer, every chunk in that window
  // is dropped — silently, because the old code just skipped when the binding was falsy, so a
  // streamed answer would come back empty rather than failing.
  //
  // Bounded: a runaway stream must not grow an array inside the page forever. Under the legacy
  // stealth engine the binding is there from document-start, so this stays empty.
  // Bounded by BYTES as well as by entry count: 2000 entries caps how many chunks are held,
  // not how large they are, and an SSE chunk has no fixed size — a failed prime could otherwise
  // pin an unbounded amount of memory inside the page until the document goes away (Codex).
  // Overflow is counted rather than ignored, so "the answer was truncated" is observable
  // instead of being indistinguishable from a short reply.
  window.__gwgSseBuffer = [];
  window.__gwgSseBufferBytes = 0;
  window.__gwgSseDropped = 0;
  const BUF_MAX_ENTRIES = 2000;
  const BUF_MAX_BYTES = 4 * 1024 * 1024;
  const deliver = (streamId, chunk) => {
    if (typeof window.__gwgSseChunk === 'function') {
      window.__gwgSseChunk(streamId, chunk);
      return;
    }
    const buf = window.__gwgSseBuffer;
    if (!buf
      || buf.length >= BUF_MAX_ENTRIES
      || window.__gwgSseBufferBytes + chunk.length > BUF_MAX_BYTES) {
      window.__gwgSseDropped++;
      return;
    }
    window.__gwgSseBufferBytes += chunk.length;
    buf.push([streamId, chunk]);
  };
  const origFetch = window.fetch.bind(window);
  const isConversationPost = (input, init) => {
    try {
      const url = typeof input === 'string' ? input
        : (input instanceof URL) ? input.href
          : (input && typeof input.url === 'string') ? input.url : '';
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method !== 'POST') return false;
      const u = new URL(url, location.origin);
      if (u.origin !== location.origin) return false;
      return /^\/backend-api\/(f\/)?conversation$/.test(u.pathname);
    } catch {
      return false;
    }
  };
  window.fetch = async function gwgTeedFetch(input, init) {
    const resp = await origFetch(input, init);
    try {
      if (!isConversationPost(input, init)) return resp;
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('text/event-stream') || !resp.body || resp.bodyUsed) return resp;
      const copy = resp.clone();
      if (!copy.body) return resp;
      const reader = copy.body.getReader();
      const decoder = new TextDecoder();
      const streamId = `gwg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            deliver(streamId, decoder.decode(value, { stream: true }));
          }
        } catch {}
      })();
      return resp;
    } catch {
      return resp;
    }
  };
}

// Conversation-trim route handler (CONVERSATION_TRIM_LIMIT > 0): fetch the real
// response in Node, trim the mapping, fulfill with the smaller body. Any failure
// falls back to the untouched network response — trimming must never break a chat.
async function trimConversationRoute(route) {
  try {
    const request = route.request();
    let pathname;
    try {
      pathname = new URL(request.url()).pathname;
    } catch {
      return await route.fallback();
    }
    if (request.method() !== 'GET' || !SINGLE_CONVERSATION_PATH_RE.test(pathname)) {
      return await route.fallback();
    }
    const response = await route.fetch();
    const ct = response.headers()['content-type'] || '';
    if (response.status() !== 200 || !ct.includes('application/json')) {
      return await route.fulfill({ response });
    }
    const data = await response.json().catch(() => null);
    const trimmed = data ? trimConversationData(data, CONVERSATION_TRIM_LIMIT) : null;
    if (!trimmed) return await route.fulfill({ response });
    console.log(`[trim] ${pathname.split('/').pop()}: mapping trimmed to last ${CONVERSATION_TRIM_LIMIT} messages`);
    return await route.fulfill({ response, json: trimmed });
  } catch (e) {
    try {
      await route.fallback();
    } catch {}
  }
}

// Registered on the CONTEXT (not the page): survives page recreation and covers any
// page in the context. Known limitation (documented): Playwright routes
// do not intercept requests served by a Service Worker, and routing disables the HTTP
// cache for matched URLs — if ChatGPT serves conversations through its SW, the trim
// simply does not apply (passthrough, nothing breaks).
const trimRoutedContexts = new WeakSet();
async function setupConversationTrim(ctx) {
  if (CONVERSATION_TRIM_LIMIT <= 0 || trimRoutedContexts.has(ctx)) return;
  trimRoutedContexts.add(ctx);
  await ctx.route('**/backend-api/conversation/*', trimConversationRoute);
  console.log(`[trim] conversation trim enabled (CONVERSATION_TRIM_LIMIT=${CONVERSATION_TRIM_LIMIT})`);
}

function acceptSseChunk(slot, streamId, chunk) {
  if (typeof streamId !== 'string' || typeof chunk !== 'string') return;
  const cap = activeCapture(slot);
  if (!cap) {
    // No turn in flight — remember the stream so it can never bind later.
    slot.staleStreams.add(streamId);
    return;
  }
  if (cap.boundStream === null) {
    if (slot.staleStreams.has(streamId)) return; // stream predates this capture
    cap.boundStream = streamId;
  }
  if (cap.boundStream !== streamId) return;
  // Any chunk of THIS turn's stream is live server activity, reasoning events included —
  // they carry no answer text, but they prove the turn is not stuck.
  cap.lastChunkAt = Date.now();
  try { cap.feed(chunk); } catch {}
}

async function setupBackendReadHooks(p, slot = getSlot(0)) {
  if (!READ_VIA_BACKEND_API) return;
  p.on('response', (response) => onBackendResponse(slot, p, response));
  await p.exposeFunction('__gwgSseChunk', (streamId, chunk) => {
    acceptSseChunk(slot, streamId, chunk);
  });
  await p.addInitScript(backendFetchTeeInitScript);
  // Every fresh document needs its main world touched once, or the tee above can never reach
  // Node (see primeMainWorld). 'load' rather than a one-shot call: the gateway re-navigates on
  // Cloudflare retries and page rebuilds, and each new document gets a new main world.
  p.on('load', () => { primeMainWorld(p).catch(() => {}); });
  await primeMainWorld(p);
  console.log('[backend-read] passive backend-api interception enabled (READ_VIA_BACKEND_API=1)');
}

/**
 * Install the `__gwgSseChunk` binding in the page's MAIN world and flush anything the tee
 * buffered before it existed.
 *
 * Engine-agnostic on purpose. Under the legacy stealth engine the binding is present from
 * document-start and the buffer is always empty, so this is a cheap no-op; under patchright it
 * is what makes streamed answers work at all. `evaluate`'s third positional argument selects
 * the world — patchright-only API, ignored by vanilla Playwright, which is why the call is
 * written to degrade rather than throw.
 */
async function primeMainWorld(p) {
  if (!READ_VIA_BACKEND_API || !p || p.isClosed()) return 0;
  try {
    // TWO evaluates, and the order is load-bearing. The binding is installed as a side effect
    // of the main world being touched, so it is NOT yet visible inside the very call that
    // touches it — measured: a single combined evaluate still reports `undefined`. The first
    // call creates/primes the world; only the second can see and use the binding.
    await p.evaluate(() => { window.__gwgPrimed = true; }, undefined, false);
    const drained = await p.evaluate(async () => {
      if (typeof window.__gwgSseChunk !== 'function') return -1;
      const buf = window.__gwgSseBuffer;
      if (!buf || !buf.length) return 0;
      // Drain by EMPTYING, never by nulling. `deliver()` only buffers when the binding is
      // absent, so a live binding costs nothing here — but if the binding ever goes away again
      // (a rebuilt context, a re-navigation racing this call) a nulled buffer would make
      // `deliver()` drop chunks on the floor silently, which is the exact failure mode this
      // whole mechanism exists to prevent (agy review).
      const batch = buf.splice(0, buf.length);
      window.__gwgSseBufferBytes = 0;
      // Awaited: the binding returns a promise, and firing them without waiting lets chunks
      // reach Node out of order — which for an SSE accumulator is corruption, not lateness.
      for (const [id, chunk] of batch) {
        try { await window.__gwgSseChunk(id, chunk); } catch {}
      }
      const dropped = window.__gwgSseDropped || 0;
      window.__gwgSseDropped = 0;
      return { flushed: batch.length, dropped };
    }, undefined, false);
    if (drained === -1) {
      // Loud, because this is the failure mode that would otherwise show up as empty answers.
      console.log('[backend-read] WARNING: __gwgSseChunk is not reachable from the page — ' +
        'streamed chunks will be buffered but never delivered');
      return 0;
    }
    if (drained.flushed > 0) console.log(`[backend-read] flushed ${drained.flushed} buffered SSE chunk(s)`);
    if (drained.dropped > 0) {
      console.log(`[backend-read] WARNING: dropped ${drained.dropped} SSE chunk(s) — the page ` +
        'buffer overflowed while the binding was unreachable; this answer may be truncated');
    }
    return drained.flushed;
  } catch (e) {
    // Not swallowed: a prime that keeps failing is the difference between streamed answers and
    // empty ones, and it used to be invisible (Codex review).
    console.log(`[backend-read] main-world prime failed: ${e.message}`);
    return 0;
  }
}

// Single-flight guard per slot (same rationale as browser.js getContext): two callers
// of one slot must not each create a page. Different slots create different pages.
async function getPage(slot = getSlot(0)) {
  if (slot.page && !slot.page.isClosed()) {
    await recoverContentFailed(slot.page);
    return slot.page;
  }
  if (slot.pagePromise) return slot.pagePromise;
  slot.pagePromise = _createPage(slot);
  try {
    return await slot.pagePromise;
  } finally {
    slot.pagePromise = null;
  }
}

/**
 * Explain a Cloudflare block in one grep-able line, instead of 60 identical
 * "Just a moment..." lines that say nothing about WHY.
 *
 * The 2026-07-26 investigation cost hours precisely because a stuck challenge looks the same
 * whatever causes it, and the two causes need opposite fixes:
 *
 *   - the evasions stopped applying → `ua_evasion_ok=0` here names it immediately;
 *   - our egress IP is distrusted    → identical fingerprint, different address, different
 *                                      verdict. `egress_ip` is what makes that visible, and
 *                                      it is the case that actually happened: the same image
 *                                      was served HTTP 200 from one IP and challenged from
 *                                      the production node's.
 *
 * Never throws and never blocks for long — it runs on a path that is already failing.
 */
const CF_DIAG_BUDGET_MS = 8000;

async function reportCloudflareBlock(p, navResponse) {
  const facts = {
    status: null,
    cf_mitigated: null,
    cf_ray: null,
    colo: null,
    egress_ip: null,
    cf_clearance: 'absent',
    ua_evasion_ok: browserFingerprint.ua_evasion_ok,
    ua_source: browserFingerprint.ua_source,
    channel: browserFingerprint.channel,
    egress: browserFingerprint.proxy,
    ua: browserFingerprint.effective_ua,
  };
  // Response headers are synchronous and cannot hang.
  try {
    if (navResponse) {
      facts.status = navResponse.status();
      const h = navResponse.headers() || {};
      facts.cf_mitigated = h['cf-mitigated'] || null;
      facts.cf_ray = h['cf-ray'] || null;
      if (facts.cf_ray) facts.colo = String(facts.cf_ray).split('-').pop();
    }
  } catch {}

  // Everything below talks to a page that has just proved it is not healthy, so the WHOLE
  // collection sits behind one Node-side deadline — not just the evaluate. `context.cookies()`
  // is a driver round-trip and can hang on a wedged browser just as easily (Codex review).
  const gather = (async () => {
    // A live cf_clearance is what lets a headless browser skip the interrogation entirely;
    // knowing whether we had one separates "our clearance expired" from "we never earn one".
    try {
      const now = Date.now() / 1000;
      // Scoped to ChatGPT: a `chrome`-profile or `cdp` context carries cookies for every site
      // the profile has visited, and a cf_clearance belonging to some other Cloudflare host
      // would be reported as ours (Codex review, round 2).
      const cookies = await p.context().cookies(CHATGPT_URL);
      const clearance = cookies.find((c) => c.name === 'cf_clearance');
      if (clearance) {
        facts.cf_clearance =
          clearance.expires === -1 || clearance.expires > now
            ? `present (expires in ${clearance.expires === -1 ? 'session' : Math.round(clearance.expires - now) + 's'})`
            : 'expired';
      }
    } catch {}
    // Cloudflare's own echo of the address it sees us from — the field that separates a
    // fingerprint problem from a reputation problem.
    try {
      facts.egress_ip = await p.evaluate(async () => {
        const r = await fetch('/cdn-cgi/trace', { cache: 'no-store' });
        const t = await r.text();
        const m = t.match(/^ip=(.+)$/m);
        return m ? m[1] : null;
      });
    } catch {}
  })();
  let timer;
  await Promise.race([
    gather.catch(() => {}),
    new Promise((resolve) => { timer = setTimeout(resolve, CF_DIAG_BUDGET_MS); }),
  ]).finally(() => clearTimeout(timer));

  browserFingerprint.cloudflare_challenges++;
  console.log(
    `[load][cloudflare] BLOCKED status=${facts.status} cf-mitigated=${facts.cf_mitigated} ` +
      `cf-ray=${facts.cf_ray} colo=${facts.colo} egress_ip=${facts.egress_ip} egress=${facts.egress} ` +
      `cf_clearance=${facts.cf_clearance} ua_evasion_ok=${facts.ua_evasion_ok} ua_source=${facts.ua_source} ` +
      `channel=${facts.channel} ua="${facts.ua}"`,
  );
  if (facts.ua_evasion_ok === 0) {
    console.log(
      '[load][cloudflare] start here: the browser is advertising a headless build, so the ' +
        'anti-automation evasions are not applying (see the [browser] WARNING above).',
    );
  } else {
    // Carefully worded: a clean user agent rules out ONE symptom, not the fingerprint as a
    // whole (high-entropy client hints still leak a headless brand even when requests
    // succeed). It is a pointer to the next experiment, not a diagnosis.
    console.log(
      `[load][cloudflare] the one fingerprint symptom we can see — a headless user agent — is ` +
        `absent, so the next thing to test is the egress address (${facts.egress_ip || 'unknown'}): ` +
        'run the same image from another IP and compare. A low-reputation address is challenged ' +
        'whatever the browser claims to be; PROXY_SERVER routes around it (see README).',
    );
  }
  return facts;
}

async function _createPage(slot = getSlot(0)) {
  if (slot.page && !slot.page.isClosed()) return slot.page;

  const ctx = await getContext();
  await setupConversationTrim(ctx);
  // Build the page in a LOCAL and publish it to the module-level `page` only after it is
  // fully initialized (hooks + navigation + a usable/auth state). Publishing early would let
  // a concurrent getPage() fast-path (`if (page && !page.isClosed())`) return a
  // half-initialized about:blank page and start a login flow on it. (Codex review)
  const p = await ctx.newPage();
  // Guard EVERY init step: a failure from hooks/goto/the wait-loop/saveSession (not only the
  // typed page_load_failed below) must close this local page, or it leaks with active response
  // hooks. `page = p` is published only after the whole init AND saveSession succeed.
  let published = false;
  try {

  // Hide automation — legacy engine only; patchright reports webdriver=false natively.
  await maybeHideWebdriverOnPage(p);

  await setupBackendReadHooks(p, slot);

  // Navigation is RETRIED on a Cloudflare challenge, because that verdict is decided per
  // navigation: the same address that is challenged now is served 200 on a fresh `goto` a
  // minute later, and once through, the access holds (measured 2026-07-26 from three egress
  // addresses, including the production pod's — see src/cloudflare.js). The previous code
  // navigated once, waited out ~2 minutes on the interstitial and gave up; that is how a
  // recoverable challenge turned into a 34-hour outage.
  let navResponse = null;
  let ready = false;
  let finalTitle = '';
  const loadStartedAt = Date.now();

  // ONE absolute deadline governs the whole sequence — the navigations, the interstitial
  // grace and the gaps alike. An attempt-count ceiling is not a time ceiling: three slow
  // `goto`s alone can outrun a budget that only counts grace and gaps (Codex review, round 2:
  // 3 × 30 s navigations spent 250 s against a 240 s budget).
  const loadDeadline = loadStartedAt + CF_LOAD_BUDGET_MS;
  const remainingMs = () => loadDeadline - Date.now();
  // A between-iterations check is not enough on its own: `page.title()` and the `evaluate()`
  // inside the content-failed probe are hostage to the renderer, and a wedged one never
  // returns — the budget would be checked at a point the code never reaches again (Codex
  // review, round 4). Racing them against what is left of the budget makes the ceiling real:
  // the loop breaks, `ready` stays false, and the `finally` below closes this page instead of
  // leaving it to hold the queue until the liveness probe restarts the pod.
  const LOAD_DEADLINE = Symbol('load-deadline');
  const withLoadDeadline = (promise, fallback) => {
    let timer;
    return Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(LOAD_DEADLINE), Math.max(0, remainingMs()));
      }),
    ]).finally(() => clearTimeout(timer));
  };

  for (let attempt = 1; attempt <= CF_LOAD_ATTEMPTS; attempt++) {
    // Starting an attempt that cannot finish only produces a confusing instant timeout.
    if (attempt > 1 && remainingMs() <= MIN_LOAD_ATTEMPT_MS) {
      console.log(
        `[load][cloudflare] page-load budget spent (${Math.round((Date.now() - loadStartedAt) / 1000)}s) — ` +
          `not starting attempt ${attempt}`,
      );
      break;
    }
    console.log(
      attempt === 1
        ? 'Navigating to ChatGPT...'
        : `Navigating to ChatGPT (attempt ${attempt}/${CF_LOAD_ATTEMPTS})...`,
    );
    // Keep the navigation response: its Cloudflare headers are the only thing that
    // distinguishes "we were challenged" from "the SPA failed to boot", and they are gone by
    // the time the wait loop below gives up.
    //
    // The navigation timeout is whatever is left of the budget (capped at the usual 60 s), so
    // a hanging `goto` cannot push the sequence past the deadline on its own.
    const navTimeout = Math.min(60000, Math.max(MIN_LOAD_ATTEMPT_MS, remainingMs()));
    navResponse = await p.goto(CHATGPT_URL, { waitUntil: 'domcontentloaded', timeout: navTimeout });
    let navHeaders = safeHeaders(navResponse);

    console.log('Waiting for ChatGPT to load...');
    let challengeSince = 0;
    for (let i = 0; i < 60; i++) {
      // The deadline governs THIS loop too, not only the challenge branch: a booting-but-never-
      // ready SPA polls here for a full minute, and `recoverContentFailed` below can reload
      // twice at 30 s each, on every iteration. Without this check the "budget" would bound
      // only the paths that already behaved (Codex review, round 3).
      if (remainingMs() <= 0) {
        console.log('[load] page-load budget spent while waiting for the app shell');
        break;
      }
      const title = await withLoadDeadline(p.title(), '');
      if (title === LOAD_DEADLINE) {
        console.log('[load] page-load budget spent — the renderer did not answer, abandoning this page');
        break;
      }
      const url = p.url();
      console.log(`[load ${i}] title="${title}" url="${url}"`);

      // Every Cloudflare interstitial, not just the "Just a moment" wording: "Attention
      // Required", "Checking your browser" and a challenge visible only in `cf-mitigated`
      // used to fall through to the generic polling and burn a full minute per attempt
      // (Codex review).
      //
      // Once we know we are challenged, only a REAL title releases us — an empty title (very
      // common right after domcontentloaded) must not cancel the verdict the headers gave us.
      const challenged = challengeSince
        ? !titleSettled(title)
        : looksLikeCloudflareChallenge(title, navHeaders);
      if (challenged) {
        if (!challengeSince) challengeSince = Date.now();
        // The grace is also bounded by the shared deadline: waiting out a challenge with no
        // time left to re-navigate is the old failure mode in miniature.
        if (challengeGraceExpired(Date.now() - challengeSince, CF_CHALLENGE_GRACE_MS)
            || remainingMs() <= 0) {
          // The grace has told us the page will not clear ITSELF. That leaves two very
          // different challenges, and only one of them is helped by navigating again: the
          // interactive checkbox renders afresh on every `goto`, so the retry below can loop
          // on it forever (it did, for 34 hours). Try the click first; a passive interstitial
          // simply finds no widget and falls through to the retry exactly as before.
          const solveBudget = Math.min(CF_TURNSTILE_BUDGET_MS, remainingMs() - MIN_LOAD_ATTEMPT_MS);
          if (solveBudget >= MIN_TURNSTILE_SOLVE_MS
              && await solveTurnstile(p, { budgetMs: solveBudget, label: 'load' })) {
            challengeSince = 0;
            continue;
          }
          console.log('[load] Cloudflare challenge is not clearing on its own — re-navigating');
          break;
        }
        console.log('[load] Cloudflare challenge detected, waiting...');
        await p.waitForTimeout(2000);
        continue;
      }
      challengeSince = 0;

      // Dismiss login modal if present
      const loginModal = await p.$('#modal-no-auth-login');
      if (loginModal) {
        console.log('[load] Login modal detected, dismissing...');
        await p.evaluate(() => {
          const modal = document.getElementById('modal-no-auth-login');
          if (modal) modal.remove();
        });
        await p.waitForTimeout(500);
      }

      const textarea = await p.$(COMPOSER_VISIBLE_SEL);
      if (textarea) {
        console.log('ChatGPT loaded and ready.');
        break;
      }

      const recovered = await withLoadDeadline(recoverContentFailed(p, { deadline: loadDeadline }), false);
      if (recovered === LOAD_DEADLINE) {
        console.log('[load] page-load budget spent during content recovery — abandoning this page');
        break;
      }
      if (recovered) {
        // A recovery reload is a NEW navigation: adopt its response, or the Cloudflare verdict
        // below would still be judged by the original goto's headers (Codex review, round 2).
        if (recovered.response) {
          navResponse = recovered.response;
          navHeaders = safeHeaders(navResponse);
          challengeSince = 0;
        }
        continue;
      }

      const loginBtn = await p.$('button:has-text("Log in")');
      if (loginBtn) {
        console.log('Login page detected.');
        break;
      }

      await p.waitForTimeout(1000);
    }

    finalTitle = await p.title().catch(() => '');
    const blocked = looksLikeCloudflareChallenge(finalTitle, safeHeaders(navResponse));
    const hasComposer = await p.$(COMPOSER_VISIBLE_SEL).catch(() => null);
    // Treat the full auth surface as "ready enough" — a logged-out page must still be
    // handed to ensureLoggedIn()/auto-login, not killed as page_load_failed. Covers
    // Log in / Sign up / Get started CTAs, the auth URL, and visible email/password fields.
    const authDom = await p.$(
      'button:has-text("Log in"), a:has-text("Log in"), button:has-text("Sign up"), a:has-text("Sign up"), a:has-text("Get started"), input[type="password"], input[name="username"], input[type="email"]'
    ).catch(() => null);
    // The URL alone is NOT enough while we are challenged: Cloudflare serves its interstitial
    // at whatever path we asked for, so a challenge on /auth/login would otherwise read as
    // "auth surface reached", get published, and leave auto-login poking at an interstitial
    // instead of retrying (Codex review). Real DOM controls still count either way — a login
    // form is not a challenge page.
    const authUrl = /\/auth\/(login|signup)|auth0\.com|\/log-in/i.test(p.url());
    const hasAuthSurface = !!authDom || (authUrl && !blocked);
    ready = !!(hasComposer || hasAuthSurface);

    const action = nextLoadAction({ ready, blocked, attempt, attempts: CF_LOAD_ATTEMPTS });
    if (action !== 'retry') break;

    // The pause shrinks to fit rather than cancelling the retry: asking again sooner beats
    // not asking at all, and a slow first navigation must not silently cost the second one.
    const gap = effectiveGapMs(retryGapMs(attempt, CF_RETRY_GAP_MS), remainingMs(), RETRY_ATTEMPT_RESERVE_MS);
    if (!gap) {
      console.log(
        `[load][cloudflare] challenged on attempt ${attempt}/${CF_LOAD_ATTEMPTS}, but the ` +
          `${Math.round(CF_LOAD_BUDGET_MS / 1000)}s page-load budget is spent — giving up so the ` +
          'caller gets a typed error instead of a request that outlives its own timeout',
      );
      break;
    }
    console.log(
      `[load][cloudflare] challenged on attempt ${attempt}/${CF_LOAD_ATTEMPTS} — ` +
        `re-navigating in ${Math.round(gap / 1000)}s (the verdict is per navigation, not permanent)`,
    );
    await p.waitForTimeout(gap);
  }

  // Still not usable after every attempt (stuck on Cloudflare or a blank SPA): fail fast with
  // a typed error and close the local page instead of publishing it — otherwise the next
  // getPage() returns it via the fast path and the bad state sticks. No saveSession() either.
  if (!ready) {
    console.log(`[load] page not ready after ${CF_LOAD_ATTEMPTS} attempt(s) (title="${finalTitle}") — failing fast (page_load_failed)`);
    const blockedByCloudflare = looksLikeCloudflareChallenge(finalTitle, safeHeaders(navResponse));
    if (blockedByCloudflare) await reportCloudflareBlock(p, navResponse);
    const e = new Error(blockedByCloudflare
      ? 'Cloudflare challenge did not clear'
      : 'ChatGPT page did not load');
    e.code = 'page_load_failed';
    if (blockedByCloudflare) e.cloudflareChallenge = true;
    throw e;
  }

  await saveSession();
  bindPage(slot, p); // publish only after full init AND session save succeed
  published = true;
  return p;
  } finally {
    if (!published) await p.close().catch(() => {});
  }
}

// Sentinel: the probe blew its Node-side deadline (see below).
const PROBE_DEADLINE = Symbol('probe-deadline');

// Discard a page whose renderer stopped answering. Closing it is what actually cancels the
// pending evaluate; clearing the singleton is what makes the next getPage() rebuild.
function closeWedgedPage(p) {
  try {
    if (p && (!p.isClosed || !p.isClosed())) p.close().catch(() => {});
  } catch {}
  const owner = p && pageToSlot.get(p);
  if (owner && owner.page === p) owner.page = null;
  // Keep the page→slot binding. recreatePage resolves the slot through it, and
  // dropping the binding makes that lookup fall back to slot 0.
}

// Race a promise against a wall-clock deadline that lives in NODE, not in the page.
function raceDeadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(PROBE_DEADLINE), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// One bounded call to ChatGPT's own session endpoint, executed inside the page so the
// session cookies apply. Returns true (live session) / false (confirmed logged out) /
// null (inconclusive: aborted, network error, non-2xx, unexpected schema) /
// PROBE_DEADLINE (the renderer never answered at all).
//
// The AbortController below lives in the renderer, so it is useless precisely when the
// renderer is wedged — `page.evaluate` would then never settle. That promise is what the
// watchdog publishes as its lease and what every request waits on, so an unbounded probe
// would deadlock the whole gateway (Codex review). Hence the outer Node-side deadline.
async function fetchSessionState(p, timeoutMs, { logErrors = false } = {}) {
  const evaluation = p.evaluate(async (budget) => {
    // Bounded: a hung endpoint must not wedge the (single) request queue.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), budget);
    try {
      const r = await fetch('/api/auth/session', { credentials: 'include', cache: 'no-store', signal: ctrl.signal });
      // 401 is an explicit "no session". 403 is NOT: Cloudflare/WAF answers 403 to a
      // request it dislikes, which says nothing about our cookies (Codex review).
      if (r.status === 401) return { v: false };
      if (!r.ok) return { v: null }; // 403 / 5xx / network / redirect → inconclusive, retry
      const j = await r.json().catch(() => null);
      if (!j || typeof j !== 'object' || Array.isArray(j)) return { v: null };
      // An envelope that carries `error` is NOT proof of a session, however complete the
      // rest of it looks. Observed 2026-07-31: after the refresh token died the endpoint
      // kept answering 200 with the stale user + accessToken AND
      // error:"RefreshAccessTokenError". The web app honours the error and renders the
      // anonymous page — so the token is worthless, and reading it as "in" is what let a
      // dead session pass 47 consecutive checks with session_valid=1 and no alert.
      // Inconclusive rather than a hard logout on purpose: 'out' drives autoLogin, which
      // clears the cookie jar, and an error that clears on retry must not cost a live
      // session. The DOM confirmation at the end of probeSessionState settles the real case.
      // Stringified defensively: this schema is unofficial and `error` has been seen as a
      // bare string, but an object would log as "[object Object]" and hide the one fact
      // this line exists to carry (agy review). Only the two conventional name fields are
      // quoted verbatim — an unnamed object is reduced to its KEY names, because an
      // unofficial schema's values may carry a credential and this ends up in the pod log.
      // Control characters are stripped for the same reason: a `\n` in the name would let
      // the endpoint forge a second log record (Codex review).
      if (j.error) {
        const name = typeof j.error === 'object'
          ? (j.error.code || j.error.message || `{${Object.keys(j.error).join(',')}}`)
          : j.error;
        return { v: null, err: String(name).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 80) };
      }
      // Positive signals: a live session carries accessToken (and a user object).
      if (j.accessToken || j.user) return { v: true };
      // Confirmed-empty object body ({}) = logged out. Any other shape (a changed
      // unofficial schema) is inconclusive → retried, then fail-closed.
      if (Object.keys(j).length === 0) return { v: false };
      return { v: null };
    } catch {
      return { v: null }; // abort / network error → inconclusive
    } finally {
      clearTimeout(t);
    }
  }, timeoutMs).catch(() => null);

  const settled = await raceDeadline(evaluation, timeoutMs + SESSION_PROBE_DEADLINE_SLACK_MS);
  if (settled === PROBE_DEADLINE) return PROBE_DEADLINE;
  if (!settled || typeof settled !== 'object') return null;
  // Logged once per probe (first attempt only), because this is the line whose absence made
  // the 2026-07-31 outage un-diagnosable from the logs: it took a second browser inside the
  // pod to discover the endpoint was answering 200-with-an-error all along.
  if (settled.err && logErrors) {
    console.log(`[session] /api/auth/session answered 200 but carries error="${settled.err}" — not proof of a live session`);
  }
  return settled.v === undefined ? null : settled.v;
}

/**
 * Tri-state session check: 'in' | 'out' | 'unknown'.
 *
 * `/api/auth/session` is the ONLY authoritative source and is now retried (a single 4 s
 * budget used to fall through to DOM heuristics on any hiccup). The DOM is consulted
 * only to CONFIRM a logout — never to confirm a login. The old "a visible composer means
 * we are logged in" rule is gone: ChatGPT renders the composer for anonymous visitors
 * (verified 2026-07-26 — anonymous page shows "Ask anything" plus Log in / Sign up), and
 * that rule is exactly what reported a dead session as healthy for 34 h.
 */
async function probeSessionState(p, opts = {}) {
  const attempts = opts.attempts || SESSION_PROBE_ATTEMPTS;
  const timeoutMs = opts.timeoutMs || SESSION_PROBE_TIMEOUT_MS;
  const delayMs = opts.delayMs === undefined ? SESSION_PROBE_RETRY_DELAY_MS : opts.delayMs;

  // URL short-circuit: страница auth/login = точно не залогинены
  try {
    const url = p.url();
    if (/\/auth\/(login|signup)|chatgpt\.com\/log-in|auth0\.com|chatgpt\.com\/?$.*[?#]?.*welcome/i.test(url)) {
      return 'out';
    }
  } catch {}

  for (let i = 0; i < attempts; i++) {
    const authed = await fetchSessionState(p, timeoutMs, { logErrors: i === 0 });
    if (authed === true) return 'in';
    if (authed === false) return 'out';
    if (authed === PROBE_DEADLINE) {
      // The renderer did not answer at all. Racing a deadline only bounds *our* wait — the
      // evaluate is still pending on that page, and any later call on the same page would
      // hang the same way (a deferred "reset pending" flag is not enough: whoever calls
      // getPage() next may not consume it). So close the wedged page right here: that
      // rejects the orphaned evaluate, guarantees the next getPage() builds a fresh one,
      // and stops ticks from stacking up hung calls (Codex review).
      console.log('[session] session probe hit its Node-side deadline — renderer wedged, discarding the page');
      markSessionDegraded('session probe deadline', slotOf(p));
      closeWedgedPage(p);
      // No DOM fallback: the page we would ask is the one we just threw away.
      return 'unknown';
    }
    if (i < attempts - 1 && delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  // Backend never answered conclusively. Look for a DEFINITIVE logged-out marker — the
  // anonymous login modal or the Log in / Sign up CTA. Finding one upgrades 'unknown' to
  // a confirmed 'out'; not finding one leaves us genuinely unsure. Wrapped whole: on a
  // closed/crashed page even building the locator can throw, and a session check must
  // return a verdict rather than blow up the caller.
  const loggedOutMarker = await Promise.resolve()
    .then(() =>
      p
        .locator(
          '#modal-no-auth-login, [data-testid="modal-no-auth-login"], button:has-text("Log in"), ' +
            'a:has-text("Log in"), button:has-text("Sign up"), a:has-text("Sign up for free")',
        )
        .first()
        .waitFor({ state: 'visible', timeout: SESSION_PROBE_DOM_TIMEOUT_MS }),
    )
    .then(() => true)
    .catch(() => false);
  if (loggedOutMarker) {
    console.log('[session] /api/auth/session inconclusive, DOM shows logged-out markers → out');
    return 'out';
  }
  console.log('[session] /api/auth/session inconclusive and no DOM verdict → unknown (treated as logged out)');
  return 'unknown';
}

/**
 * Rebuild the page, waiting for the OLD one to actually close.
 *
 * `resetPage()` fires `page.close()` without awaiting it, which is fine when nothing races
 * the teardown — but here the very next call builds a replacement, and an overlapping close
 * on the same context is exactly the kind of teardown that leaves an orphaned renderer
 * (Codex review). Waiting is cheap next to the page-creation budget we are about to spend.
 */
async function recreatePage(stale) {
  const slot = slotOf(stale);
  if (slot.page === stale) {
    slot.page = null;
    if (stale) pageToSlot.delete(stale);
  }
  if (stale && !stale.isClosed()) {
    // Bounded: this runs on the path that handles pages which are ALREADY misbehaving, and
    // close() on a wedged renderer can hang indefinitely (agy review). Waiting is worth a
    // few seconds to avoid an overlapping teardown; it is never worth the request.
    await raceDeadline(stale.close().catch(() => {}), PAGE_CLOSE_DEADLINE_MS);
  }
  const fresh = await getPage(slot);
  await dismissModals(fresh);
  return fresh;
}

/**
 * One session verdict for the REQUEST path, with a single stale-page recovery.
 *
 * Observed 2026-07-29, twice, on two different pods: the startup probe reported 'in' and the
 * first request ~a minute later reported 'unknown' on the SAME page — a page that has been
 * sitting idle gets its in-page XHRs challenged, while a freshly navigated one does not. The
 * startup path is the proof: navigation produces a conclusive verdict from the same cookies.
 *
 * So an inconclusive verdict is not accepted until the page has been rebuilt once and
 * re-probed. This matters because the streak it would otherwise feed escalates, and no
 * amount of "we could not check" should be allowed to act on a session that is in fact live.
 *
 * Rebuilding costs up to the page-creation budget (~90 s), so only the FIRST unknown of a
 * streak pays for it; later ones refuse cheaply until the streak breaks. Dependencies are
 * injected so the policy is testable without a browser.
 */
async function probeSessionWithRecovery(p, {
  probe = probeSessionState,
  renavigate = () => recreatePage(p),
  record = (state, reason) => sessionHealth.recordProbe(state, reason),
  consecutiveUnknown = 0,
} = {}) {
  let state = await probe(p);
  record(state, 'request');
  if (state !== 'unknown' || consecutiveUnknown > 0) {
    return { state, page: p, renavigated: false };
  }

  console.log('[session] inconclusive on the existing page — rebuilding it once before this counts');
  const fresh = await renavigate();
  state = await probe(fresh);
  record(state, 'request_renavigate');
  return { state, page: fresh, renavigated: true };
}

// Boolean gate used everywhere a page is about to be driven. FAIL-CLOSED: anything short
// of a confirmed live session counts as "not logged in", so an unverifiable session gets
// re-established instead of silently serving broken requests.
async function isLoggedIn(p) {
  return (await probeSessionState(p)) === 'in';
}

async function isContentFailed(p) {
  return await p.evaluate(() => /content failed to load/i.test(document.body.innerText || '')).catch(() => false);
}

/**
 * @returns {Promise<false | {response: any}>} false when there was nothing to recover;
 *   otherwise the LAST navigation response, or `{response: null}` if recovery went through
 *   the "Try again" button instead of a reload.
 *
 * The response is returned, not discarded, because the caller's Cloudflare verdict is keyed on
 * navigation headers: a recovery reload that comes back `cf-mitigated: challenge` with an empty
 * title would otherwise be judged by the ORIGINAL goto's headers and never retried (Codex
 * review, round 2).
 */
async function recoverContentFailed(p, { deadline } = {}) {
  if (!await isContentFailed(p)) return false;

  // Each reload is bounded by the caller's deadline when there is one: this runs inside the
  // page-load budget, and two 30 s reloads per iteration would blow through it (Codex review).
  const reloadTimeout = () => (deadline
    ? Math.min(30000, Math.max(0, deadline - Date.now()))
    : 30000);

  // Sleeps are clamped the same way: a recovery that "succeeded" must not keep waiting after
  // the caller's budget is gone (Codex review, round 4).
  const boundedWait = (ms) => p.waitForTimeout(deadline ? Math.min(ms, Math.max(0, deadline - Date.now())) : ms);

  console.log('[load] ChatGPT content failed to load — trying recovery...');
  const tryAgain = p.getByRole('button', { name: /try again/i }).first();
  let response = null;
  try {
    await tryAgain.click({ timeout: 1500 });
    await boundedWait(3000);
  } catch {
    const t = reloadTimeout();
    if (t > 0) response = await p.reload({ waitUntil: 'domcontentloaded', timeout: t }).catch(() => null);
  }

  if (await isContentFailed(p)) {
    const t = reloadTimeout();
    if (t > 0) {
      response = await p.reload({ waitUntil: 'domcontentloaded', timeout: t }).catch(() => null) || response;
    }
  }
  await boundedWait(1500).catch(() => {});
  await dismissModals(p).catch(() => {});
  return { response };
}

// ==== Session degradation recovery (2026-07-10: three incidents in one day) ====
// Degraded-session signatures (stuck pill menu, hidden send button under the Work
// onboarding overlay) used to require a MANUAL pod restart. Instead: failures mark a
// pending page reset; the next operation consumes it (fresh page), a repeat escalates to
// hardResetBrowser(); /health/live (see src/progress.js) is the last-resort pod restart.
// Explicit two-level machine (Codex result-review): 'healthy' → page reset puts us in
// 'probation'; a degradation DURING probation escalates straight to hardResetBrowser().
// Probation ends ONLY on a verified-healthy completion (markHealthyCompletion) — not
// merely on the next request arriving, which used to let repeated menu-fails ping-pong
// on page resets forever without ever escalating.
function markSessionDegraded(reason, slot = null) {
  const target = slot || getSlot(0);
  target.pendingReset = target.recoveryState === 'probation' ? 'hard' : 'page';
  console.log(`[recovery] session degraded (${reason}) — ${target.pendingReset} reset pending`);
}

// Drop a pending reset that has already been satisfied by a rebuild we just did ourselves.
// Only ever called after a CONFIRMED-live probe on the fresh page, so this cannot swallow a
// degradation that still needs acting on.
function consumePendingReset(slot, reason) {
  const target = slot || getSlot(0);
  if (!target.pendingReset) return;
  console.log(`[recovery] dropping the pending ${target.pendingReset} reset — ${reason}`);
  target.pendingReset = null;
}

// A fully healthy op (verified level switch or clean completion) ends probation
// on THIS slot only. Slot B recovering must not clear slot A's probation.
function markHealthyCompletion(slot = getSlot(0)) {
  const target = slot;
  if (target.recoveryState !== 'healthy') console.log('[recovery] healthy completion — probation over');
  target.recoveryState = 'healthy';
  target.menuFailures = 0;
}

// Called at the start of every operation, BEFORE ensureLoggedIn (getPage recreates the page).
// A page reset touches only this slot. A hard reset is maintenance: it cannot run
// while this job still holds the slot, so the job is handed back to the pool.
async function maybeRecoverSession(slot = getSlot(0)) {
  if (!slot.pendingReset) return;
  const kind = slot.pendingReset;
  slot.pendingReset = null;
  if (kind === 'recycle') {
    resetPage(slot);
    return;
  }
  if (kind === 'hard') {
    console.log('[recovery] degradation during probation — hard browser reset');
    slot.recoveryState = 'probation';
    await runOrDefer('hard-reset', () => hardResetBrowser(), slot, {
      exclusive: false,
      code: 'page_load_failed',
      message: 'session degraded during probation — hard reset requested',
    });
    return;
  }
  console.log('[recovery] consuming pending page reset (entering probation)');
  slot.recoveryState = 'probation';
  resetPage(slot);
}

// Work-onboarding overlay (rolled out with the Pro/Work update, 2026-07-10): a dialog with
// a Skip button that covers the composer — the send button becomes "invisible" and Enter
// goes nowhere. Dismiss with a REAL click (React/Radix must unmount it properly; raw DOM
// removal leaves a pointer-events lock on <body>), then persist the acknowledged state.
async function dismissWorkOnboarding(p) {
  try {
    // Scoped to the onboarding surface (`button.behavior-btn` / a dialog) — a bare
    // Skip/«Пропустить» text-match could hit the A/B image-variant block in reuseChat.
    const skip = p.locator('button.behavior-btn, [role="dialog"] button')
      .filter({ hasText: /^(пропустить|skip)$/i }).first();
    // NB: locator.isVisible() returns IMMEDIATELY (its timeout option is ignored) — a
    // late-rendering overlay needs a real wait (agy result-review).
    const visible = await skip.waitFor({ state: 'visible', timeout: 800 }).then(() => true).catch(() => false);
    if (!visible) return false;
    await skip.click({ timeout: 1200 });
    await p.waitForTimeout(500).catch(() => {});
    // Clear a possible leftover click-lock, then persist so the overlay doesn't return
    // on the next fresh page from the same session.
    await p.evaluate(() => {
      document.body.style.pointerEvents = 'auto';
      document.documentElement.style.pointerEvents = 'auto';
    }).catch(() => {});
    await saveSession().catch(() => {});
    console.log('[ui-adapter] Work onboarding dismissed (Skip clicked)');
    return true;
  } catch {
    return false;
  }
}

// Unified composer preflight — MUST run before any composer interaction, including
// reuseChat turns: dismiss overlays first, then force the Chat surface, then legacy modals.
async function composerPreflight(p) {
  await dismissWorkOnboarding(p);
  await ensureChatMode(p);
  await dismissModals(p);
}

// Work can use an agentic composer. Check the native Chat/Work switcher before typing.
function readChatSwitcher() {
  const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const buttons = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]')).filter(visible);
  const chat = buttons.find((b) => norm(b.innerText || b.textContent) === 'chat');
  const work = buttons.find((b) => norm(b.innerText || b.textContent) === 'work');
  if (!chat || !work) return { present: false };
  const isActive = (el) =>
    ['aria-selected', 'aria-checked', 'aria-pressed'].some((attr) => el.getAttribute(attr) === 'true') ||
    ![null, '', 'false'].includes(el.getAttribute('aria-current')) ||
    ['active', 'checked', 'on'].includes(el.getAttribute('data-state'));
  return { present: true, chatActive: isActive(chat), workActive: isActive(work) };
}

async function ensureChatMode(p) {
  try {
    const seg = await p.evaluate(readChatSwitcher);
    if (!seg || !seg.present) return;
    if (seg.chatActive && !seg.workActive) return;
    // Work active — or the active marker is unreadable. Clicking Chat is idempotent.
    const clicked = await p.getByRole('button', { name: /^chat$/i }).first()
      .click({ timeout: 1200 }).then(() => true, () => false);
    await p.waitForTimeout(600).catch(() => {});
    const after = await p.evaluate(readChatSwitcher).catch(() => ({}));
    if (after?.chatActive && !after.workActive) return;
    const pillNow = stripTierCaption(await p.locator(TIER_TRIGGER_VISIBLE_SEL).last().innerText({ timeout: 800 }).catch(() => ''));
    // Chat can prepend a bare version to a known tier ("6 Pro"). Keep the Work fallback
    // for other model-prefixed labels when the switcher's selection is unavailable.
    const bareVersionTier = /^\d[\d.]*\s+(.+)$/.exec(pillNow);
    const chatTier = clicked && bareVersionTier && Object.values(LEVEL_MATCH).some((level) => level.test(bareVersionTier[1]));
    const looksWork = after?.workActive || (PILL_MODEL_PREFIX.test(pillNow) && !chatTier);
    console.log(`[ui-adapter] Chat/Work switcher: forced Chat (workActive=${Boolean(after?.workActive)}, pill now "${pillNow}"${looksWork ? ' — STILL LOOKS LIKE WORK' : ''})`);
    if (looksWork) {
      markSessionDegraded('still on Work surface after forced Chat switch', slotOf(p));
      const err = new Error('Could not switch composer from Work to Chat');
      err.code = 'page_load_failed';
      throw err;
    }
  } catch (err) {
    if (err && err.code === 'page_load_failed') throw err;
    // best-effort otherwise — switcher may simply be absent
  }
}

async function ensureNewChat(p) {
  const url = p.url();
  if (url !== `${CHATGPT_URL}/` && url !== CHATGPT_URL) {
    await p.goto(CHATGPT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }

  await recoverContentFailed(p);

  for (let i = 0; i < 15; i++) {
    const textarea = await p.$(COMPOSER_VISIBLE_SEL);
    if (textarea) break;
    await p.waitForTimeout(1000);
  }

  await composerPreflight(p);
  await clearComposer(p);
  await removePendingAttachments(p);
}

// Multi-turn: open an EXISTING conversation (https://chatgpt.com/c/<uuid>) instead of
// starting a new chat. The id is validated (UUID) both here and at the route layer —
// it is interpolated into a URL, so nothing else may pass. A conversation that does
// not load (deleted, foreign account, bad id) fails fast as page_load_failed.
async function openConversation(p, conversationId) {
  if (!isValidConversationId(conversationId)) {
    const e = new Error(`Invalid conversation_id: ${String(conversationId).slice(0, 64)}`);
    e.code = 'invalid_request';
    throw e;
  }
  const target = `${CHATGPT_URL}/c/${conversationId.toLowerCase()}`;
  if (p.url() !== target) {
    console.log(`[multi-turn] opening existing conversation ${conversationId}`);
    await p.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }

  await recoverContentFailed(p);

  let composer = null;
  for (let i = 0; i < 15; i++) {
    composer = await p.$(COMPOSER_VISIBLE_SEL);
    if (composer) break;
    // A missing/foreign conversation bounces back to the new-chat URL or shows an
    // error state — poll a bit, then fail below if the composer never appeared.
    await p.waitForTimeout(1000);
  }
  // NB: a valid-but-unknown UUID must NOT be classified page_load_failed — that kind
  // is transient/retryable and repeated attempts escalate to a hard browser reset,
  // letting one bad client id burn the whole session (Codex P1). Deterministic
  // failure → dedicated non-retryable kind, HTTP 404.
  if (!composer) {
    const e = new Error(`Conversation ${conversationId} did not load (not found or not accessible from this account)`);
    e.code = 'conversation_not_found';
    throw e;
  }
  // The composer can exist while the SPA silently dropped us on a NEW chat (id not
  // found → redirect to /). Continuing there would fork a fresh conversation while
  // the client believes it continued the old one — fail honestly instead.
  if (conversationIdFromUrl(p.url()) !== conversationId.toLowerCase()) {
    const e = new Error(`Conversation ${conversationId} is not open (redirected to ${p.url()})`);
    e.code = 'conversation_not_found';
    throw e;
  }

  await composerPreflight(p);
  await clearComposer(p);
  await removePendingAttachments(p);
}

// Count visible "Remove …" chips that ChatGPT renders for each pending attachment
// in the composer. Covers Remove file/attachment/image and Russian "Удалить".
async function countAttachmentChips(p) {
  return await p.evaluate((sel) => document.querySelectorAll(sel).length, ATTACHMENT_REMOVE_SEL)
    .catch(() => 0);
}

// Upload one or more images to the chat via the native <input type="file"> element.
// imageInputs: single {buffer, mimeType, filename} or array thereof.
// Atomic: a single setInputFiles(array) — appending later would REPLACE the file set.
// Retries the whole set up to UPLOAD_MAX_ATTEMPTS times (default 3) requiring the
// final chip count to be >= files.length before considering the upload confirmed.
// Returns the number of attachment chips visible after the last attempt. Caller
// should compare to files.length to decide whether to fail the request.
async function uploadImage(p, imageInputs) {
  const list = Array.isArray(imageInputs) ? imageInputs : [imageInputs];
  if (list.length === 0) return 0;

  const files = list.map((inp, i) => ({
    name: inp.filename || `upload_${i}.png`,
    mimeType: inp.mimeType || 'image/png',
    buffer: inp.buffer,
  }));
  const totalBytes = files.reduce((sum, f) => sum + (f.buffer ? f.buffer.length : 0), 0);
  const maxAttempts = parseInt(process.env.UPLOAD_MAX_ATTEMPTS, 10) || 3;
  // Per-attempt wait budget. Keep parity with the previous single-shot timing
  // (30+10*(N-1) cap 60) so a slow-but-eventual preview still wins on attempt 1.
  // Retries only trigger when the chip count is truly stuck below files.length.
  const waitIters = Math.min(30 + 10 * (files.length - 1), 60);

  // Prefer the photos input over the camera one (FILE_INPUT_SEL, ./composer-dom).
  // React on this input ignores Playwright's setInputFiles alone — we must
  // dispatch input/change events ourselves to wake the composer.
  const fileInput = p.locator(FILE_INPUT_SEL).first();
  await fileInput.waitFor({ state: 'attached', timeout: 10000 });

  let lastChipCount = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      // Before wiping anything, double-check that the previous attempt didn't get
      // a late preview chip — if it did, accept success instead of clobbering it.
      const lateCount = await countAttachmentChips(p);
      if (lateCount >= files.length) {
        console.log(`[upload] Attempt ${attempt - 1}: preview confirmed late (${lateCount}/${files.length} chips), skipping retry`);
        await p.waitForTimeout(500 + 200 * Math.max(0, files.length - 1));
        await p.waitForTimeout(1000);
        return lateCount;
      }
      // Clear any leftover chips from the previous failed attempt before retrying.
      console.log(`[upload] Attempt ${attempt}/${maxAttempts}: clearing leftover attachments...`);
      await removePendingAttachments(p);
      // Reset the input file set as well — late chip events from the previous
      // setInputFiles could otherwise arrive after we resubmit.
      await fileInput.setInputFiles([]).catch(() => {});
      for (let i = 0; i < 5; i++) {
        const c = await countAttachmentChips(p);
        if (c === 0) break;
        await p.waitForTimeout(500);
      }
    }

    console.log(`[upload] Attempt ${attempt}/${maxAttempts}: uploading ${files.length} file(s) via setInputFiles (${totalBytes} bytes total)...`);
    await fileInput.setInputFiles(files);
    await fileInput.evaluate((el) => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }).catch(() => {});

    let confirmedThisAttempt = 0;
    for (let i = 0; i < waitIters; i++) {
      const chipCount = await countAttachmentChips(p);
      if (chipCount > confirmedThisAttempt) confirmedThisAttempt = chipCount;
      if (chipCount >= files.length) break;
      await p.waitForTimeout(1000);
    }

    lastChipCount = confirmedThisAttempt;
    if (confirmedThisAttempt >= files.length) {
      console.log(`[upload] Attempt ${attempt}: preview confirmed (${confirmedThisAttempt}/${files.length} chips)`);
      // Small settle — ChatGPT React state can flicker between setInputFiles and visible chip
      await p.waitForTimeout(500 + 200 * Math.max(0, files.length - 1));
      await p.waitForTimeout(1000);
      return confirmedThisAttempt;
    }

    console.log(`[upload] Attempt ${attempt}: only ${confirmedThisAttempt}/${files.length} chips visible after ~${waitIters}s`);
  }

  console.log(`[upload] All ${maxAttempts} attempts exhausted — only ${lastChipCount}/${files.length} chips visible`);
  return lastChipCount;
}

async function clearComposer(p) {
  const textareaLocator = p.locator(COMPOSER_VISIBLE_SEL);
  const count = await textareaLocator.count();
  if (!count) return;

  await dismissBlockingOverlay(p);
  await textareaLocator.first().click();
  await p.waitForTimeout(150);
  await p.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
  await p.keyboard.press('Backspace');
  await p.waitForTimeout(150);
}

async function removePendingAttachments(p) {
  await p.evaluate((sel) => {
    document.querySelectorAll(sel).forEach((btn) => btn.click());
  }, ATTACHMENT_REMOVE_SEL).catch(() => {});
}

let snapshotSequence = 0;
let stallSnapshotQueue = Promise.resolve();
function pruneStallSnapshots() {
  const pairs = new Map();
  for (const name of fs.readdirSync(DEBUG_SNAPSHOT_DIR)) {
    if (!/_text_(?:rescue|stalled)\.(?:png|html)$/.test(name)) continue;
    const base = name.replace(/\.(?:png|html)$/, '');
    const at = fs.statSync(`${DEBUG_SNAPSHOT_DIR}/${name}`).mtimeMs;
    const pair = pairs.get(base) || { base, at, files: [] };
    pair.at = Math.max(pair.at, at);
    pair.files.push(name);
    pairs.set(base, pair);
  }
  const oldest = [...pairs.values()].sort((a, b) => b.at - a.at || b.base.localeCompare(a.base)).slice(STALL_SNAPSHOT_KEEP);
  for (const pair of oldest) {
    for (const name of pair.files) fs.unlinkSync(`${DEBUG_SNAPSHOT_DIR}/${name}`);
  }
}

async function saveDebugSnapshot(p, label) {
  const stall = label === 'text_rescue' || label === 'text_stalled';
  if (stall ? !STALL_SNAPSHOTS_ENABLED : !DEBUG_SNAPSHOTS_ENABLED) return;
  const save = async () => {
    try {
      fs.mkdirSync(DEBUG_SNAPSHOT_DIR, { recursive: true });
      const ts = new Date(Date.now()).toISOString().replace(/[:.]/g, '-');
      const base = `${DEBUG_SNAPSHOT_DIR}/${ts}_s${slotOf(p).id}_${++snapshotSequence}_${label}`;
      const png = await raceDeadline(p.screenshot({ fullPage: true }), 5000).catch(() => null);
      if (Buffer.isBuffer(png)) fs.writeFileSync(`${base}.png`, png);
      const html = await raceDeadline(p.content(), 5000).catch(() => '');
      if (typeof html === 'string' && html) fs.writeFileSync(`${base}.html`, html);
      if (stall) pruneStallSnapshots();
      console.log(`[debug] Snapshot saved: ${base}.{png,html}`);
    } catch (e) {
      console.log('[debug] Snapshot failed:', e.message);
    }
  };
  if (!stall) return save();
  // Keep both files and retention in one critical section across all slots.
  const pending = stallSnapshotQueue.then(save);
  stallSnapshotQueue = pending.catch(() => {});
  return pending;
}

async function captureConversationState(p) {
  return await p.evaluate(() => {
    const text = document.body.innerText || '';
    // Keep the filter in sync with imageOutcomePredicate: user-turn images (uploaded
    // attachments rendered in sent messages) are excluded on both sides of the diff.
    const notInUserTurn = (el) => !(el.closest && el.closest('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-user-message-bubble]'));
    const imageIds = Array.from(document.querySelectorAll('div[id^="image-"]'))
      .filter(notInUserTurn)
      .map(el => el.id)
      .filter(Boolean);
    const largeImages = Array.from(document.querySelectorAll('img'))
      .filter(img => img.naturalWidth > 200 && img.naturalHeight > 200 && img.src)
      .filter(notInUserTurn)
      .map(img => img.src);

    return {
      imageIds,
      largeImages,
      tailText: text.slice(-500),
    };
  });
}

async function captureTextState(p) {
  return await p.evaluate(() => {
    const getAssistantMessages = () => {
      const explicit = Array.from(document.querySelectorAll('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]'));
      const nodes = explicit.length
        ? explicit
        : Array.from(document.querySelectorAll('article, [data-testid*="conversation-turn"]'))
          .filter(el => {
            const text = (el.innerText || '').trim();
            return text && !/^\s*(you|вы)\s*$/i.test(text);
          });
      return nodes
        .map(el => {
          // The current UI wraps markdown with an sr-only "ChatGPT said:" heading.
          // Read the answer element so accessibility labels never enter API content.
          const content = el.querySelector('[data-markdown-text-style="assistant-message"]')
            || el.querySelector('.markdown') || el;
          return (content.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
        })
        .filter(Boolean);
    };

    const assistantMessages = getAssistantMessages();
    return {
      assistantCount: assistantMessages.length,
      lastAssistantText: assistantMessages[assistantMessages.length - 1] || '',
      bodyTail: (document.body.innerText || '').slice(-1000),
    };
  });
}

// Runs IN THE PAGE (self-contained): read the conversation with the page's own cookies and
// access token — the same GETs the app makes itself. Returns only the active branch from
// current_node up to the latest user message, so a long chat does not cross the bridge.
async function conversationPollInPage({ id, paths, timeoutMs }) {
  const get = async (url, headers) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { headers, credentials: 'include', cache: 'no-store', signal: ctrl.signal });
    } finally { clearTimeout(timer); }
  };
  let token = null;
  try {
    const r = await get('/api/auth/session', {});
    if (r.ok) token = ((await r.json()) || {}).accessToken || null;
  } catch {}
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  const tried = [];
  for (const template of paths) {
    const path = template.replace('{id}', id);
    let r;
    try {
      r = await get(path, headers);
    } catch (e) {
      tried.push({ path: template, error: String((e && e.message) || e).slice(0, 120) });
      continue;
    }
    if (!r.ok) { tried.push({ path: template, status: r.status }); continue; }
    let data = null;
    try { data = await r.json(); } catch {}
    if (!data || typeof data !== 'object' || !data.mapping || typeof data.mapping !== 'object' || !data.current_node) {
      tried.push({ path: template, status: r.status,
        shape: data && typeof data === 'object' ? Object.keys(data).slice(0, 12).join(',') : typeof data });
      continue;
    }
    const mapping = {};
    const seen = new Set();
    let nodeId = data.current_node;
    while (nodeId && data.mapping[nodeId] && !seen.has(nodeId)) {
      seen.add(nodeId);
      const node = data.mapping[nodeId];
      mapping[nodeId] = node;
      if (node.message && node.message.author && node.message.author.role === 'user') break;
      nodeId = node.parent;
    }
    let streamStatus = null;
    try {
      const st = await get(`/backend-api/conversation/${id}/stream_status`, headers);
      streamStatus = `${st.status} ${(await st.text()).replace(/\s+/g, ' ').slice(0, 160)}`;
    } catch {}
    return { ok: true, path: template, token: !!token, streamStatus,
      data: { conversation_id: data.conversation_id || id, current_node: data.current_node, mapping } };
  }
  return { ok: false, token: !!token, tried };
}

// One poll → { kind: 'ok', snap, path, streamStatus } | { kind: 'unsupported', detail }
// (the endpoint refuses or answers an unknown shape: fall back to reload) |
// { kind: 'error', detail } (transient: retry on the next interval).
async function pollConversation(p, conversationId, notBeforeSec, maxWaitMs = Infinity) {
  let timer;
  // Never wait for a poll past the caller's remaining budget (the poll budget or the request
  // deadline of an empty-turn resend), but always give it at least a second.
  const waitMs = Math.max(1000, Math.min(BG_POLL_FETCH_TIMEOUT_MS * 4, maxWaitMs));
  let res;
  try {
    res = await Promise.race([
      p.evaluate(conversationPollInPage, { id: conversationId, paths: BG_POLL_PATHS, timeoutMs: BG_POLL_FETCH_TIMEOUT_MS }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('poll deadline')), waitMs); }),
    ]);
  } catch (e) {
    return { kind: 'error', detail: String((e && e.message) || e).slice(0, 160) };
  } finally { clearTimeout(timer); }
  if (!res || typeof res !== 'object') return { kind: 'unsupported', detail: 'no result from the page' };
  if (!res.ok) {
    const tried = Array.isArray(res.tried) ? res.tried : [];
    const detail = `token=${res.token ? 'yes' : 'no'} ${JSON.stringify(tried)}`;
    const refused = tried.length > 0 && tried.every(t => t.shape !== undefined || [401, 403, 404].includes(t.status));
    return { kind: refused ? 'unsupported' : 'error', detail };
  }
  const snap = extractTurnAnswer(res.data, { notBeforeSec });
  if (!snap) return { kind: 'unsupported', detail: `unparsable conversation from ${res.path}` };
  return { kind: 'ok', snap, path: res.path, streamStatus: res.streamStatus || null,
    shape: snap.isComplete ? '' : describeTurn(res.data), fingerprint: turnFingerprint(res.data) };
}

function backgroundPollBudgetMs(thinkingMode, inputMs) {
  const base = HEAVY_THINKING_MODES.has(thinkingMode) ? BG_POLL_BUDGET_MS.heavy
    : thinkingMode && thinkingMode !== 'instant' ? BG_POLL_BUDGET_MS.thinking : BG_POLL_BUDGET_MS.instant;
  // Same slow-input discount as the base response window: the request already spent it.
  const overrun = CHAT_COMPLETION_TIMEOUT_MS - responseBaseBudgetMs(inputMs);
  return Math.max(base - overrun, CHAT_STREAM_RESCUE_MS * 2);
}

// Placeholder text ChatGPT shows in the assistant message bubble WHILE reasoning
// is still in progress (the collapsible "Thinking" block before the actual answer
// is streamed in). If the extractor grabs this and returns early, the caller sees
// {"text":"Thinking"} instead of the real reply. Match the exact placeholder forms
// we have observed; anything longer or substantively different is treated as a
// real answer.
const REASONING_PLACEHOLDER_RE = /^(?:thinking|reasoning|thought for[^\n]*|думаю|размышляю|размышляет|анализирую|анализ)[\s.…]*$/i;
function isReasoningPlaceholder(text) {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length > 80) return false;
  return REASONING_PLACEHOLDER_RE.test(trimmed);
}

async function waitAndExtractText(p, beforeState = { assistantCount: 0, lastAssistantText: '', bodyTail: '' }, options = {}) {
  console.log('Waiting for text response...');
  const start = Date.now();
  let bestText = '';
  let stableSince = 0;
  const isThinking = options.thinkingMode && options.thinkingMode !== 'instant';
  // Reasoning streams the answer AFTER an internal "Thinking" placeholder pass —
  // require a longer stable window so we don't snapshot the placeholder by accident.
  const stableMs = isThinking ? 5000 : 2500;

  // Adaptive deadline: starts at the base budget and is extended once if ChatGPT is
  // still actively generating when it elapses (stop-button visible at the boundary).
  const baseBudgetMs = responseBaseBudgetMs(options.inputMs);
  if (baseBudgetMs < CHAT_COMPLETION_TIMEOUT_MS) {
    console.log(`[chat] slow prompt input (${Math.round(options.inputMs / 1000)}s) — response base window ${Math.round(baseBudgetMs / 1000)}s`);
  }
  // Hard ceiling from the caller (the empty-turn retry): no window, extension or poll budget
  // may outlive what is left of the request budget.
  const hardDeadline = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Infinity;
  let deadline = Math.min(start + baseBudgetMs, hardDeadline);
  let extended = false;
  // The app can retain an inactive workspace with its own Stop button in the
  // DOM. Only a visible control can block completion or the read-only rescue.
  const STOP_BTN_SELECTOR = 'button[data-testid="stop-button"]:visible, button[aria-label="Stop generating"]:visible, button[aria-label="Stop"]:visible, button[aria-label="Остановить"]:visible';

  // Stuck-generation guard state: any observable change in the assistant text or body tail
  // counts as progress. See CHAT_STALL_WINDOW_MS. Thinking modes get a doubled window —
  // long reasoning can legitimately keep the visible text static for a while, and cutting
  // a live extended run is worse than waiting one extra window on a stuck one.
  // The top tiers (extra_high, pro) get three windows; with the default 120 s that is the
  // whole base budget, so they end on the deadline rather than on the stall guard.
  const stallWindowMs = HEAVY_THINKING_MODES.has(options.thinkingMode) ? CHAT_STALL_WINDOW_MS * 3
    : isThinking ? CHAT_STALL_WINDOW_MS * 2 : CHAT_STALL_WINDOW_MS;
  let lastSnapshot = null;
  let lastProgressAt = start;
  // When a visible Stop button was last seen by any probe of this turn (0 = never).
  let lastStopSeenAt = 0;
  const probeStop = async () => {
    const btn = await p.$(STOP_BTN_SELECTOR).catch(() => null);
    if (btn) lastStopSeenAt = Date.now();
    return btn;
  };
  let lastChunkSeenAt = 0;
  // Stream-rescue: максимум один reload за turn (флаг взводится ТОЛЬКО при фактическом
  // reload — пропуск из-за URL не /c/ не сжигает попытку; result-ревью Codex+agy).
  let rescueAttempted = false;
  let rescueSkipLogged = false;
  let rescueDeferLogged = false;
  // Background-answer poll (see BG_POLL_*): engaged instead of the reload once the response
  // stream has closed without an answer; reload stays the fallback when the poll is refused.
  let bgPoll = null;
  let bgPollUnsupported = false;

  // Backend-api capture (READ_VIA_BACKEND_API=1): preferred source when it delivers a
  // complete answer; DOM scraping below stays untouched as the fallback.
  const capture = options.capture || null;
  let lastBackendLen = 0;
  const emitDelta = (fullText) => {
    if (!options.onDelta || !fullText) return;
    try { options.onDelta(fullText); } catch {}
  };

  while (true) {
    await settlePostFailure(capture);
    throwBackendPostFailure(capture);
    if (capture) {
      // Raw SSE chunks of this turn (reasoning included) are live progress even while the
      // answer text has not started yet.
      if (capture.lastChunkAt && capture.lastChunkAt !== lastChunkSeenAt) {
        lastChunkSeenAt = capture.lastChunkAt;
        lastProgressAt = Date.now();
      }
      const snap = capture.snapshot();
      if (snap.lastAssistantText.length !== lastBackendLen) {
        lastBackendLen = snap.lastAssistantText.length;
        lastProgressAt = Date.now(); // streamed backend deltas are live progress
        emitDelta(snap.lastAssistantText);
      }
      // During the mid-answer check a late finish of the same stream (the full body merged
      // after the close) still wins over the poll.
      if (snap.isComplete && snap.lastAssistantText && (snap.messageComplete || !(bgPoll && bgPoll.midAnswer))) {
        // The stream is over, but did the ANSWER finish? ChatGPT also closes the stream of a turn
        // it abandoned mid-answer; that text is a cut, not the reply (2026-10-31). Without the
        // message's own finish the conversation decides: finished → its text, frozen → empty_turn.
        const id = conversationIdFromUrl(p.url()) || snap.conversationId;
        if (snap.messageComplete || bgPollUnsupported || !isValidConversationId(id)) {
          const how = snap.messageComplete ? ''
            : '; the stream closed before the answer message finished and the conversation cannot be polled — taken as is';
          console.log(`[backend-read] answer taken from backend-api stream (${snap.lastAssistantText.length} chars${how})`);
          return { text: snap.lastAssistantText, conversationId: snap.conversationId || conversationIdFromUrl(p.url()) };
        }
        const budgetMs = backgroundPollBudgetMs(options.thinkingMode, options.inputMs);
        const until = Math.min(Math.max(start + budgetMs, deadline), hardDeadline);
        bgPoll = { id, until, nextAt: Date.now(), errors: 0, polls: 0, lastView: null,
          fingerprint: null, samePolls: 0, midAnswer: true };
        console.log(`[backend-read] the response stream closed before the answer message finished (${snap.lastAssistantText.length} chars) — polling the conversation every ${Math.round(BG_POLL_INTERVAL_MS / 1000)}s for up to ${Math.round((until - start) / 1000)}s after submit to confirm it`);
        logStallBackend(slotOf(p), capture);
      }
      // Post-reload path (stream-rescue): the conversation GET carries the finished
      // answer. Only trust a fetch made during THIS turn with genuinely new text.
      const fetched = slotOf(p).lastConversationFetch;
      if (fetched && fetched.at >= start
          && fetched.isComplete && fetched.lastAssistantText
          && fetched.lastAssistantText !== (beforeState.lastAssistantText || '')) {
        console.log('[backend-read] answer taken from conversation fetch after reload');
        emitDelta(fetched.lastAssistantText);
        return {
          text: fetched.lastAssistantText,
          conversationId: fetched.conversationId || conversationIdFromUrl(p.url()),
        };
      }
    }

    const state = await captureTextState(p).catch(() => null);
    if (state) {
      // Successful page poll = the browser event loop is alive — feed /health/live so a
      // long legitimate wait is never mistaken for a wedged process.
      liveness.touch(slotOf(p).jobId);
      const snapshot = `${state.assistantCount}\u0000${state.lastAssistantText}\u0000${state.bodyTail}`;
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        lastProgressAt = Date.now();
      }
      if (/content failed to load/i.test(state.bodyTail || '')) {
        await saveDebugSnapshot(p, 'content_failed').catch(() => {});
        const err = new Error('ChatGPT content failed to load');
        err.code = 'page_load_failed';
        throw err;
      }

      // The other way an exhausted Pro quota shows up: the tier stayed selectable, we ran on
      // it, and instead of an answer ChatGPT posts a limit notice. Before this it burned the
      // whole budget and surfaced as a timeout — plus a stall-abort that marked the session
      // degraded, i.e. a page reset over a perfectly healthy session.
      //
      // Only checked while there is no answer yet, and the caller's own prompt is subtracted
      // (it is on the page too). No resend here: the prompt has been submitted, and this
      // failure is reported as a retryable `tier_limit` — the memo below makes the retry land
      // on the fallback tier automatically.
      // Guards, on top of `armedFor` and prompt-subtraction — all three exist because the
      // input is whole-page text:
      //   1. no assistant text yet (DOM), so a model ANSWERING a question about Pro limits
      //      cannot abort its own request mid-stream;
      //   2. no backend delta for THIS turn either — the DOM lags the stream, and aborting
      //      after bytes reached the client is unrecoverable;
      //   3. the notice must be NEW. On a `conversation_id` continuation the page still holds
      //      the previous turn, so a banner from an hour ago would kill every following
      //      request in that conversation (Codex found this).
      const noAnswerYet = !bestText
        && lastBackendLen === 0
        && (!state.lastAssistantText || state.lastAssistantText === beforeState.lastAssistantText);
      if (noAnswerYet) {
        // ChatGPT's anti-abuse notice in place of the answer: an upstream throttle, not a
        // wedged page. Reported as rate_limit (429 + Retry-After) before the stall detector
        // can call the session degraded — see src/unusual-activity.js.
        const unusual = detectUnusualActivity(state.bodyTail || '', {
          prompt: options.prompt,
          seen: beforeState.bodyTail,
        });
        if (unusual) {
          console.log(`[rate-limit] ChatGPT unusual-activity notice: ${unusual.text}`);
          await saveDebugSnapshot(p, 'unusual_activity').catch(() => {});
          throw unusualActivityError(unusual.text);
        }
        const limit = detectTierLimit(state.bodyTail || '', options.thinkingMode, {
          prompt: options.prompt,
          seen: beforeState.bodyTail,
        });
        if (limit) {
          tierAvailability.noteUnavailable(limit.tier, 'quota-banner', { stickyAfter: 1, slotId: slotOf(p).id });
          await saveDebugSnapshot(p, 'tier_limit').catch(() => {});
          const err = new Error(`ChatGPT reported the ${limit.tier} tier limit for this account`);
          err.code = 'tier_limit';
          err.modelMessage = limit.text;      // ChatGPT's own wording, verbatim
          throw err;
        }
        // Same situation for Standard / High / Extra High, under the same guards.
        const usage = detectUsageLimit(state.bodyTail || '', options.thinkingMode, {
          prompt: options.prompt,
          seen: beforeState.bodyTail,
          cut: (state.bodyTail || '').length >= 1000,
        });
        if (usage) {
          await saveDebugSnapshot(p, 'reasoning_limit').catch(() => {});
          // A 429 that arrived while the page was being read outranks the banner.
          await settlePostFailure(capture);
          throwBackendPostFailure(capture);
          throw reasoningLimitError(usage.mode, reasoningLimits.note(usage.mode, usage.text));
        }
      }

      const hasNewMessage = state.assistantCount > (beforeState.assistantCount || 0);
      const textChanged = state.lastAssistantText && state.lastAssistantText !== beforeState.lastAssistantText;
      let candidate = (hasNewMessage || textChanged) ? state.lastAssistantText : '';
      // In thinking modes the bubble briefly contains just "Thinking" / "Reasoning"
      // before the real answer streams in. Refuse to accept it as the final text.
      if (candidate && isThinking && isReasoningPlaceholder(candidate)) {
        candidate = '';
      }

      if (candidate && candidate !== bestText) {
        bestText = candidate;
        stableSince = Date.now();
        // Stream DOM text only when there is NO backend capture: DOM innerText and
        // backend deltas are different renderings of the answer — interleaving them
        // in one append-only SSE stream corrupts it (Codex P1). With a capture, DOM
        // text reaches the client via finish() if the backend never streamed.
        if (!capture) emitDelta(bestText);
      }

      const stopBtn = await probeStop();
      // A mid-answer stream close is being checked against the conversation: the page shows
      // the same cut text, so it cannot stand in for the answer.
      if (bestText && !stopBtn && stableSince && Date.now() - stableSince >= stableMs
          && !(bgPoll && bgPoll.midAnswer)) {
        return { text: bestText, conversationId: conversationIdFromUrl(p.url()) };
      }
    }

    if (bgPoll && Date.now() >= bgPoll.nextAt) {
      bgPoll.nextAt = Date.now() + BG_POLL_INTERVAL_MS;
      bgPoll.polls++;
      const r = await pollConversation(p, bgPoll.id, turnNotBeforeSec(capture, start), bgPoll.until - Date.now());
      if (r.kind === 'ok') {
        bgPoll.errors = 0;
        liveness.touch(slotOf(p).jobId);
        const snap = r.snap;
        const view = `turn=${snap.turnFound ? 'yes' : 'no'} chars=${snap.lastAssistantText.length} complete=${snap.isComplete} stream_status=${r.streamStatus || 'n/a'}${r.shape ? ` branch=${r.shape}` : ''}`;
        if (view !== bgPoll.lastView) {
          bgPoll.lastView = view;
          console.log(`[bg-poll] #${bgPoll.polls} ${r.path}: ${view}`);
        }
        // No comparison with the previous text: the turn is identified structurally, and a
        // repeated short answer ("Yes") is still this turn's answer.
        if (snap.isComplete && snap.lastAssistantText) {
          console.log(`[bg-poll] answer taken from conversation poll (${snap.lastAssistantText.length} chars, ${Math.round((Date.now() - start) / 1000)}s after submit)`);
          emitDelta(snap.lastAssistantText);
          return { text: snap.lastAssistantText, conversationId: snap.conversationId || bgPoll.id };
        }
        // Only polls that already look dropped (this turn, stream COMPLETE, no finished answer)
        // count; any other poll restarts the count, so a single COMPLETE never fails on its own.
        // Dropped either before the answer (no text) or in the middle of it (text, unfinished).
        // A frozen partial counts only when this turn's own stream also closed mid-answer:
        // without that second signal a partial answer keeps waiting for the budget.
        const looksEmpty = snap.turnFound && !snap.lastAssistantText && streamStatusComplete(r.streamStatus);
        const looksCut = !!bgPoll.midAnswer && snap.turnFound && !!snap.lastAssistantText && !snap.isComplete
          && streamStatusComplete(r.streamStatus);
        if (!(looksEmpty || looksCut) || !r.fingerprint) { bgPoll.fingerprint = null; bgPoll.samePolls = 0; }
        else if (r.fingerprint === bgPoll.fingerprint) bgPoll.samePolls++;
        else { bgPoll.fingerprint = r.fingerprint; bgPoll.samePolls = 1; }
        if (looksCut && bgPoll.samePolls >= BG_POLL_EMPTY_POLLS) {
          const sec = Math.round((Date.now() - start) / 1000);
          console.log(`[bg-poll] #${bgPoll.polls} cut turn: stream_status COMPLETE, the answer stopped at ${snap.lastAssistantText.length} chars unfinished and the branch unchanged for ${bgPoll.samePolls} polls — giving up ${sec}s after submit`);
          await saveDebugSnapshot(p, 'text_cut_turn').catch(() => {});
          // Same failure class and resend as an empty turn: ChatGPT dropped the turn.
          const err = new Error(`ChatGPT ended the turn mid-answer: the response stream is complete, the answer stopped unfinished at ${snap.lastAssistantText.length} chars and did not change for ${bgPoll.samePolls} polls (${sec}s after submit)`);
          err.code = 'empty_turn';
          throw err;
        }
        if (looksEmpty && bgPoll.samePolls >= BG_POLL_EMPTY_POLLS) {
          const sec = Math.round((Date.now() - start) / 1000);
          console.log(`[bg-poll] #${bgPoll.polls} empty turn: stream_status COMPLETE, no answer text and the branch unchanged for ${bgPoll.samePolls} polls — giving up ${sec}s after submit`);
          await saveDebugSnapshot(p, 'text_empty_turn').catch(() => {});
          const err = new Error(`ChatGPT ended the turn without an answer: the response stream is complete, the conversation holds only reasoning and did not change for ${bgPoll.samePolls} polls (${sec}s after submit)`);
          err.code = 'empty_turn';
          throw err;
        }
      } else {
        if (r.kind === 'error') bgPoll.errors++;
        console.log(`[bg-poll] #${bgPoll.polls} ${r.kind}: ${r.detail}`);
        if (r.kind === 'unsupported' || bgPoll.errors >= BG_POLL_MAX_ERRORS) {
          console.log('[bg-poll] conversation poll unavailable — falling back to the reload rescue');
          bgPoll = null;
          bgPollUnsupported = true;
          continue;
        }
      }
    }

    // Stream-rescue: сервер уже мог ответить, а стрим в headless не дорисовал текст
    // (2026-07-11, markdown-new-styling: пустой <p> в result-thinking, вечная точка).
    // Один reload — готовый ответ рендерится статически. Гейты против ложных срабатываний:
    //   - таймер от lastProgressAt (живой thinking тикает UI → это прогресс → rescue ждёт);
    //   - stop-button виден = живая генерация, НЕ релоадим (agy: reload оборвал бы её;
    //     в сломанном рендере stop-button отсутствует — проверено по stalled-снапшоту);
    //   - URL ещё не /c/<id> → reload дал бы пустой новый чат; попытку НЕ сжигаем.
    //   - stop-button виден в любом опросе за RESCUE_STOP_RECENT_MS или SSE-поток хода ещё
    //     открыт — сервер генерирует (2026-10-29: reload посреди extra_high → 504).
    //     Поток закрылся без ответа — rescue снова разрешён.
    //   - поток закрыт, conversation_id известен → вместо reload опрос conversation изнутри
    //     страницы (bgPoll, 2.16.4); reload — только если опрос отказан/не работает.
    //   - поток хода закрылся без текста ответа (2.16.8) — опрос стартует через
    //     CHAT_BG_POLL_EARLY_SEC после закрытия, не дожидаясь окна тишины; reload — нет.
    const silent = Date.now() - lastProgressAt >= CHAT_STREAM_RESCUE_MS
      && Date.now() - start >= CHAT_STREAM_RESCUE_MS;
    const early = !silent && !bgPollUnsupported && !!capture && !!capture.streamEndedAt
      && !streamOpen(capture) && Date.now() - capture.streamEndedAt >= BG_POLL_EARLY_GRACE_MS
      && !capture.snapshot().lastAssistantText;
    if (!bestText && !rescueAttempted && !bgPoll && (silent || early)) {
      const generating = await probeStop();
      const stopRecent = lastStopSeenAt > 0 && Date.now() - lastStopSeenAt < RESCUE_STOP_RECENT_MS;
      const streaming = streamOpen(capture);
      if (generating || stopRecent || streaming) {
        // Живая генерация без прогресса текста — оставляем это stall-guard'у.
        if (!rescueDeferLogged) {
          rescueDeferLogged = true;
          const why = streaming ? 'response stream still open'
            : `Stop button seen ${Math.round((Date.now() - lastStopSeenAt) / 1000)}s ago`;
          console.log(`[rescue] no rendered text for ${Math.round((Date.now() - lastProgressAt) / 1000)}s, but ${why} — reload deferred`);
        }
      } else if (!bgPollUnsupported && isValidConversationId(
        conversationIdFromUrl(p.url()) || (capture && capture.snapshot().conversationId))) {
        const id = conversationIdFromUrl(p.url()) || capture.snapshot().conversationId;
        const budgetMs = backgroundPollBudgetMs(options.thinkingMode, options.inputMs);
        // An early poll replaces the stall guard and the deadline sooner than the silent one,
        // so it never gets less time than the response window it replaces.
        const until = Math.min(early ? Math.max(start + budgetMs, deadline) : start + budgetMs, hardDeadline);
        bgPoll = { id, until, nextAt: Date.now(), errors: 0, polls: 0, lastView: null,
          fingerprint: null, samePolls: 0 };
        const why = early
          ? `the response stream closed ${Math.round((Date.now() - capture.streamEndedAt) / 1000)}s ago without answer text`
          : `no rendered text for ${Math.round((Date.now() - lastProgressAt) / 1000)}s and the response stream is closed`;
        console.log(`[bg-poll] ${why} — polling the conversation every ${Math.round(BG_POLL_INTERVAL_MS / 1000)}s for up to ${Math.round((until - start) / 1000)}s after submit instead of reloading`);
        logStallBackend(slotOf(p), capture);
        continue;
      } else if (early) {
        // No poll possible yet (no conversation id): the reload rescue keeps its own window.
      } else if (!/\/c\//.test(p.url())) {
        if (!rescueSkipLogged) {
          rescueSkipLogged = true;
          console.log(`[rescue] page still at ${p.url()} (not /c/) — reload rescue deferred`);
        }
      } else {
        rescueAttempted = true;
        console.log(`[rescue] no rendered text for ${Math.round((Date.now() - lastProgressAt) / 1000)}s after submit — reloading page to fetch server-side result`);
        logStallBackend(slotOf(p), capture);
        await saveDebugSnapshot(p, 'text_rescue').catch(() => {});
        const reloaded = await p.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
          .then(() => true)
          .catch(e => { console.log('[rescue] reload failed:', e.message); return false; });
        if (reloaded) {
          // Успешный reload: страница строится заново — свежее окно на рендер готового
          // ответа. При ошибке reload таймеры НЕ трогаем (Codex: иначе неудачный rescue
          // оттягивает stall-abort ещё на целое окно и держит очередь).
          lastProgressAt = Date.now();
          lastSnapshot = null;
        }
        continue;
      }
    }

    // While the poll runs, the poll budget replaces the stall guard and the deadline: the page
    // is expected to stay still while ChatGPT finishes the turn server-side.
    if (bgPoll) {
      if (Date.now() >= bgPoll.until) {
        await saveDebugSnapshot(p, 'text_stalled').catch(() => {});
        const err = new Error(`ChatGPT did not finish the answer within ${Math.round((bgPoll.until - start) / 1000)}s after submit (background poll, ${bgPoll.polls} polls)`);
        err.code = 'timeout';
        throw err;
      }
      await p.waitForTimeout(1000);
      continue;
    }

    // EARLY stall-abort (Codex plan-review 1.2.31): don't wait the full base budget on a
    // frozen page. No observable change for a whole stall window AND no candidate answer
    // yet → the session is degraded; fail fast, release the queue, mark for page reset.
    if (!bestText && Date.now() - lastProgressAt >= stallWindowMs && Date.now() - start >= stallWindowMs) {
      markSessionDegraded(`text turn stalled: no page progress for ${Math.round((Date.now() - lastProgressAt) / 1000)}s`, slotOf(p));
      logStallBackend(slotOf(p), capture);
      await saveDebugSnapshot(p, 'text_stalled').catch(() => {});
      await settlePostFailure(capture);
      throwBackendPostFailure(capture);
      const err = new Error(`ChatGPT page showed no progress for ${Math.round(stallWindowMs / 1000)}s after submit`);
      err.code = 'timeout';
      if (!bestText && capture && capture.boundStream === null && !capture.text
          && !capture.postFailure && !capture.postAccepted
          && (!capture.postStatus || capture.postStatus.status < 200 || capture.postStatus.status >= 300)) {
        err.stallNoAnswer = true;
      }
      throw err;
    }

    if (Date.now() >= deadline) {
      // Re-check live progress at the boundary — don't trust a possibly-stale poll
      // (captureTextState may have returned null). If ChatGPT is still streaming/
      // thinking, grant one extra window instead of cutting an in-progress answer.
      if (!extended && Date.now() < hardDeadline) {
        // An open response stream is generation too: the Stop probe alone can miss it.
        const stillGenerating = (await probeStop()) || streamOpen(capture);
        const progressedRecently = Date.now() - lastProgressAt < stallWindowMs;
        if (stillGenerating && progressedRecently) {
          extended = true;
          deadline = Math.min(Date.now() + CHAT_COMPLETION_RETRY_TIMEOUT_MS, hardDeadline);
          console.log(`[chat] base ${Math.round(CHAT_COMPLETION_TIMEOUT_MS / 1000)}s elapsed, still generating — extending +${Math.round(CHAT_COMPLETION_RETRY_TIMEOUT_MS / 1000)}s`);
          continue;
        }
        if (stillGenerating) {
          // Stop-button visible (or the stream still open) but the page hasn't changed in a
          // long time — a stuck UI, not a live generation. Don't extend: fail fast.
          console.log(`[chat] still generating by UI/stream but no page progress for ${Math.round((Date.now() - lastProgressAt) / 1000)}s — treating as stuck, not extending`);
        }
      }
      break;
    }

    await p.waitForTimeout(1000);
  }

  // A visible prefix is not a completed answer. Reaching the deadline must never
  // turn an unfinished generation into HTTP 200 with finish_reason="stop".
  await saveDebugSnapshot(p, 'text_timeout').catch(() => {});
  const err = new Error('ChatGPT did not return a text response in time');
  err.code = 'timeout';
  throw err;
}

// Page-context image picker + canvas export for the extraction fallback. Top-level and
// self-contained (it runs in the browser) so scripts/test-refusal-detect.js can drive it
// with a DOM stub. Never returns an image that was already on the page before submit,
// except from inside this turn's own image container (`targetId`).
function canvasExtractInPage({ targetId, prevSrcs, echoSrcs = [], echoFingerprints = [], echoMaxDiff = 2 }) {
  const scope = targetId ? document.getElementById(targetId) : document;
  // Echo guard (keep in sync with imageOutcomePredicate): never pick the caller's own upload,
  // wherever the UI renders it — known src, or a thumbnail that matches an uploaded file.
  const fingerprint = (img) => {
    try {
      const c = document.createElement('canvas');
      c.width = 32; c.height = 32;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, 32, 32);
      const d = ctx.getImageData(0, 0, 32, 32).data;
      const out = [];
      for (let i = 0; i < d.length; i += 4) out.push(d[i], d[i + 1], d[i + 2]);
      return out;
    } catch { return null; }
  };
  const isEcho = (img) => {
    if (echoSrcs.includes(img.src)) return true;
    if (!echoFingerprints.length) return false;
    const fp = fingerprint(img);
    if (!fp) return false;
    return echoFingerprints.some((ref) => ref && ref.length === fp.length
      && fp.every((v, i) => Math.abs(v - ref[i]) <= echoMaxDiff));
  };
  const imgs = scope ? scope.querySelectorAll('img') : document.querySelectorAll('img');
  // Walk from end → first valid is the newest
  const all = Array.from(imgs);
  // Never extract images from USER turns — those are the caller's own uploaded
  // attachments (an edit request must not "succeed" by returning the input image).
  const inUserTurn = (img) => !!(img.closest && img.closest('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-user-message-bubble]'));
  let bestImg = null;
  for (let j = all.length - 1; j >= 0; j--) {
    const img = all[j];
    if (img.naturalWidth <= 200 || img.naturalHeight <= 200 || !img.src) continue;
    if (img.src.startsWith('data:image/svg')) continue;
    if (inUserTurn(img)) continue;
    // Skip images we already saw before submit (avoid stale extraction)
    if (prevSrcs.includes(img.src)) continue;
    if (isEcho(img)) continue;
    bestImg = img;
    break;
  }
  // Nothing new yet. The only safe relaxation is INSIDE the new image container: whatever
  // sits there belongs to this turn even if its src was seen before. Page-wide, an
  // already-present image is an earlier turn's result — returning it would answer a
  // multi-turn request with the previous picture (Codex review, 2026-09-26). Report
  // "not yet" instead and let the caller poll again.
  if (!bestImg && targetId && scope) {
    const own = Array.from(scope.querySelectorAll('img'));
    for (let j = own.length - 1; j >= 0; j--) {
      const img = own[j];
      if (img.naturalWidth <= 200 || img.naturalHeight <= 200 || !img.src) continue;
      if (img.src.startsWith('data:image/svg')) continue;
      if (inUserTurn(img)) continue;
      if (isEcho(img)) continue;
      bestImg = img;
      break;
    }
  }
  if (!bestImg) return { error: 'No new large image found yet' };
  if (!bestImg.complete) return { error: 'Image still loading' };
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bestImg.naturalWidth;
    canvas.height = bestImg.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bestImg, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    return { b64: dataUrl.split(',')[1], contentType: 'image/png', src: bestImg.src };
  } catch (e) {
    return { error: e.message, src: bestImg.src };
  }
}

// Page-context predicate for waitForFunction. Returns one of:
// 'success' | 'policy' | 'refused' | 'limit' | 'unusual' | false (keep polling).
// Lifted out so adaptive retry can reuse the exact same logic.
function imageOutcomePredicate({ previousImageIds, previousLargeImages, previousTailText, echoSrcs = [], echoFingerprints = [], echoMaxDiff = 2 }) {
  const textRaw = document.body.innerText || '';
  // ChatGPT renders typographic apostrophes ("We’re so sorry", "can’t") — normalize to
  // straight quotes so ASCII patterns below actually match the live UI text.
  const normApos = (s) => (s || '').toLowerCase().replace(/[‘’]/g, "'");
  const text = normApos(textRaw);
  // Images inside USER turns are the just-uploaded edit/reference attachments rendered
  // full-size in the sent message — they must NOT count as a generation result
  // (otherwise an edit request that gets refused looks like instant "success").
  const notInUserTurn = (el) => !(el.closest && el.closest('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-user-message-bubble]'));
  const imageIds = Array.from(document.querySelectorAll('div[id^="image-"]'))
    .filter(notInUserTurn)
    .map(el => el.id)
    .filter(Boolean);
  const hasNewImageId = imageIds.some(id => !previousImageIds.includes(id));
  // Echo guard (keep in sync with canvasExtractInPage). The user-turn filter above depends on
  // ChatGPT's markup; when it misses, the just-sent upload shows up as a "new large image" the
  // instant the prompt is sent and used to fake an immediate success (2026-11-17). An image is
  // the upload if its src was seen right after submit or its thumbnail matches an uploaded file.
  // Verdicts are cached per src: waitForFunction polls every animation frame.
  const fingerprint = (img) => {
    try {
      const c = document.createElement('canvas');
      c.width = 32; c.height = 32;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, 32, 32);
      const d = ctx.getImageData(0, 0, 32, 32).data;
      const out = [];
      for (let i = 0; i < d.length; i += 4) out.push(d[i], d[i + 1], d[i + 2]);
      return out;
    } catch { return null; }
  };
  const echoCache = (globalThis.__gwEchoCache = globalThis.__gwEchoCache || new Map());
  const isEcho = (img) => {
    if (echoSrcs.includes(img.src)) return true;
    if (!echoFingerprints.length) return false;
    // Whole-fingerprint hash: a prefix would collide for uploads sharing a corner (agy review).
    const refsKey = echoFingerprints.map((f) => (f || []).reduce((h, v) => ((h * 31) + v) | 0, 7)).join(';');
    const key = `${refsKey}|${img.naturalWidth}x${img.naturalHeight}|${img.src}`;
    if (echoCache.has(key)) return echoCache.get(key);
    const fp = fingerprint(img);
    const verdict = !!fp && echoFingerprints.some((ref) => ref && ref.length === fp.length
      && fp.every((v, i) => Math.abs(v - ref[i]) <= echoMaxDiff));
    // Only a fully decoded image gives a final verdict; a half-loaded one is re-checked.
    if (img.complete !== false) {
      if (echoCache.size > 200) echoCache.clear();
      echoCache.set(key, verdict);
    }
    return verdict;
  };
  const hasNewLargeImage = Array.from(document.querySelectorAll('img'))
    .filter(img => img.naturalWidth > 200 && img.naturalHeight > 200 && img.src)
    .filter(notInUserTurn)
    .some(img => !previousLargeImages.includes(img.src) && !isEcho(img));
  const newTail = textRaw.slice(-500);
  const tailChanged = newTail !== previousTailText;
  const prevTextLower = normApos(previousTailText);
  const tailNorm = normApos(newTail);
  // Scope refusal/policy text detection to the LAST ASSISTANT turn when the DOM exposes
  // turn roles — the user's own prompt (which may legitimately contain words like
  // "copyright" or "watermark") must never trigger policy detection. Fall back to the
  // body tail when the turn structure is not readable (old behavior).
  const assistantTurns = document.querySelectorAll('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]');
  const lastAssistantRaw = assistantTurns.length
    ? ((assistantTurns[assistantTurns.length - 1].innerText || ''))
    : '';
  const scanNorm = lastAssistantRaw ? normApos(lastAssistantRaw.slice(-600)) : tailNorm;
  // "New" = present in the scanned text and NOT already present before submit — an old
  // refusal/success from a previous reuseChat turn must not decide the fresh request.
  const isNew = (phrase) => scanNorm.includes(phrase) && !prevTextLower.includes(phrase);
  const tailIsNew = (phrase) => tailNorm.includes(phrase) && !prevTextLower.includes(phrase);

  // --- Refusals FIRST (before any success signal) -------------------------------------
  // System refusal banners (2026-07 UI), verbatim examples from live screenshots:
  //   "We're so sorry, but the image we created may violate our guardrails around
  //    potential fraudulent or scam activity. …"
  //   "We're so sorry, but the prompt may violate our content policies. …"
  //   "We're so sorry, but the image we created may violate our guardrails around
  //    nudity, sexuality, or erotic content. …"
  // Order matters twice: (a) in the edit flow the just-sent user attachment can look like
  // a new large image, (b) ChatGPT can render an image and THEN block it with a banner.
  if (tailChanged) {
    const soSorry = isNew("we're so sorry") || isNew('we are so sorry') || isNew('нам очень жаль');
    if (soSorry) {
      return (scanNorm.includes('violate') || scanNorm.includes('guardrail')
        || scanNorm.includes('polic') || scanNorm.includes('нарушает')) ? 'policy' : 'refused';
    }
    if (isNew('violate our guardrails') || isNew('violate our content polic')
      || isNew('if you think we got it wrong')) return 'policy';
  }

  // --- Success -------------------------------------------------------------------------
  // Scanned in the last ASSISTANT turn (scanNorm), not the body tail: a prompt that says
  // "image created" sits in the user turn and must not confirm anything. Without readable
  // turns scanNorm is the tail, i.e. the old behaviour.
  if (tailChanged && (isNew('image created') || isNew('images created'))) return 'success';
  if (tailChanged && (isNew('изображение создано') || isNew('изображения созданы'))) return 'success';
  if (hasNewImageId || hasNewLargeImage) return 'success';

  // Rate-limit banner is rendered as a system notice (not necessarily an assistant
  // turn) — keep the whole-body check.
  if (text.includes('reached your image creation limit') || text.includes('достигли лимита')) return 'limit';

  // ChatGPT's anti-abuse notice ("Our systems have detected unusual activity coming from your
  // system…"): a rate limit, not "no progress". Keep the pattern in sync with
  // src/unusual-activity.js — this function runs in the page and cannot import it. The notice
  // must be new since submit and must not be the caller's own prompt (the last user turn).
  const unusualRe = /unusual activity (coming )?from your (system|device|network|computer)|обнаружил[аи]? необычн\S* активност/i;
  const userTurns = document.querySelectorAll('[data-message-author-role="user"], [data-content-search-unit-key$=":user"]');
  const flatLines = (t) => t.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const lastUserLines = userTurns.length ? flatLines(normApos(userTurns[userTurns.length - 1].innerText || '')) : [];
  // Line by line, like detectUnusualActivity: a prompt line must neither trigger the notice
  // nor, by quoting it, hide a real one on its own line.
  const unusualLine = flatLines(tailNorm)
    .find((l) => unusualRe.test(l) && !prevTextLower.includes(l) && !lastUserLines.includes(l));
  if (unusualLine) return 'unusual';

  const policyPatterns = [
    'copyright', 'real person', 'deepfake', 'against our policy', 'against our policies',
    'нарушает', 'авторск', 'реальн', 'дипфейк', 'политик', 'правила', 'guardrail',
  ];
  if (tailChanged && policyPatterns.some(pattern => isNew(pattern))) return 'policy';

  const refusalPatterns = [
    "i'm not able to", 'i am not able to', "i can't", 'i cannot',
    'unable to generate', 'unable to create', 'unable to edit', 'unable to help',
    "can't help", 'cannot help', "i won't", 'i will not',
    'не могу', 'не могу помочь', 'не могу создать', 'не могу отредактировать',
    'не могу выполнить', 'не получится', 'не в состоянии',
  ];
  if (tailChanged && refusalPatterns.some(pattern => isNew(pattern))) return 'refused';

  return false;
}

// Discriminate "ChatGPT silently stuck" vs "still actively thinking/generating"
// vs "already produced a refusal that the main predicate's tail-diff missed".
// Used after the first waitForFunction timeout to decide adaptive retry.
async function readProgressIndicators(p, previousTailText = '') {
  return await p.evaluate((prevTailRaw) => {
    const normApos = (s) => (s || '').toLowerCase().replace(/[‘’]/g, "'");
    const bodyText = document.body.innerText || '';
    const tail = bodyText.slice(-600);
    // Normalize typographic apostrophes ("We’re", "can’t") so ASCII patterns match.
    const tailLower = normApos(tail);
    const prevLower = normApos(prevTailRaw);

    // Prefer the last assistant turn as the verbatim model message — the body tail
    // also contains footer/composer chrome that only confuses the API client.
    const readLastAssistantText = () => {
      const turns = document.querySelectorAll('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]');
      const last = turns[turns.length - 1];
      const t = last ? (last.innerText || '').trim() : '';
      return t ? t.slice(0, 600) : '';
    };
    // Scope pattern scan to the last assistant turn when readable (the user's own prompt
    // must not look like a refusal); require the match to be NEW vs the pre-submit tail
    // so a stale refusal from a previous reuseChat turn doesn't fail a fresh request.
    const scanLower = normApos(readLastAssistantText()) || tailLower;
    const isNewMatch = (re) => {
      const m = scanLower.match(re);
      return !!(m && !prevLower.includes(m[0]));
    };

    const soSorry = /we'?re so sorry|we are so sorry|нам очень жаль/i;
    const policy = /violate our guardrails|violate our content polic|if you think we got it wrong|copyright|real person|deepfake|against our polic|нарушает|авторск|реальн|дипфейк|политик|правила|guardrail/i;
    const refusal = /i'm not able to|i am not able to|i can't|i cannot|unable to (generate|create|edit|help)|can't help|cannot help|i won't|i will not|не могу|не получится|не в состоянии/i;
    if (isNewMatch(soSorry)) {
      const kind = /violate|guardrail|polic|нарушает/i.test(scanLower) ? 'policy' : 'refused';
      return { refusalLikely: true, kind, modelMessage: readLastAssistantText() || tail.trim() };
    }
    if (isNewMatch(policy)) return { refusalLikely: true, kind: 'policy', modelMessage: readLastAssistantText() || tail.trim() };
    if (isNewMatch(refusal)) return { refusalLikely: true, kind: 'refused', modelMessage: readLastAssistantText() || tail.trim() };

    const stopBtn = !!document.querySelector(
      'button[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="Остановить"]'
    );
    const activeText = /creating image|creating an image|creating images|generating image|thinking|reasoning|working on|drawing|sketching|создаю изобра|создание изобра|генериру|думаю|размышля|рисую/i.test(tailLower);
    return {
      refusalLikely: false,
      activeGeneration: stopBtn || activeText,
      stopBtn,
      activeText,
      tailSnippet: tail.slice(-200),
    };
  }, previousTailText || '').catch(() => ({ refusalLikely: false, activeGeneration: false }));
}

// Read visible UI error banners/toasts (composer upload failures, "Something went
// wrong" system errors). These render OUTSIDE assistant turns, so the refusal
// detection above never sees them — but their text is exactly what the API client
// needs to understand a failed request. Returns '' when nothing error-like is shown.
async function readUiErrorBanner(p) {
  return await p.evaluate(() => {
    const isVisible = (el) => {
      if (!el || (el.closest && el.closest('[aria-hidden="true"]'))) return false;
      try { return el.getClientRects().length > 0; } catch { return true; }
    };
    const seen = [];
    for (const el of document.querySelectorAll('[role="alert"], [data-testid*="toast"], [class*="toast"]')) {
      if (!isVisible(el)) continue;
      const t = (el.innerText || '').trim().replace(/\s+/g, ' ');
      if (t && t.length >= 5 && !seen.includes(t)) seen.push(t);
    }
    if (seen.length) return seen.join(' | ').slice(0, 500);
    // Fallback: scan visible text for known composer/upload error phrases.
    const body = (document.body.innerText || '').replace(/[‘’]/g, "'");
    const m = body.match(/[^\n]*(failed to upload|unable to upload|error uploading|upload failed|couldn't upload|can't upload|something went wrong|не удалось загрузить|ошибка загрузки|что-то пошло не так)[^\n]*/i);
    return m ? m[0].trim().slice(0, 300) : '';
  }).catch(() => '');
}

// Verbatim text of the last assistant message — the refusal banner the user sees in
// the UI. Falls back to the body tail when the turn structure is not readable.
async function readLastAssistantMessage(p) {
  return await p.evaluate(() => {
    const turns = document.querySelectorAll('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]');
    const last = turns[turns.length - 1];
    const t = last ? (last.innerText || '').trim() : '';
    return t ? t.slice(0, 600) : (document.body.innerText || '').slice(-400);
  }).catch(() => '');
}

// Wait for image result and extract it.
// context: { prompt, thinkingMode, refs } — used for refusal logging only.
async function waitAndExtractImage(p, beforeState = { imageIds: [], largeImages: [], tailText: '' }, context = {}) {
  console.log('Waiting for image generation...');

  const waitInterval = setInterval(async () => {
    try {
      const bodyText = await p.evaluate(() => {
        const t = document.body.innerText;
        return t.length > 300 ? t.slice(-300) : t;
      });
      console.log('[waiting] Page tail:', bodyText.replace(/\n/g, ' ').substring(0, 200));
    } catch {}
  }, 15000);

  // Uploaded files (edit primary + references): never a valid result. `srcs` are images that
  // appeared right after submit (the sent message), `fingerprints` page-side thumbnails of the
  // uploads, `shas` the exact bytes — checked again in Node on whatever gets extracted.
  const echo = {
    srcs: (context.echo && context.echo.srcs) || [],
    fingerprints: (context.echo && context.echo.fingerprints) || [],
    shas: (context.echo && context.echo.shas) || [],
  };
  const predicateArgs = {
    previousImageIds: beforeState.imageIds || [],
    previousLargeImages: beforeState.largeImages || [],
    previousTailText: beforeState.tailText || '',
    echoSrcs: echo.srcs,
    echoFingerprints: echo.fingerprints,
    echoMaxDiff: IMAGE_ECHO_MAX_DIFF,
  };

  const logRefusal = (kind, modelMessage) => {
    const promptSnippet = String(context.prompt || '').slice(0, 250);
    const modelSnippet = String(modelMessage || '').slice(-200);
    const mode = context.thinkingMode || 'unknown';
    const refs = Number.isFinite(context.refs) ? context.refs : 0;
    console.log(`[${kind}] prompt="${promptSnippet}" model_message="${modelSnippet}" thinking_mode=${mode} refs=${refs}`);
  };

  const buildError = (kind, message, modelMessage) => {
    const e = new Error(message);
    e.code = kind;                // 'refused' | 'policy_violation' | 'rate_limit' | 'timeout'
    if (modelMessage) e.modelMessage = String(modelMessage).trim();
    return e;
  };

  const waitStart = Date.now();
  let outcomeHandle = null;
  try {
    outcomeHandle = await p.waitForFunction(imageOutcomePredicate, predicateArgs, { timeout: GENERATION_TIMEOUT_MS });
  } catch (err) {
    if (!err || err.name !== 'TimeoutError') {
      clearInterval(waitInterval);
      await saveDebugSnapshot(p, 'wait_error').catch(() => {});
      throw err;
    }

    // Adaptive timeout handling.
    const firstSec = Math.round(GENERATION_TIMEOUT_MS / 1000);
    let progress = await readProgressIndicators(p, beforeState.tailText || '');
    console.log(`[adaptive-timeout] first wait (${firstSec}s) timed out — progress=${JSON.stringify({
      refusalLikely: progress.refusalLikely,
      kind: progress.kind,
      activeGeneration: progress.activeGeneration,
      stopBtn: progress.stopBtn,
      activeText: progress.activeText,
    })}`);

    if (progress.refusalLikely) {
      clearInterval(waitInterval);
      await saveDebugSnapshot(p, progress.kind).catch(() => {});
      logRefusal(progress.kind, progress.modelMessage);
      const message = progress.kind === 'policy'
        ? 'ChatGPT refused: content policy violation (copyright/guardrails)'
        : 'ChatGPT refused to generate this image';
      throw buildError(
        progress.kind === 'policy' ? 'policy_violation' : 'refused',
        message,
        progress.modelMessage
      );
    }

    if (progress.activeGeneration) {
      // Keep extending in RETRY-sized chunks as long as generation stays active,
      // up to GENERATION_MAX_TIMEOUT_MS total. ChatGPT Pro image renders can take
      // several minutes; a single extension is not enough.
      const maxSec = Math.round(GENERATION_MAX_TIMEOUT_MS / 1000);
      let stillActive = true;
      while (stillActive && outcomeHandle === null) {
        const remaining = GENERATION_MAX_TIMEOUT_MS - (Date.now() - waitStart);
        if (remaining <= 0) {
          clearInterval(waitInterval);
          await saveDebugSnapshot(p, 'timeout').catch(() => {});
          throw buildError('timeout', `ChatGPT did not return an image within ${maxSec}s (adaptive max reached, still generating)`, await readUiErrorBanner(p));
        }
        const chunk = Math.min(GENERATION_RETRY_TIMEOUT_MS, remaining);
        liveness.touch(slotOf(p).jobId); // chunk boundary — active long generation is not a wedged process
        const elapsedSec = Math.round((Date.now() - waitStart) / 1000);
        console.log(`[adaptive-timeout] generation still active (stopBtn=${progress.stopBtn} text=${progress.activeText}) — extending +${Math.round(chunk / 1000)}s (elapsed ${elapsedSec}s / max ${maxSec}s)`);
        try {
          outcomeHandle = await p.waitForFunction(imageOutcomePredicate, predicateArgs, { timeout: chunk });
        } catch (err2) {
          if (err2 && err2.name === 'TimeoutError') {
            // Re-check progress: only keep waiting while generation is still active.
            progress = await readProgressIndicators(p, beforeState.tailText || '');
            if (progress.refusalLikely) {
              clearInterval(waitInterval);
              await saveDebugSnapshot(p, progress.kind).catch(() => {});
              logRefusal(progress.kind, progress.modelMessage);
              const message = progress.kind === 'policy'
                ? 'ChatGPT refused: content policy violation (copyright/guardrails)'
                : 'ChatGPT refused to generate this image';
              throw buildError(progress.kind === 'policy' ? 'policy_violation' : 'refused', message, progress.modelMessage);
            }
            stillActive = progress.activeGeneration;
            if (!stillActive) {
              clearInterval(waitInterval);
              await saveDebugSnapshot(p, 'timeout').catch(() => {});
              const elapsed = Math.round((Date.now() - waitStart) / 1000);
              throw buildError('timeout', `ChatGPT stopped generating without returning an image after ${elapsed}s`, await readUiErrorBanner(p));
            }
            continue;
          }
          clearInterval(waitInterval);
          await saveDebugSnapshot(p, 'wait_error').catch(() => {});
          throw err2;
        }
      }
    } else {
      clearInterval(waitInterval);
      await saveDebugSnapshot(p, 'timeout').catch(() => {});
      // A UI error banner (broken upload composer, "Something went wrong" toast) is the
      // usual reason for "no progress at all" — surface its text to the API client.
      throw buildError('timeout', `ChatGPT did not return an image within ${firstSec}s (no progress signal)`, await readUiErrorBanner(p));
    }
  }

  clearInterval(waitInterval);
  const result_type = await outcomeHandle.jsonValue();
  if (result_type === 'unusual') {
    const notice = await p.evaluate(() => (document.body.innerText || '').slice(-600)).catch(() => '');
    const found = detectUnusualActivity(notice);
    console.log(`[rate-limit] ChatGPT unusual-activity notice: ${found ? found.text : '(text not captured)'}`);
    await saveDebugSnapshot(p, 'unusual_activity').catch(() => {});
    throw unusualActivityError(found ? found.text : '');
  }
  if (result_type !== 'success') {
    let limitText = '';
    let limitTail = '';
    if (result_type === 'limit') {
      const text = await p.evaluate(() => document.body.innerText || '').catch(() => '');
      const idx = text.toLowerCase().indexOf('limit');
      limitText = idx >= 0 ? text.slice(Math.max(0, idx - 100), idx + 200) : text.slice(-300);
      // The first "limit" may be a word of the prompt; a notice is at the end, where
      // imageOutcomePredicate looks for it (same 500 characters as beforeState.tailText).
      limitTail = text.slice(-500);
      console.log('[rate-limit] ChatGPT limit text:', limitText);
    }
    // Capture the verbatim refusal text (last assistant turn preferred, body tail
    // fallback) for logging + the structured error's model_message.
    let tail = '';
    if (result_type === 'policy' || result_type === 'refused') {
      tail = await readLastAssistantMessage(p);
      logRefusal(result_type, tail);
    }
    await saveDebugSnapshot(p, result_type).catch(() => {});
    // A Pro-quota notice matches the broad `достигли лимита` image-limit phrase, and
    // `rate_limit` arms a 30-minute cooldown across EVERY endpoint. One tier being out of
    // quota must not take the whole gateway down with it (Codex review).
    // Must be computed BEFORE `errorMsgs`: an object literal evaluates every property
    // eagerly, so reading `limitKind` there hit the temporal dead zone and threw
    // `Cannot access 'limitKind' before initialization` for EVERY non-success outcome —
    // policy and refused included. Those then surfaced as `server_error` with
    // `should_retry: true`, telling clients to retry prompts that can never succeed.
    let limitKind = 'rate_limit';
    if (result_type === 'limit') {
      const tierLimit = detectTierLimit(limitText || '', context.thinkingMode);
      const usage = tierLimit ? null : detectUsageLimit(limitTail, context.thinkingMode, {
        prompt: context.prompt, seen: beforeState.tailText, image: true, cut: limitTail.length >= 500,
      });
      if (usage) throw reasoningLimitError(usage.mode, reasoningLimits.note(usage.mode, usage.text));
      if (tierLimit) {
        limitKind = 'tier_limit';
        tierAvailability.noteUnavailable(tierLimit.tier, 'quota-banner', { stickyAfter: 1, slotId: slotOf(p).id });
        console.log(`[tiers] image turn hit the ${tierLimit.tier} tier limit — memoized, NOT a global rate limit`);
      }
    }
    const errorMsgs = {
      policy: 'ChatGPT refused: content policy violation (copyright/guardrails)',
      refused: 'ChatGPT refused to generate this image',
      limit: limitKind === 'tier_limit'
        ? `ChatGPT reported the pro tier limit for this account${limitText ? ': ' + limitText.trim() : ''}`
        : `ChatGPT rate limit reached${limitText ? ': ' + limitText.trim() : ', try again later'}`,
    };
    const codeMap = { policy: 'policy_violation', refused: 'refused', limit: limitKind };
    const modelMessageByKind = {
      policy: tail || '',
      refused: tail || '',
      limit: limitText || '',
    };
    throw buildError(
      codeMap[result_type] || 'server_error',
      errorMsgs[result_type] || 'ChatGPT did not generate an image',
      modelMessageByKind[result_type] || ''
    );
  }
  const detectedAt = Date.now();
  console.log(`Image generation detected. Waiting ${RENDER_WAIT_MS / 1000}s for image to render...`);
  await p.waitForTimeout(RENDER_WAIT_MS).catch(() => console.log('Page navigated during render wait — continuing anyway'));

  // Wait for stop-button to disappear (Image 2.0 may keep streaming partial images)
  // Soft wait — don't fail if page navigates / context destroys mid-loop
  try {
    for (let i = 0; i < 30; i++) {
      const stopBtn = await p.$('button[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="Остановить"]').catch(() => null);
      if (!stopBtn) break;
      await p.waitForTimeout(1000).catch(() => {});
    }
  } catch (e) {
    console.log('[stop-button-wait] soft-wait error (ignored):', e.message);
  }

  // Wait for the set of NEW image containers to stabilize. ChatGPT sometimes streams
  // an A/B comparison block where two images appear sequentially — we want both
  // fully present before picking which to extract.
  const previousImageIds = beforeState.imageIds || [];
  let newImageIds = [];
  {
    let stableTicks = 0;
    const STABLE_TICKS_REQUIRED = 3; // ~3 seconds of no growth
    for (let i = 0; i < 20; i++) {
      const currentNew = await p.evaluate((prevIds) => {
        return Array.from(document.querySelectorAll('div[id^="image-"]'))
          .filter(el => !(el.closest && el.closest('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-user-message-bubble]')))
          .map(el => el.id)
          .filter(id => id && !prevIds.includes(id));
      }, previousImageIds);
      if (currentNew.length === newImageIds.length && currentNew.length > 0) {
        stableTicks++;
        if (stableTicks >= STABLE_TICKS_REQUIRED) {
          newImageIds = currentNew;
          break;
        }
      } else {
        stableTicks = 0;
      }
      newImageIds = currentNew;
      await p.waitForTimeout(1000);
    }
  }

  const abVariants = newImageIds.length > 1 ? newImageIds.length : 0;
  let abSelectedIndex = abVariants ? abVariants : null; // 1-based index of picked variant
  if (abVariants) {
    console.log(`[a/b] ChatGPT returned ${abVariants} variants — picking variant ${abSelectedIndex} (last in DOM order).`);

    // Click "Image N is better" / "N изображение лучше" so ChatGPT replaces the
    // tiny A/B thumbnails with a full-resolution rendering of the chosen variant.
    // Without this we extract the small preview, which has natural size ~256-512px.
    const pickedIndex = abSelectedIndex;
    const pickResult = await p.evaluate((idx) => {
      const norm = (s) => (s || '').toLowerCase().trim().replace(/\s+/g, ' ');
      const wanted = [
        `${idx} изображение лучше`,
        `image ${idx} is better`,
        `изображение ${idx} лучше`,
      ].map(norm);
      const candidates = Array.from(document.querySelectorAll('button, label, [role="button"], [role="radio"]'));
      for (const el of candidates) {
        const text = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || '');
        if (!text) continue;
        if (wanted.some((w) => text.includes(w))) {
          el.click();
          return { ok: true, text: text.slice(0, 80) };
        }
      }
      return { ok: false, seen: candidates.slice(0, 30).map((c) => norm(c.innerText || c.textContent || '').slice(0, 60)).filter(Boolean) };
    }, pickedIndex);

    if (pickResult.ok) {
      console.log(`[a/b] Clicked variant chooser: "${pickResult.text}". Waiting for full-resolution render...`);
      // Give ChatGPT time to swap the thumbnail for the full-size image.
      // After the click, the chosen variant is re-rendered larger (or as a new image-* container).
      await p.waitForTimeout(3000).catch(() => {});

      // Re-snapshot new image-* IDs — ChatGPT may have inserted a new container for the
      // full-res render OR upgraded the natural size of an existing one. Prefer the
      // newest container if a new one appeared.
      const refreshed = await p.evaluate((prevIds) => {
        return Array.from(document.querySelectorAll('div[id^="image-"]'))
          .filter(el => !(el.closest && el.closest('[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-user-message-bubble]')))
          .map(el => el.id)
          .filter(id => id && !prevIds.includes(id));
      }, previousImageIds);
      if (refreshed.length > newImageIds.length) {
        console.log(`[a/b] After pick: ${refreshed.length} new image containers (was ${newImageIds.length}) — taking newest.`);
        newImageIds = refreshed;
      }

      // Wait again for stop-button (full-res render may stream)
      try {
        for (let i = 0; i < 15; i++) {
          const stopBtn = await p.$('button[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="Остановить"]').catch(() => null);
          if (!stopBtn) break;
          await p.waitForTimeout(1000).catch(() => {});
        }
      } catch {}
    } else {
      console.log(`[a/b] Variant chooser button not found — falling back to thumbnail extraction. Seen: ${JSON.stringify((pickResult.seen || []).slice(0, 10))}`);
    }
  }

  // Pick the newest container (last in DOM order) as the canonical result. Without a NEW
  // container there is no "last in DOM" fallback any more: an old container is an earlier
  // turn's result or the caller's own upload, and the container relaxation in
  // canvasExtractInPage would hand it out even though its src was seen before submit. The
  // page-wide search below honours prevSrcs and the echo guard instead.
  const newImageId = newImageIds.length > 0 ? newImageIds[newImageIds.length - 1] : null;

  if (newImageId) {
    console.log(`[extract] Targeting new image container: ${newImageId}`);
  } else {
    console.log('[extract] No new image container vs beforeState — searching the page for a new non-upload image');
  }

  // ChatGPT removed the per-image "Download this image" button (image toolbar
  // now exposes only Edit / Share / Like / Dislike). Try the legacy selector
  // briefly in case it returns; otherwise fall straight through to canvas extraction.
  let download = null;
  if (newImageId) {
    const container = await p.$(`[id="${newImageId}"]`).catch(() => null);
    if (container) await container.hover().catch(() => {});
    await p.waitForTimeout(500);
    try {
      const hasBtn = await p.evaluate((targetId) => {
        const scope = targetId ? document.getElementById(targetId) : null;
        return !!(scope || document).querySelector('button[aria-label="Download this image"]');
      }, newImageId);
      if (hasBtn) {
        const downloadResult = await Promise.all([
          p.waitForEvent('download', { timeout: 5000 }),
          p.evaluate((targetId) => {
            const scope = targetId ? document.getElementById(targetId) : null;
            const btn = (scope || document).querySelector('button[aria-label="Download this image"]');
            if (btn) { btn.click(); return true; }
            return false;
          }, newImageId),
        ]);
        download = downloadResult[0];
      }
    } catch {}
  }

  if (download) {
    console.log('Downloaded via button:', download.suggestedFilename());
    const filePath = await download.path();
    const buffer = fs.readFileSync(filePath);
    const base64 = buffer.toString('base64');
    if (isUploadEcho(base64, echo.shas)) {
      console.log('[extract] Downloaded file is byte-identical to an uploaded file — ignoring it');
    } else {
      const ext = download.suggestedFilename().split('.').pop();
      const contentType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      return { url: download.url(), b64_json: base64, contentType, ab_variants: abVariants, ab_selected_index: abSelectedIndex };
    }
  }

  // Canvas extraction, polled until the new image is in the page. Prefer an img inside the
  // new container (if known); otherwise the LAST large img that was not on the page before
  // submit and is not one of the uploads. Polling runs up to IMAGE_RESULT_WAIT_MS from the
  // moment generation was detected: thinking-mode edits finish well after the first signal.
  const prevSrcs = [...(beforeState.largeImages || []), ...echo.srcs];
  const extractDeadline = detectedAt + IMAGE_RESULT_WAIT_MS;
  let lastError = '';
  let echoRejected = 0;
  console.log('Extracting image via canvas...');
  for (let attempt = 1; ; attempt++) {
    const result = await p.evaluate(canvasExtractInPage, {
      targetId: newImageId,
      prevSrcs,
      echoSrcs: echo.srcs,
      echoFingerprints: echo.fingerprints,
      echoMaxDiff: IMAGE_ECHO_MAX_DIFF,
    });

    if (!result.error) {
      if (isUploadEcho(result.b64, echo.shas)) {
        // Byte-identical to an upload: the page guard missed it (e.g. the fingerprint could not
        // be read). Exclude this src and keep waiting for the real result.
        echoRejected++;
        console.log(`[extract] Candidate ${String(result.src || '').slice(0, 80)} is byte-identical to an uploaded file — skipping`);
        if (result.src) prevSrcs.push(result.src);
      } else {
        console.log('Canvas extraction successful.');
        return { url: result.src, b64_json: result.b64, contentType: result.contentType, ab_variants: abVariants, ab_selected_index: abSelectedIndex };
      }
    } else {
      lastError = result.error;
    }

    const remaining = extractDeadline - Date.now();
    if (remaining <= 0) break;
    liveness.touch(slotOf(p).jobId); // still polling a detected generation — not a wedged job
    if (attempt === 1 || attempt % 10 === 0) {
      console.log(`Canvas attempt ${attempt}: ${lastError || 'upload echo'}. Polling every ${IMAGE_RESULT_POLL_MS / 1000}s, ${Math.ceil(remaining / 1000)}s left...`);
    }
    await p.waitForTimeout(Math.min(IMAGE_RESULT_POLL_MS, remaining));
  }

  // Do NOT return a fake success: neither a null b64_json (used to travel as HTTP 200) nor the
  // caller's own upload (2026-11-17). A typed retryable error, with any visible UI banner text.
  await saveDebugSnapshot(p, 'no_new_image').catch(() => {});
  const waitedSec = Math.round((Date.now() - detectedAt) / 1000);
  if (lastError === 'No new large image found yet' || echoRejected > 0) {
    throw buildError(
      'no_new_image',
      `Image generation was detected but no new image appeared in the reply within ${waitedSec}s`
        + (echoRejected > 0 || echo.srcs.length || echo.fingerprints.length ? ' (the uploaded image is never returned as the result)' : ''),
      await readUiErrorBanner(p)
    );
  }
  throw buildError(
    'server_error',
    `Image generation was detected but the image could not be extracted from the page${lastError ? ` (${lastError})` : ''}`,
    await readUiErrorBanner(p)
  );
}

// Exact-bytes echo check, Node side: the last line of defence behind the page guard.
function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function isUploadEcho(b64, shas) {
  if (!b64 || !shas || shas.length === 0) return false;
  return shas.includes(sha256Hex(Buffer.from(b64, 'base64')));
}

// Page-side 32x32 RGB thumbnails of the uploaded files, computed the same way as in
// imageOutcomePredicate/canvasExtractInPage. A file the browser cannot decode yields no entry:
// the src snapshot and the byte check still guard it.
function uploadFingerprintsInPage(dataUrls) {
  const one = (url) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = 32; c.height = 32;
        const ctx = c.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, 32, 32);
        const d = ctx.getImageData(0, 0, 32, 32).data;
        const out = [];
        for (let i = 0; i < d.length; i += 4) out.push(d[i], d[i + 1], d[i + 2]);
        resolve(out);
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
  return Promise.all(dataUrls.map(one)).then((list) => list.filter(Boolean));
}

// Echo context for waitAndExtractImage, built from the files actually sent with the prompt.
// Called before submit (fingerprints + shas); `snapshotSentImages` adds the srcs right after.
async function buildUploadEcho(p, files) {
  const list = (files || []).filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0);
  if (list.length === 0) return null;
  const shas = list.map((f) => sha256Hex(f.buffer));
  const dataUrls = list.map((f) => `data:${f.mimeType || 'image/png'};base64,${f.buffer.toString('base64')}`);
  const fingerprints = await p.evaluate(uploadFingerprintsInPage, dataUrls).catch((e) => {
    console.log(`[echo-guard] upload fingerprints unavailable: ${e.message}`);
    return [];
  });
  console.log(`[echo-guard] guarding ${list.length} upload(s): ${fingerprints.length} fingerprint(s), ${shas.length} sha(s)`);
  return { srcs: [], fingerprints, shas, uploads: list.length };
}

// Fallback for uploads the browser could not fingerprint: large images that appeared between
// the pre-submit snapshot and now (right after submit) are taken as the sent message. Not used
// when every upload has a fingerprint — submit confirmation can take several seconds, and a
// fast result already on the page would be excluded by src alone (Codex review).
async function snapshotSentImages(p, beforeState, echo) {
  if (!echo) return echo;
  if ((echo.fingerprints || []).length >= (echo.uploads || 0)) return echo;
  const prev = beforeState.largeImages || [];
  const srcs = await p.evaluate((prevSrcs) => Array.from(document.querySelectorAll('img'))
    .filter((img) => img.naturalWidth > 200 && img.naturalHeight > 200 && img.src)
    .map((img) => img.src)
    .filter((src) => !prevSrcs.includes(src) && !src.startsWith('data:image/svg')), prev).catch(() => []);
  if (srcs.length) console.log(`[echo-guard] ${srcs.length} image(s) appeared with the sent message — excluded from results`);
  return { ...echo, srcs: [...new Set([...(echo.srcs || []), ...srcs])] };
}

// fill() of a long prompt is one ProseMirror transaction, and ChatGPT's composer handlers
// run over the whole doc: ~30k chars (a 57 KB Cyrillic body) measured at 9-27 s, so
// Playwright's default 30 s action timeout failed prompts of that size at random
// (2026-09-24). The budget grows with the text; the cap keeps a wedged composer from
// eating the client's ~600 s request budget.
const FILL_BASE_TIMEOUT_MS = 30000;
const FILL_MS_PER_CHAR = 2;
const FILL_MAX_TIMEOUT_MS = 120000;
function fillTimeoutMs(text) {
  const extra = (text ? text.length : 0) * FILL_MS_PER_CHAR;
  return Math.min(FILL_BASE_TIMEOUT_MS + extra, FILL_MAX_TIMEOUT_MS);
}
// The per-key fallback types at TYPE_DELAY_MS a character, so its honest budget is linear
// in the text. Past FILL_MAX_TIMEOUT_MS (~9k chars) it cannot finish in any budget a client
// would wait for — such a prompt fails fast instead of typing for minutes.
const TYPE_DELAY_MS = 10;
function typeFallbackTimeoutMs(text) {
  const budget = FILL_BASE_TIMEOUT_MS + (text ? text.length : 0) * TYPE_DELAY_MS;
  return budget > FILL_MAX_TIMEOUT_MS ? null : budget;
}
// Never retried by completeText (neither kind is transient there): a fresh page would repeat
// the same long input, so each retry would add up to FILL_MAX_TIMEOUT_MS to the request.
// `kind` is prompt_too_long when the input alone decides the outcome (the keep-attachments
// path can only type), server_error when the composer failed to take a fill.
function tooLongToTypeError(text, why, kind) {
  const err = new Error(`Prompt ${why} (${text.length} chars is too long for per-key typing)`);
  err.code = kind;
  return err;
}
// Input time beyond the old flat 30 s comes out of the response wait, so a slow fill of a
// long prompt does not stretch the request past what clients allowed before 2.14.2.
function responseBaseBudgetMs(inputMs) {
  const overrun = Math.max(0, (inputMs || 0) - FILL_BASE_TIMEOUT_MS);
  return Math.max(CHAT_COMPLETION_TIMEOUT_MS - overrun, 0);
}

// keyboard.type() and pressSequentially() press Enter for '\n', and Enter in ChatGPT's
// composer SENDS the message. A multi-line prompt typed that way went out in pieces: an edit
// with `aspect_ratio` ("...\n\nAspect ratio: 3:2.") sent the first part with the image and
// left the hint in the composer, so every such edit failed its submit check (2026-09-18).
// Line breaks are typed as Shift+Enter, which inserts a break without sending.
function promptLines(text) {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n');
}
async function typeLines(text, typeSegment, pressNewline) {
  const lines = promptLines(text);
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) await pressNewline();
    if (lines[i]) await typeSegment(lines[i]);
  }
}

// Type prompt and submit
// onSubmitted (optional): called the instant the send is CONFIRMED (a new user turn / stop
// button appeared), BEFORE the trailing settle wait. Callers use it to mark the prompt as
// sent so a failure in the settle window is not retried into a duplicate submission.
// timing (optional): gets `inputMs` — time spent putting the prompt into the composer — even
// when the call throws, so a caller retrying the turn can count every attempt's input.
async function typeAndSubmit(p, text, preserveAttachments = false, onSubmitted = null, timing = null, capture = null, limitScope = {}) {
  console.log('Typing prompt...');
  await dismissModals(p);
  const textareaLocator = p.locator(COMPOSER_VISIBLE_SEL);
  await textareaLocator.first().waitFor({ state: 'visible', timeout: 30000 });

  // fill() REPLACES the ProseMirror doc — it wipes attachments AND composer system-hint
  // tokens (the 2026-07 web-search pill lives INSIDE the editor). Preserve both by typing.
  const hasSystemHint = await p.locator(SYSTEM_HINT_SEL).count()
    .then((c) => c > 0).catch(() => false);
  const caretEndKey = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End';
  const inputStart = Date.now();
  const normText = (s) => (s || '').replace(/\s+/g, ' ').trim();
  // Probe for "the prompt is in the composer": the head of the first line. ProseMirror's
  // textContent joins lines without a separator, so a probe must not span lines.
  const nonEmptyLines = promptLines(text).map(normText).filter(Boolean);
  const probe = (nonEmptyLines[0] || '').slice(0, 30);
  // For multi-line text typed key by key: the composer must END with every line, laid end to
  // end. A prompt cut short by a stray Enter keeps its head in the chat and its tail in the
  // composer, and a head-only probe cannot see a lost line. Whitespace is ignored (textContent
  // joins lines without a separator); whatever precedes the typed text (a composer token) is
  // ignored too. A list/heading marker at a line start ("- ", "1. ", "> ", "# ") may become
  // formatting and vanish from textContent, so each line matches with or without it.
  const squash = (s) => (s || '').replace(/\s+/g, '');
  const LINE_MARKER = /^(?:[-*+>]|\d+[.)]|#{1,6})(?=\s|$)/;
  const lineForms = nonEmptyLines.map((l) => {
    const full = squash(l);
    const bare = squash(l.replace(LINE_MARKER, ''));
    return bare === full ? [full] : [full, bare];
  });
  const allLinesLanded = (raw) => {
    const hay = squash(raw);
    // Walk the lines from the last one back, keeping every position the text so far could
    // start at (a line matching with and without its marker forks it). Iterative: a prompt
    // may have thousands of lines, too many for recursion.
    let ends = new Set([hay.length]);
    for (let i = lineForms.length - 1; i >= 0 && ends.size > 0; i--) {
      const next = new Set();
      for (const end of ends) {
        for (const form of lineForms[i]) {
          const start = end - form.length;
          if (start >= 0 && hay.startsWith(form, start)) next.add(start);
        }
      }
      ends = next;
    }
    return ends.size > 0;
  };
  let typedPerKey = false;
  try {
    if (preserveAttachments || hasSystemHint) {
      // keyboard.type has no timeout of its own: a long prompt here would hold the queue for
      // as long as typing takes.
      if (typeFallbackTimeoutMs(text) === null) {
        throw tooLongToTypeError(text, `cannot be typed around the ${hasSystemHint ? 'composer token' : 'attachments'}`, 'prompt_too_long');
      }
      console.log(`Using keyboard type to preserve ${hasSystemHint ? 'composer token' : 'attachments'}...`);
      await textareaLocator.first().click();
      await p.keyboard.press(caretEndKey).catch(() => {});
      await p.waitForTimeout(300);
      typedPerKey = true;
      await typeLines(text,
        (line) => p.keyboard.type(line, { delay: TYPE_DELAY_MS }),
        () => p.keyboard.press('Shift+Enter'));
    } else {
      await textareaLocator.first().fill(text, { timeout: fillTimeoutMs(text) });
    }
    await p.waitForTimeout(500);

    // Verify the PROMPT text landed — not just that the editor is non-empty. With a
    // system-hint token in the doc, textContent is truthy even if typing silently failed.
    // Probe with the first line only: ProseMirror textContent concatenates paragraphs
    // without separators, so multi-line probes would false-negative.
    const content = await readComposerText(textareaLocator.first());
    console.log('Prompt filled:', content ? content.substring(0, 50) + '...' : '(empty)');

    if (!content || (probe && !normText(content).includes(probe))) {
      const typeTimeout = typeFallbackTimeoutMs(text);
      if (typeTimeout === null) throw tooLongToTypeError(text, 'did not land in the composer', 'server_error');
      console.log('Fill failed, trying pressSequentially...');
      await textareaLocator.first().click();
      await p.keyboard.press(caretEndKey).catch(() => {});
      await p.waitForTimeout(300);
      typedPerKey = true;
      const typeDeadline = Date.now() + typeTimeout;
      const remaining = () => Math.max(1, typeDeadline - Date.now());
      await typeLines(text,
        (line) => textareaLocator.first().pressSequentially(line, { delay: TYPE_DELAY_MS, timeout: remaining() }),
        () => textareaLocator.first().press('Shift+Enter', { timeout: remaining() }));
      await p.waitForTimeout(500);
    }
    // Only per-key typing can split a prompt; fill() puts the text in one transaction.
    if (typedPerKey && lineForms.length > 1
        && !allLinesLanded(await readComposerText(textareaLocator.first()).catch(() => ''))) {
      // Retyping would append a second copy after the part that did land; sending would
      // deliver a truncated prompt. Neither is right — fail this turn as retryable.
      markSessionDegraded('prompt landed only partially in the composer', slotOf(p));
      const err = new Error('Prompt landed only partially in the composer (a line is missing)');
      err.code = 'page_load_failed';
      throw err;
    }
  } finally {
    if (timing) timing.inputMs = Date.now() - inputStart;
  }

  await p.waitForTimeout(1000);
  await dismissModals(p);

  // Baseline BEFORE submitting — verification below works on deltas: a stop-button left
  // over from a previous turn or a composer rerender must not count as "submitted".
  const countUserTurns = () => p.evaluate(
    () => document.querySelectorAll('[data-message-author-role="user"], [data-content-search-unit-key$=":user"]').length
  ).catch(() => -1);
  const userTurnsBefore = await countUserTurns();
  const STOP_BTN = 'button[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="Остановить"]';
  // Baseline the stop-button too: a leftover one from the previous turn must not
  // confirm a submit that never happened (delta false→true is the real signal).
  const stopBefore = !!(await p.$(STOP_BTN).catch(() => null));

  // Use locator to avoid "element detached from DOM" errors
  // Image 2.0 UI may rename aria-label — keep multiple fallbacks
  const sendLocator = p.locator(SEND_BUTTON_SEL);
  try {
    await sendLocator.first().waitFor({ state: 'visible', timeout: 5000 });
    console.log('Send button found. Clicking...');
    await sendLocator.first().click();
  } catch {
    // Enter fallback: refocus the composer and confirm the prompt is still there first —
    // blind Enter into an overlay was how the 2026-07-10 send-button incident burned 360s
    // per request and jammed the queue.
    console.log('Send button not found. Refocusing composer for Enter fallback...');
    await textareaLocator.first().click().catch(() => {});
    const stillThere = await readComposerText(textareaLocator.first()).catch(() => '');
    if (probe && !normText(stillThere).includes(probe)) {
      markSessionDegraded('composer lost the prompt before Enter fallback', slotOf(p));
      const err = new Error('Prompt vanished from composer before submit');
      err.code = 'page_load_failed';
      throw err;
    }
    await p.keyboard.press('Enter');
  }

  // Verify the message ACTUALLY left the composer: a new user turn appears, or the typed
  // text is gone while generation started. No confirmation in 12s → fast retriable abort
  // instead of waiting the full response budget on a message that was never sent.
  const submitDeadline = Date.now() + 12000;
  let submitted = false;
  while (Date.now() < submitDeadline) {
    await settlePostFailure(capture);
    throwBackendPostFailure(capture, onSubmitted);
    if (capture?.postAccepted) { submitted = true; break; }
    const turnsNow = await countUserTurns();
    if (userTurnsBefore >= 0 && turnsNow > userTurnsBefore) { submitted = true; break; }
    const composerNow = normText(await readComposerText(textareaLocator.first()).catch(() => ''));
    const probeGone = probe && !composerNow.includes(probe);
    if (probeGone) {
      const stopNow = !!(await p.$(STOP_BTN).catch(() => null));
      const stopAppeared = stopNow && !stopBefore;
      if (stopAppeared || (userTurnsBefore >= 0 && (await countUserTurns()) > userTurnsBefore)) { submitted = true; break; }
    }
    await p.waitForTimeout(500).catch(() => {});
  }
  await settlePostFailure(capture);
  throwBackendPostFailure(capture, onSubmitted);
  if (capture?.postAccepted) submitted = true;
  if (!submitted) {
    // Broken composer often shows an error toast/banner — pass its text to the client.
    const uiError = await readUiErrorBanner(p);
    // The anti-abuse notice can refuse the send itself: a throttle, not a broken session.
    const unusual = detectUnusualActivity(uiError);
    if (unusual) {
      console.log(`[rate-limit] ChatGPT unusual-activity notice on submit: ${unusual.text}`);
      await saveDebugSnapshot(p, 'unusual_activity').catch(() => {});
      await settlePostFailure(capture);
      throwBackendPostFailure(capture, onSubmitted);
      if (!capture?.postAccepted) throw unusualActivityError(unusual.text);
    }
    // A used-up reasoning allowance can refuse the send as well; the session is fine.
    const usage = unusual ? null : detectUsageLimit(String(uiError || '').replace(/ \| /g, '\n'), limitScope.thinkingMode, { prompt: text, image: limitScope.image });
    if (usage) {
      await settlePostFailure(capture);
      throwBackendPostFailure(capture, onSubmitted);
      if (!capture?.postAccepted) throw reasoningLimitError(usage.mode, reasoningLimits.note(usage.mode, usage.text));
    }
    markSessionDegraded('prompt submit not confirmed in 12s', slotOf(p));
    await saveDebugSnapshot(p, 'submit_unconfirmed').catch(() => {});
    if (uiError) console.log(`[submit] UI error banner: "${uiError}"`);
    const err = new Error('Prompt submit not confirmed (no new user turn, composer unchanged)');
    err.code = 'page_load_failed';
    if (uiError) err.modelMessage = uiError;
    // Diagnostics yield to response hooks too: the POST may have completed meanwhile.
    await settlePostFailure(capture);
    throwBackendPostFailure(capture, onSubmitted);
    if (!capture?.postAccepted) throw err;
  }
  console.log(capture?.postAccepted ? 'Prompt submitted (confirmed) by backend POST.' : 'Prompt submitted (confirmed).');
  // Signal confirmed-send NOW, before the settle wait — a failure during the wait below must
  // count as "already submitted" so the caller does not retry and resubmit the prompt.
  if (onSubmitted) { try { onSubmitted(); } catch {} }

  await p.waitForTimeout(2000);
}

// Browser-side probe: is the visible composer under a foreign element at the point a click
// lands (its centre)? Playwright then fails with "<…> intercepts pointer events" for the
// full 30 s click timeout. Returns { covered, by } — `by` is a short description for logs.
function composerCoverProbe(sel) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const composer = Array.from(document.querySelectorAll(sel)).find(visible);
  if (!composer) return { covered: false };
  const r = composer.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (!top || composer === top || composer.contains(top)) return { covered: false };
  const src = top.getAttribute && (top.getAttribute('src') || '');
  const cls = typeof top.className === 'string' ? top.className : '';
  const by = `${String(top.tagName || '').toLowerCase()}${cls ? '.' + cls.trim().split(/\s+/).slice(0, 3).join('.') : ''}${src ? ` src=${src.slice(0, 120)}` : ''}`;
  return { covered: true, by };
}

// Browser-side: click a dismiss control of the overlay covering the composer. Only buttons
// whose label says close/skip/later — never a call to action, which could change settings
// (the 2026-10-28 promo advertised the thinking-effort control), and never a bare "OK",
// which in a confirmation dialog means "do it".
function clickOverlayDismiss(sel) {
  const DISMISS_RE = /^(close|dismiss|skip|not now|maybe later|got it|no thanks|закрыть|пропустить|не сейчас|позже|понятно|нет, спасибо)$/i;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const composer = Array.from(document.querySelectorAll(sel)).find(visible);
  if (!composer) return false;
  const r = composer.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (!top || composer === top || composer.contains(top)) return false;
  // Search the overlay that holds the covering element: its dialog, else its outermost
  // ancestor that does not also contain the composer.
  let scope = top.closest && top.closest('[role="dialog"], [role="alertdialog"]');
  if (!scope) {
    scope = top;
    while (scope.parentElement && !scope.parentElement.contains(composer)) scope = scope.parentElement;
  }
  const label = (b) => (b.getAttribute('aria-label') || b.innerText || b.textContent || '')
    .replace(/\s+/g, ' ').trim();
  const btn = Array.from(scope.querySelectorAll('button, [role="button"]'))
    .find((b) => visible(b) && (DISMISS_RE.test(label(b)) || b.getAttribute('data-testid') === 'close-button'));
  if (!btn) return false;
  btn.click();
  return true;
}

// A promo/onboarding dialog can cover the composer after a fresh page or a hard reset
// (2026-10-28: "chat-work-merge/thinking-effort-international" beacon intercepted every
// click on the editor → 504). Escape first, then the overlay's own dismiss button. Never
// throws; returns true when the composer ended up uncovered after a dismissal.
async function dismissBlockingOverlay(p) {
  const probe = () => p.evaluate(composerCoverProbe, COMPOSER_SEL).catch(() => null);
  const first = await probe();
  if (!first || !first.covered) return false;
  console.log(`[ui-adapter] composer covered by ${first.by} — dismissing overlay`);
  try {
    await p.keyboard.press('Escape');
    await p.waitForTimeout(400);
    let now = await probe();
    if (now && !now.covered) {
      console.log('[ui-adapter] overlay dismissed (Escape)');
      return true;
    }
    if (await p.evaluate(clickOverlayDismiss, COMPOSER_SEL).catch(() => false)) {
      await p.waitForTimeout(400);
      now = await probe();
      if (now && !now.covered) {
        console.log('[ui-adapter] overlay dismissed (close button)');
        return true;
      }
    }
    console.log(`[ui-adapter] composer still covered by ${(now && now.by) || first.by}`);
  } catch {}
  return false;
}

async function dismissModals(p) {
  await p.evaluate(() => {
    const modalIds = [
      'modal-no-auth-login',
      'modal-fanny-pack',
    ];
    for (const id of modalIds) {
      const modal = document.getElementById(id);
      if (modal) modal.remove();
    }
    // Remove any overlay that blocks clicks
    document.querySelectorAll([
      '[data-state="open"].fixed.inset-0.z-50',
      '[data-testid="modal-fanny-pack"]',
    ].join(',')).forEach(el => el.remove());
  });
  await dismissBlockingOverlay(p);
}

// ==== Image 2.0 UI capability adapter (toggles in composer toolbar) ====
// Selectors are best-effort; ChatGPT redesigns frequently. Each helper soft-fails
// (returns false) so callers can fall back to prompt-only behavior.

// normalizeThinkingMode now lives in src/params.js (pure, unit-tested) and is imported
// at the top; re-exported below for backward compatibility.

// ChatGPT redesigned the thinking control (~2026-06): the old Instant/Thinking pill +
// Configure-effort modal is gone, replaced by a flat "Интеллект" dropdown.
// 2026-07 revision (verified live + user screenshots): the tier set is PLAN-DEPENDENT —
// Plus shows three levels ("Instant 5.5" / «Средний» / «Высокий»), other plans show five
// (+ «Очень высокий» / «Pro»). All variants have a model submenu ("GPT-5.6 Sol" default;
// GPT-5.5 / GPT-5.4 (until Jul 23) / GPT-5.3 / o3 — we never touch it, account default is
// used). Both surfaces can include a model or version in the effort label. The Work
// surface has explicit model labels such as "GPT-6.2 Sol Light" — see ensureChatMode.
// Every level the UI offers is now reachable:
//   instant    → Instant
//   standard   → Medium
//   extended   → High
//   extra_high → Extra High   (was recognised but unreachable until 2026-07-27)
//   pro        → Pro          (idem)
//
// Before 2026-07-27 the top two were deliberately unmapped, which had a consequence beyond
// "you cannot ask for them": because they were absent from LEVEL_TO_MODE, an account left on
// Extra High or Pro in the UI was read as `extended` and then actively pushed back DOWN to
// High on the next request. Asking for the tier you are paying for now works, and finding it
// already selected no longer silently downgrades it.
//
// Availability is PLAN-DEPENDENT (Plus exposes only the lower three). A tier that is not in
// the menu simply fails to click, `verified` comes back false and `applied.thinking_mode`
// reports what is really active — the same soft-fail every other level already had.
const {
  MODE_TO_LEVEL, LEVEL_TO_MODE, HIGH_EFFORT_MODES, LEVEL_ORDER, levelIndex, levelAtIndex,
  pickSliderLabel, pickCaptionLines, walkSliderToLevel, pillAgreesWithSlider,
  fallbackChainFor, LIMIT_HINT_RE, detectTierLimit, tierAvailability,
} = require('./chatgpt-tiers');
// Per-level matchers for the composer pill / menu item text. In the RU UI "Instant" stays
// English while Medium/High localize («Средний»/«Высокий»). "high" is anchored so it never
// swallows "extra high" / "очень высокий" (kept for backward compat). Menu items may carry
// a model-version suffix ("Instant 5.5") — allow an optional trailing version number.
// NB: \w is ASCII-only in JS regex — Cyrillic suffixes use an explicit [а-яёА-ЯЁ] class.
const LEVEL_MATCH = {
  instant:  /^(instant|мгновенн[а-яёА-ЯЁ]*)( \d[\d.]*)?$/i,
  medium:   /^(medium|средн[а-яёА-ЯЁ]*)( \d[\d.]*)?$/i,
  high:     /^(high|высокий)( \d[\d.]*)?$/i,
  veryhigh: /^(extra high|very high|очень высок[а-яёА-ЯЁ]*)( \d[\d.]*)?$/i,
  pro:      /^pro( расширенн[а-яёА-ЯЁ]*| extended)?( \d[\d.]*)?$/i,
};
// The composer pill sometimes prefixes the level with the model name:
// "5.6 Sol Очень высокий" / "GPT-5.6 Sol Very high". Strip it before level matching.
// A first word that opens a tier name of its own ("6.2 Pro Extended", "6.2 Extra High") is not
// part of the model.
const PILL_MODEL_PREFIX = /^(?:gpt-)?\d[\d.]*(?:\s+(?!pro\s+(?:extended|расширенн)|(?:extra|very)\s+high)[a-z]+)?\s+/i;
// Prefix list to CLICK a target level inside the open dropdown (menu items are English).
// NB ordering matters for the fallback prefix clicker: it matches by PREFIX, so 'high' would
// also match "High" when aiming at "Extra High". The veryhigh entry therefore lists only the
// full labels, and `high` is never a prefix of them.
const LEVEL_CLICK_PREFIXES = {
  instant:  ['instant', 'мгновенн'],
  medium:   ['medium', 'средн'],
  high:     ['high', 'высокий'],
  veryhigh: ['extra high', 'very high', 'очень высок'],
  pro:      ['pro расширенн', 'pro extended', 'pro'],
};
// Matches the composer pill at ANY level — used to locate the dropdown trigger. Allows an
// optional leading model token (Work-tab pill: "5.6 Sol Очень высокий").
const ANY_LEVEL_PILL = /^(?:(?:gpt-)?\d[\d.]*(?:\s+[a-z]+)?\s+)?(instant|medium|high|extra high|very high|pro( расширенн[а-яёА-ЯЁ]*| extended)?|мгновенн[а-яёА-ЯЁ]*|средн[а-яёА-ЯЁ]*|высокий|очень высок[а-яёА-ЯЁ]*)( \d[\d.]*)?$/i;

// Read the level currently shown on the composer "Интеллект" pill.
// Returns { level: 'instant'|'medium'|'high'|'veryhigh'|'pro'|null, pillText }.
async function readPillLevel(p) {
  const matchers = Object.entries(LEVEL_MATCH).map(([k, rx]) => [k, rx.source]);
  return await p.evaluate(({ matchers, prefixSrc, captionSrc, triggerSel }) => {
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const PREFIX = new RegExp(prefixSrc, 'i');
    const CAPTION = new RegExp(captionSrc, 'i');
    // The dedicated trigger (2026-09 markup) goes first: it IS the control, so a sidebar
    // button that happens to read "High…" can never win over it. The generic scan stays as
    // the fallback for markup we do not know yet.
    const triggers = Array.from(document.querySelectorAll(triggerSel)).filter(visible);
    const generic = Array.from(document.querySelectorAll('button, [role="button"]')).filter(visible);
    // Search from the end — the composer sits below the chat history.
    const buttons = [...generic, ...triggers];
    for (let i = buttons.length - 1; i >= 0; i--) {
      const text = norm(buttons[i].innerText || buttons[i].textContent || '');
      if (!text || text.length > 40) continue;
      // Work-tab pill prefixes the level with the model name ("5.6 sol очень высокий"), the
      // 2026-09 trigger may prefix a caption ("thinking effort medium") — try all variants.
      const uncaptioned = text.replace(CAPTION, '');
      const candidates = [text, text.replace(PREFIX, ''), uncaptioned, uncaptioned.replace(PREFIX, '')];
      for (const cand of candidates) {
        for (const [level, src] of matchers) {
          if (new RegExp(src, 'i').test(cand)) return { level, pillText: text };
        }
      }
    }
    return { level: null, pillText: '' };
  }, { matchers, prefixSrc: PILL_MODEL_PREFIX.source, captionSrc: TIER_CAPTION_RE.source, triggerSel: TIER_TRIGGER_SEL })
    .catch(() => ({ level: null, pillText: '' }));
}

// One Escape closes ONE layer. The tier control nests (popover → Advanced → Effort submenu),
// so a single press can leave the parent popover standing — and a leaked popover swallows the
// next activation, turning one failure into a run of them (Codex review). Press until nothing
// is open, capped: `intelligencePopoverOpen` is defined below and used only at call time.
async function closeOpenMenus(p) {
  for (let i = 0; i < 3; i++) {
    await p.keyboard.press('Escape').catch(() => {});
    await p.waitForTimeout(200).catch(() => {});
    if (!await intelligencePopoverOpen(p)) return;
  }
}

// The tier control is a slider (2026-08). Both shapes it can take are covered: a native
// `<input type="range">` and an ARIA widget (`role="slider"`, e.g. a Radix thumb).
const SLIDER_SEL = 'input[type="range"], [role="slider"]';

// Read the tier slider's position. Returns null when no slider is visible — which is also how
// "the popover is not open" is detected, since the track only exists while it is.
//
// `index` is the position on the track, not the raw value: the two differ whenever the widget
// uses a non-unit step (a 0..1 track with step 0.25 is still five tiers).
async function readSliderState(p) {
  const raw = await p.evaluate((sel) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const el = Array.from(document.querySelectorAll(sel)).filter(vis)[0];
    if (!el) return null;
    // Number('') is 0, so an ABSENT attribute must be rejected before conversion — otherwise a
    // range input with no explicit max reads as max=0 and the track collapses to one position.
    const num = (v) => {
      if (v === null || v === undefined || String(v).trim() === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const native = el.tagName === 'INPUT';
    const min = num(native ? el.min : el.getAttribute('aria-valuemin')) ?? 0;
    const max = num(native ? el.max : el.getAttribute('aria-valuemax')) ?? 100;
    const step = num(native ? el.step : el.getAttribute('aria-valuestep')) ?? 1;
    const value = num(native ? el.value : el.getAttribute('aria-valuenow'));
    const span = max - min;
    // The position's NAME (2026-12: "6.2 Sol Medium") is rendered as a header in the popover,
    // not on the thumb — aria-valuetext is empty. Report the short text lines of each ancestor,
    // nearest first; which of them may hold the label is decided in Node (pickCaptionLines in
    // chatgpt-tiers.js, unit-tested): up to the popover root when there is one, otherwise only a
    // few small ancestors, so the conversation can never be read as a label.
    // NOT "the first ancestor with any text": the track itself carries text lines that are not
    // the label (2.18.1 stopped there and never reached the header — live, 2026-12-18).
    const root = el.closest('[data-radix-popper-content-wrapper], [role="dialog"], [role="menu"], div.popover');
    const ancestors = [];
    let node = el.parentElement;
    for (let depth = 0; node && depth < (root ? 12 : 6); depth++, node = node.parentElement) {
      const text = node.innerText || '';
      const isRoot = node === root;
      // A long unrooted ancestor is never used; do not even ship its lines out of the page.
      const tooLong = !root && text.length > 400;
      const lines = tooLong ? [] : text.split('\n')
        .map((l) => l.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim())
        .filter((l) => l && l.length <= 60)
        .slice(0, 30);
      ancestors.push({ lines, textLength: text.length, isRoot });
      if (isRoot || tooLong) break;
    }
    return {
      native, min, max, step, value, ancestors, inPopover: !!root,
      index: value === null || step <= 0 ? null : Math.round((value - min) / step),
      positions: step > 0 && span >= 0 ? Math.round(span / step) + 1 : 0,
      valueText: (el.getAttribute('aria-valuetext') || '').trim().slice(0, 120),
      label: (el.getAttribute('aria-label') || '').trim().slice(0, 120),
    };
  }, SLIDER_SEL).catch(() => null);
  if (!raw) return null;
  const { ancestors, ...state } = raw;
  return { ...state, captionLines: pickCaptionLines(ancestors, { inPopover: !!raw.inPopover }) };
}

// Rows inside the popover, by their visible label. The trailing lookahead replaces `\b`, which
// is ASCII-only in JS: after a Cyrillic letter there is no word boundary, so `расширенн\w*\b`
// matches nothing at all and the RU UI would silently lose the named path (Codex review).
const ROW_END = '(?=$|[\\s:›>])';
const ADVANCED_RE = new RegExp(`^(advanced|расширенн[а-яёА-ЯЁ]*|дополнительн[а-яёА-ЯЁ]*)${ROW_END}`, 'i');
const EFFORT_RE = new RegExp(`^(effort|усили[ея][а-яёА-ЯЁ]*|уровень)${ROW_END}`, 'i');

// What the popover is currently showing. The 2026-08 control has two faces and BOTH have to be
// recognised: collapsed it is a positional slider plus an "Advanced" disclosure; expanded, that
// disclosure reveals Model and Effort rows, and Effort opens a submenu of named levels.
//
// The popover counts as open when any of those is present. Checking for a popover element alone
// would go back to accepting the "+" panel and sidebar menus, which is exactly what made the old
// detector report success and then click nothing.
async function readPopoverShape(p) {
  const slider = await readSliderState(p);
  const rows = await p.evaluate(({ advancedSrc, effortSrc, triggerSel }) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const ADV = new RegExp(advancedSrc, 'i');
    const EFF = new RegExp(effortSrc, 'i');
    // Anchored at BOTH ends (bar an optional model-version suffix, "Instant 5.5"). A loose
    // /^pro/ matches the sidebar's permanently visible "Projects" button, and a loose /^high/
    // would swallow "Extra High" — either one makes a closed popover look open.
    const LEVELISH = /^(instant|medium|high|extra high|very high|pro|мгновенн[а-яёА-ЯЁ]*|средн[а-яёА-ЯЁ]*|высокий|очень высок[а-яёА-ЯЁ]*)( \d[\d.]*)?$/i;
    const nodes = Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="option"], [cmdk-item], button, [role="button"]',
    )).filter(vis)
      // The composer pill shows the CURRENT level, so it matches the level pattern whether or
      // not the popover is open. Counting it would make "closed" look like "one item showing".
      .filter((el) => !el.closest(triggerSel) && !el.closest('[data-model-picker-view-toggle]'));
    let advanced = false;
    let effort = false;
    let levelItems = 0;
    for (const el of nodes) {
      const t = norm(el.innerText || el.textContent || '');
      if (!t || t.length > 60) continue;
      const first = norm(t.split('\n')[0]);
      if (ADV.test(first)) advanced = true;
      else if (EFF.test(first)) effort = true;
      else if (LEVELISH.test(first)) levelItems++;
    }
    return { advanced, effort, levelItems };
  }, { advancedSrc: ADVANCED_RE.source, effortSrc: EFFORT_RE.source, triggerSel: TIER_TRIGGER_SEL }).catch(() => ({ advanced: false, effort: false, levelItems: 0 }));
  return { slider, ...rows };
}

async function intelligencePopoverOpen(p) {
  const shape = await readPopoverShape(p);
  return (!!shape.slider && shape.slider.positions >= 2)
    || shape.advanced || shape.effort || shape.levelItems >= 2;
}

// Dump whatever the popover actually contains. This runs only on the failure path, and it
// exists because the tier control has now been redesigned three times (effort modal → named
// dropdown → slider) and each time the logs recorded only that the OLD shape was missing,
// never what had replaced it.
//
// Only roots that LOOK like the tier control are dumped — one holding a slider, or a tier/
// Advanced/Effort word. Dumping every visible dialog would sooner or later put an unrelated
// modal's contents (account details, a shared conversation) into the log (Codex review).
async function dumpIntelligencePopover(p) {
  return await p.evaluate((sel) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const attrs = (el) => Object.fromEntries(
      Array.from(el.attributes).map((a) => [a.name, String(a.value).slice(0, 120)]),
    );
    const TIERISH = /(advanced|effort|instant|medium|high|\bpro\b|расширенн|дополнительн|усили|уровень|мгновенн|средн|высок)/i;
    const relevant = (el) => !!el.querySelector(sel) || TIERISH.test(el.innerText || '');
    const roots = Array.from(document.querySelectorAll(
      '[role="menu"], [role="dialog"], [role="listbox"], [data-radix-menu-content], '
      + '[data-radix-popper-content-wrapper], div.popover',
    )).filter((el) => vis(el) && relevant(el)).slice(0, 5).map((el) => ({
      tag: el.tagName.toLowerCase(),
      attrs: attrs(el),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      html: el.outerHTML.slice(0, 1500),
    }));
    const sliders = Array.from(document.querySelectorAll(sel)).map((el) => ({
      tag: el.tagName.toLowerCase(),
      visible: vis(el),
      attrs: attrs(el),
      html: el.outerHTML.slice(0, 500),
    }));
    return { roots, sliders };
  }, SLIDER_SEL).catch((e) => ({ error: String((e && e.message) || e) }));
}

async function openIntelligenceMenu(p) {
  // The composer shows a pill button whose text is the CURRENT level; activating it opens the
  // tier popover. It reacts to REAL pointer events only — a synthetic in-page element.click()
  // does NOT open it. Primary trigger: the composer pill by its stable class (scoped, cannot
  // hit sidebar buttons); text-based locators kept as fallback. Each attempt: close stray
  // menus → activate (click / Enter / Space) → verify the TRACK specifically appeared (not
  // just any popover).
  const pillText = /(instant|medium|high|extra high|very high|pro расширенн|pro extended|\bpro\b|мгновенн|средн|высок|очень высок)/i;
  const triggers = [
    p.locator(TIER_TRIGGER_VISIBLE_SEL).last(),
    p.locator('button:visible').filter({ hasText: pillText }).last(),
    p.getByRole('button', { name: pillText }).last(),
  ];
  const activations = [
    async (loc) => { await loc.click({ timeout: 1500 }); },
    async (loc) => { await loc.focus(); await p.keyboard.press('Enter'); },
    async (loc) => { await loc.focus(); await p.keyboard.press('Space'); },
  ];
  for (const [i, loc] of triggers.entries()) {
    // A real wait, not isVisible() (which returns at once and ignores its timeout): right
    // after the Chat/Work switch the composer re-lays itself out and the trigger is briefly
    // not visible. The instant check skipped every trigger in that window and the tier was
    // never set (2026-09-26); the primary trigger gets the longer budget.
    const shown = await loc.waitFor({ state: 'visible', timeout: i === 0 ? 3000 : 500 })
      .then(() => true).catch(() => false);
    if (!shown) continue;
    for (const activate of activations) {
      try {
        await closeOpenMenus(p); // a stray open popover swallows the next activation
        await activate(loc);
        await p.waitForTimeout(400);
        if (await intelligencePopoverOpen(p)) {
          return { ok: true, label: 'intelligence pill' };
        }
      } catch {}
    }
  }
  // Everything below is diagnostics for a control that has been redesigned repeatedly. Reopen
  // once with the primary trigger first: the ladder above ends with an Escape-then-activate
  // cycle, so by now the popover is as likely closed as open and dumping would show nothing.
  await closeOpenMenus(p);
  await p.locator(TIER_TRIGGER_VISIBLE_SEL).last().click({ timeout: 1500 }).catch(() => {});
  await p.waitForTimeout(400).catch(() => {});
  const labels = await p.evaluate(() => {
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .map((b) => norm(b.getAttribute('aria-label') || b.innerText || b.textContent || ''))
      .filter((t) => t && t.length <= 40)
      .slice(-25);
  }).catch(() => []);
  const dump = await dumpIntelligencePopover(p);
  console.log('[ui-adapter] openIntelligenceMenu FAILED — pill activation revealed neither a tier slider nor an Advanced/Effort row. Visible button labels:', JSON.stringify(labels));
  console.log('[ui-adapter] popover dump:', JSON.stringify(dump));
  await closeOpenMenus(p);
  return { ok: false, labels };
}

// Native Playwright click on a level item in the open Интеллект dropdown. Radix menu items
// react to real pointer events, so this is more reliable than an in-page .click(). The name
// regex is anchored so "High" never matches "Extra high" / "Очень высокий".
async function clickLevelNative(p, targetLevel) {
  // `high` stays anchored so it cannot swallow "Extra High"; the two top tiers are anchored
  // for the same reason in reverse — a loose /^pro/ would also match a "Projects" item.
  const nameRx = {
    instant:  /^(instant|мгновенн)/i,
    medium:   /^(medium|средн)/i,
    high:     /^(high|высокий)$/i,
    veryhigh: /^(extra high|very high|очень высок[а-яёА-ЯЁ]*)$/i,
    pro:      /^pro( расширенн[а-яёА-ЯЁ]*| extended)?$/i,
  }[targetLevel];
  if (!nameRx) return { ok: false };
  for (const role of ['menuitemradio', 'menuitem', 'option']) {
    try {
      const loc = p.getByRole(role, { name: nameRx }).first();
      if (await loc.isVisible({ timeout: 500 }).catch(() => false)) {
        await loc.click({ timeout: 1500 });
        return { ok: true, via: role };
      }
    } catch {}
  }
  return { ok: false };
}

// Click a popup item whose visible text STARTS with one of the given prefixes.
// Avoids the composer pill (which contains the mode name but isn't a menu item).
// We restrict to elements that are children of a visible popup root.
async function clickPopupItemByPrefix(p, prefixes) {
  return await p.evaluate(({ prefixes }) => {
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const popupRoots = Array.from(document.querySelectorAll(
      // A ChatGPT popover is not always an ARIA menu — the composer panels render as a plain
      // `div.popover`, so an items list that omits it silently sees nothing there.
      '[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [role="dialog"], div.popover'
    )).filter(visible);
    if (popupRoots.length === 0) return { ok: false, reason: 'no-popup-root' };
    const candidates = popupRoots.flatMap(r => Array.from(r.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [cmdk-item], button, [role="button"]'
    ))).filter(visible);
    for (const el of candidates) {
      const text = norm(el.getAttribute('aria-label') || el.innerText || el.textContent || '');
      if (!text) continue;
      if (prefixes.some(prefix => text.startsWith(prefix.toLowerCase()))) {
        const clickable = el.closest('button, [role="menuitem"], [role="option"], [role="button"], [tabindex]') || el;
        clickable.click();
        return { ok: true, text };
      }
    }
    return { ok: false, reason: 'no-match', seen: candidates.slice(0, 20).map(el => norm(el.innerText || el.textContent || '').slice(0, 60)) };
  }, { prefixes }).catch(() => ({ ok: false, reason: 'eval-error' }));
}

// Read the state of ONE level item in the open Интеллект dropdown, without clicking it.
// The only thing this adds over the click attempt itself is an explicit disabled marker:
// a tier that is rendered but greyed out (out of quota / not on the plan) must not be
// clicked at all, because Radix swallows the click and the pill silently stays put.
//
// Matching is deliberately strict — the level name must be the item's FIRST LINE (items
// carry a description underneath). An inconclusive read reports found:false, which costs
// nothing: the normal click path runs and decides.
// How much agreeing evidence a failure reason needs before the tier is memoized as
// unavailable (and later requests skip it outright). Anything absent here never memoizes.
const STICKY_AFTER = { quota: 1, disabled: 1, 'not-offered': 2 };

async function readLevelItemState(p, targetLevel) {
  const levelSrc = (LEVEL_MATCH[targetLevel] || /$^/).source;
  const state = await p.evaluate(({ levelSrc, prefixSrc }) => {
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const LEVEL = new RegExp(levelSrc, 'i');
    const PREFIX = new RegExp(prefixSrc, 'i');
    const roots = Array.from(document.querySelectorAll(
      // A ChatGPT popover is not always an ARIA menu — the composer panels render as a plain
      // `div.popover`, so an items list that omits it silently sees nothing there.
      '[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [role="dialog"], div.popover'
    )).filter(visible);
    const items = roots.flatMap((r) => Array.from(r.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [cmdk-item], button, [role="button"]'
    ))).filter(visible);
    for (const el of items) {
      const raw = el.innerText || el.textContent || '';
      const firstLine = norm((raw.split('\n').find((l) => norm(l)) || ''));
      if (!firstLine) continue;
      if (!LEVEL.test(firstLine) && !LEVEL.test(firstLine.replace(PREFIX, ''))) continue;
      const holder = el.closest('[role="menuitem"], [role="menuitemradio"], [role="option"], button') || el;
      // Radix renders a bare `data-disabled` (empty value) — hasAttribute, not a value check.
      const disabled = holder.getAttribute('aria-disabled') === 'true'
        || holder.hasAttribute('disabled')
        || holder.hasAttribute('data-disabled')
        || holder.getAttribute('data-state') === 'disabled';
      return { found: true, disabled, text: norm(raw).slice(0, 160) };
    }
    return { found: false, disabled: false, text: '' };
  }, { levelSrc, prefixSrc: PILL_MODEL_PREFIX.source }).catch(() => null);
  if (!state) return { found: false, disabled: false, text: '', quotaHint: false };
  // The wording only LABELS the reason (quota vs plain disabled) — never decides a downgrade.
  return { ...state, quotaHint: LIMIT_HINT_RE.test(state.text) };
}

// Click a row in the open popover whose first line matches `re` (the "Advanced" disclosure or
// the "Effort" submenu trigger). Native Playwright click: both react to real pointer events.
async function clickPopoverRow(p, re, what) {
  const loc = p.getByRole('button', { name: re }).last();
  if (await loc.isVisible({ timeout: 500 }).catch(() => false)) {
    if (await loc.click({ timeout: 1500 }).then(() => true).catch(() => false)) return true;
  }
  // Not every row is exposed as a button — fall back to a text match over the popover.
  return (await clickPopupItemByPrefix(p, what)).ok;
}

// Poll the popover until `done` holds, up to ~1.2 s. A disclosure animating open takes an
// unknown time; a fixed sleep either reads the pre-click UI or pads every call with a wait it
// usually does not need (agy review).
async function waitForShape(p, done) {
  let shape = await readPopoverShape(p);
  for (let i = 0; i < 6 && !done(shape); i++) {
    await p.waitForTimeout(200).catch(() => {});
    shape = await readPopoverShape(p);
  }
  return shape;
}

// Walk pill-popover → "Advanced" → "Effort" until the named level items are on screen.
// Returns true once at least two of them are visible.
async function openEffortSubmenu(p) {
  let shape = await readPopoverShape(p);
  if (shape.levelItems >= 2) return true;      // already showing (submenu left open)
  // Only expand when Effort is not already exposed — clicking a disclosure that is open
  // collapses it again.
  if (shape.advanced && !shape.effort) {
    await clickPopoverRow(p, ADVANCED_RE, ['advanced', 'расширенн', 'дополнительн']);
    shape = await waitForShape(p, (s) => s.effort || s.levelItems >= 2);
  }
  if (shape.levelItems >= 2) return true;
  if (shape.effort) {
    await clickPopoverRow(p, EFFORT_RE, ['effort', 'усили', 'уровень']);
    shape = await waitForShape(p, (s) => s.levelItems >= 2);
  }
  return shape.levelItems >= 2;
}

// Path 1 — the named Effort submenu. Preferred over the slider because each item carries its
// own name and disabled state, which is what lets the caller tell "this account cannot select
// Pro" (downgrade the tier) from "the click missed" (the adapter is failing). A positional
// slider cannot express that difference at all.
//
// `handled: false` means the named UI was not reachable — the caller then tries the slider.
async function applyLevelViaEffortMenu(p, targetLevel) {
  if (!await openEffortSubmenu(p)) return { handled: false };

  const item = await readLevelItemState(p, targetLevel);
  if (item.found && item.disabled) {
    console.log(`[ui-adapter] Intelligence level "${targetLevel}" is rendered but DISABLED ("${item.text}")`);
    return {
      handled: true,
      result: {
        menuOpened: true, clicked: false, unsupported: true, disabled: true,
        itemText: item.text, quotaHint: item.quotaHint,
      },
    };
  }

  const native = await clickLevelNative(p, targetLevel);
  if (native.ok) {
    console.log(`[ui-adapter] Intelligence → ${targetLevel} (effort menu, native via ${native.via})`);
    return {
      handled: true,
      result: { menuOpened: true, clicked: true, unsupported: false, disabled: false, itemText: item.text, quotaHint: item.quotaHint },
    };
  }
  const pick = await clickPopupItemByPrefix(p, LEVEL_CLICK_PREFIXES[targetLevel]);
  if (pick.ok) {
    console.log(`[ui-adapter] Intelligence → ${targetLevel} (effort menu, clicked "${pick.text}")`);
    return {
      handled: true,
      result: { menuOpened: true, clicked: true, unsupported: false, disabled: false, itemText: item.text, quotaHint: item.quotaHint },
    };
  }
  // The submenu rendered its levels and none of them is the target: this account does not offer
  // the tier. Anything else (an empty/unreadable popup) is not evidence about the tier, so it
  // falls through to the slider rather than being recorded as "not offered".
  const notOffered = pick.reason === 'no-match' && Array.isArray(pick.seen) && pick.seen.length > 0;
  console.log(
    `[ui-adapter] Intelligence level "${targetLevel}" not in effort menu (${pick.reason}`
      + `${notOffered ? ', tier unavailable on this account' : ''}). Seen:`,
    JSON.stringify(pick.seen || []),
  );
  if (!notOffered) return { handled: false };
  return {
    handled: true,
    result: { menuOpened: true, clicked: false, unsupported: true, disabled: false, itemText: item.text, quotaHint: item.quotaHint },
  };
}

// Slider by LABEL. Arrow keys only (see applyLevelViaSlider); after every key the header is
// re-read, and the walk (src/chatgpt-tiers.js walkSliderToLevel) decides from what it says.
async function applyLevelBySliderLabel(p, targetLevel, s) {
  const thumb = p.locator('input[type="range"]:visible, [role="slider"]:visible').first();
  await thumb.focus().catch(() => {});
  const focused = await thumb.evaluate((el) => el === document.activeElement).catch(() => null);
  if (focused === false) console.log('[ui-adapter] WARN: slider thumb did not take focus — arrow keys will not reach it');
  let first = s;
  const io = {
    read: async () => {
      const st = first || await readSliderState(p);
      first = null;
      if (!st || st.index === null) return null;
      const parsed = pickSliderLabel(st.captionLines);
      return { index: st.index, positions: st.positions, label: parsed ? parsed.label : null };
    },
    press: async (key) => {
      await p.keyboard.press(key).catch(() => {});
      await p.waitForTimeout(150).catch(() => {});
    },
  };
  const r = await walkSliderToLevel(io, targetLevel);
  console.log(`[ui-adapter] Intelligence slider by label: target=${targetLevel} → ${r.status}`
    + ` at index=${r.index} "${r.label || ''}" (moves=${r.moves}${r.reason ? `, ${r.reason}` : ''})`
    + ` track=${JSON.stringify(r.seen)}`);
  const itemText = r.label || '';
  if (r.restored === false) {
    // The walk could not put the thumb back: the turn would run on wherever it stopped (the far
    // right is Pro). That is the control misbehaving, not a fact about the tier — report it as
    // an adapter failure so it counts toward session degradation (Codex review).
    console.log(`[ui-adapter] WARN: slider left at "${itemText}" after a failed walk — treating as adapter failure`);
    return {
      handled: true,
      // `stranded`: setThinkingMode must not let the turn run on this position (Codex review).
      result: { menuOpened: false, clicked: false, unsupported: false, disabled: false, itemText, quotaHint: false, stranded: true },
    };
  }
  if (r.status === 'selected') {
    return {
      handled: true,
      result: { menuOpened: true, clicked: true, unsupported: false, disabled: false, itemText, quotaHint: LIMIT_HINT_RE.test(itemText) },
    };
  }
  // 'not-offered' is backed by a full read of the track; 'inconclusive' is not evidence about
  // the tier (same rule as the index path below).
  return {
    handled: true,
    result: {
      menuOpened: true, clicked: false, unsupported: r.status === 'not-offered', disabled: false,
      itemText, quotaHint: false,
    },
  };
}

// Path 2 — the positional slider, for the collapsed popover. Driven by ARROW KEYS rather than
// by dragging or by writing `.value`: keys work identically for a native `<input type=range>`
// and an ARIA thumb, need no geometry, and go through React's own event path (assigning
// `.value` directly does not, so the app would never see the change).
async function applyLevelViaSlider(p, targetLevel) {
  let s = await readSliderState(p);
  if (!s || s.index === null || s.positions < 2) return { handled: false };

  // Label path (2026-12 UI): the header names every position, so the tier is found by what the
  // position SAYS, not by where it sits. Preferred whenever the current label is readable.
  const current = pickSliderLabel(s.captionLines);
  if (current) return applyLevelBySliderLabel(p, targetLevel, s);

  // No readable label. One tick per tier is then the only basis for addressing a tier by index.
  // A longer track is some other control, or the same one rescaled — the mapping is unknown,
  // and guessing it would select a tier the caller never asked for. Refuse, and log the text
  // around the thumb so the next redesign shows up in the log instead of just "skipping".
  if (s.positions > LEVEL_ORDER.length) {
    console.log(`[ui-adapter] Intelligence slider has ${s.positions} positions for ${LEVEL_ORDER.length} tiers`
      + ` (min=${s.min} max=${s.max} step=${s.step}) and no readable position label — cannot map index to tier,`
      + ` skipping slider path. Caption lines: ${JSON.stringify((s.captionLines || [])
        // Inside the popover the lines are UI copy and worth seeing whole; without a popover root
        // only label-shaped ones are logged, so page text cannot leak into the log.
        .filter((l) => l.length <= 40 && (s.inPopover || /^(?:gpt-)?\d[\d.]*( [A-Za-zА-Яа-яЁё]+){1,3}$/.test(l)))
        .slice(0, 8))}`
      + ` (of ${(s.captionLines || []).length}, inPopover=${!!s.inPopover})`);
    return { handled: false };
  }
  const targetIdx = levelIndex(targetLevel, s.positions);
  if (targetIdx === null) {
    // The track is shorter than this tier needs — a Plus account has no Extra High / Pro tick.
    console.log(`[ui-adapter] Intelligence level "${targetLevel}" is beyond the slider (positions=${s.positions}) — tier unavailable on this account`);
    return {
      handled: true,
      result: {
        menuOpened: true, clicked: false, unsupported: true, disabled: false,
        itemText: `slider positions=${s.positions}`, quotaHint: false,
      },
    };
  }

  // `:visible` matters: readSliderState() reads the first VISIBLE slider, while a bare
  // .first() is DOM order and can land on a hidden one — we would then be reading one element
  // and typing at another (Codex review).
  const thumb = p.locator('input[type="range"]:visible, [role="slider"]:visible').first();
  await thumb.focus().catch(() => {});
  // Arrow keys go wherever the focus is. If it never reached the thumb, the loop below reads a
  // motionless track and reports "inconclusive" — true, but not actionable. Say so explicitly.
  const focused = await thumb.evaluate((el) => el === document.activeElement).catch(() => null);
  if (focused === false) console.log('[ui-adapter] WARN: slider thumb did not take focus — arrow keys will not reach it');
  // The level the index MAPS to is logged next to the slider's own aria-valuetext: if the two
  // ever disagree, the LEVEL_ORDER assumption is wrong and this line is what shows it.
  console.log(`[ui-adapter] Intelligence slider: index=${s.index}/${s.positions - 1}`
    + ` (reads as ${levelAtIndex(s.index, s.positions) || '?'}, valueText="${s.valueText}")`
    + ` → ${targetIdx} (${targetLevel})`);

  let moves = 0;
  let lost = false;              // a read failed after a key press: the thumb may have moved
  let guard = s.positions + 2;   // never loop longer than the track is wide
  while (s.index !== targetIdx && guard-- > 0) {
    await p.keyboard.press(s.index < targetIdx ? 'ArrowRight' : 'ArrowLeft').catch(() => {});
    await p.waitForTimeout(150).catch(() => {});
    const next = await readSliderState(p);
    if (!next || next.index === null) { lost = true; break; }
    if (next.index === s.index) break;   // refused to move — see below
    s = next;
    moves++;
  }

  if (s.index === targetIdx) {
    return {
      handled: true,
      result: { menuOpened: true, clicked: true, unsupported: false, disabled: false, itemText: s.valueText, quotaHint: LIMIT_HINT_RE.test(s.valueText) },
    };
  }
  if (lost) {
    // Same as a stranded label walk: the position is unknown, so the turn must not run on it.
    console.log(`[ui-adapter] WARN: slider read lost after a key press (last seen index=${s.index}) — treating as adapter failure`);
    return {
      handled: true,
      result: { menuOpened: false, clicked: false, unsupported: false, disabled: false, itemText: s.valueText, quotaHint: false, stranded: true },
    };
  }
  // Stuck short of the target — reported as INCONCLUSIVE, never as "the tier is unavailable".
  //
  // Whether the track moved before stopping cannot tell those apart (Codex review): a locked
  // Pro reached from Extra High never moves at all, while the same locked Pro reached from
  // Medium moves three times first. The same reality would then be recorded as an adapter
  // failure in one case and as a missing tier in the other — and those drive different things
  // (session teardown vs. memoizing the tier away for the cooldown).
  //
  // Genuine unavailability has two trustworthy witnesses already: a track too short to hold the
  // tier (levelIndex → null, above) and an explicitly disabled item in the named Effort menu.
  // A slider that merely stopped is not a third one.
  console.log(`[ui-adapter] Intelligence slider stopped at index=${s.index} (target=${targetIdx}, moves=${moves})`
    + ' — inconclusive, not treated as tier unavailability');
  return {
    handled: true,
    result: {
      menuOpened: true, clicked: false, unsupported: false, disabled: false,
      itemText: s.valueText, quotaHint: LIMIT_HINT_RE.test(s.valueText),
    },
  };
}

// One attempt to select `targetLevel`: open the popover, then the named Effort submenu, then
// the slider. Says WHY it failed so the caller can tell "this tier is not available to us" from
// "the adapter is broken", which decide completely different things (downgrade the tier vs.
// count toward session degradation).
async function applyLevel(p, targetLevel) {
  const opened = await openIntelligenceMenu(p);
  if (!opened.ok) {
    console.log('[ui-adapter] Intelligence popover did not open — skipping level set');
    return { menuOpened: false, clicked: false, unsupported: false, disabled: false, itemText: '', quotaHint: false };
  }
  // An open popover must be closed on EVERY path — a stray one swallows the next activation,
  // so leaking it turns a single failure into a run of them.
  try {
    const named = await applyLevelViaEffortMenu(p, targetLevel);
    if (named.handled) return named.result;

    // Reaching for Advanced/Effort may have navigated the popover away from the collapsed face
    // that carries the slider, so reopen before trying it.
    await closeOpenMenus(p);
    if (!(await openIntelligenceMenu(p)).ok) {
      console.log('[ui-adapter] Intelligence popover did not reopen for the slider path');
      return { menuOpened: false, clicked: false, unsupported: false, disabled: false, itemText: '', quotaHint: false };
    }
    const slid = await applyLevelViaSlider(p, targetLevel);
    if (slid.handled) return slid.result;

    console.log('[ui-adapter] Intelligence popover exposed neither a usable effort menu nor a slider');
    return { menuOpened: true, clicked: false, unsupported: false, disabled: false, itemText: '', quotaHint: false };
  } finally {
    await closeOpenMenus(p);
  }
}

// `deps` is a test seam only: production always uses the real page helpers. The tier-chain
// loop below decides both which tier the caller is billed for and whether the session gets
// torn down, and neither can be exercised through a DOM stub — every real step is a
// page.evaluate over ChatGPT's own markup.
// Narrower than LIMIT_HINT_RE: "upgrade" / "unavailable" describe the plan, not a used-up limit.
function menuReportsLimit(itemText) {
  return isUsageLimitText(itemText) || /\blimit reached\b|\b(?:reached|hit|used up|exceeded)\b[^.\n]{0,60}\blimit\b|\bresets?\b|лимит[^.\n]{0,40}(?:исчерпан|достигнут)/i.test(itemText || '');
}

async function setThinkingMode(p, modeOrEnabled, deps = {}) {
  const readPill = deps.readPill || readPillLevel;
  const tryLevel = deps.applyLevel || applyLevel;
  const settle = deps.settle || (async (ms) => { await p.waitForTimeout(ms).catch(() => {}); });
  const menuSlot = slotOf(p);
  const degrade = deps.markDegraded || ((reason) => markSessionDegraded(reason, menuSlot));
  const env = deps.env || process.env;
  const requestedMode = normalizeThinkingMode(modeOrEnabled);
  // Tiers to try, best first: [pro, extra_high] for a Pro request, [x] for everything else.
  // Pro has its own quota and it runs out; without a downgrade the caller got whatever level
  // the pill happened to show, which is nobody's deliberate choice.
  const chain = fallbackChainFor(requestedMode, env);
  // Out of allowance as of a few minutes ago: refuse before touching the composer.
  const knownLimit = reasoningLimits.active(requestedMode);
  if (knownLimit) throw reasoningLimitError(requestedMode, knownLimit, { sent: false });
  // A tier known to be unavailable is skipped outright — no point paying ~3 s of opening the
  // menu and failing per request for the whole cooldown. The LAST hop is never skipped: there
  // is nothing below it, so it must be attempted even if it just failed.
  let attempts = chain.filter((m, i) => i === chain.length - 1 || !tierAvailability.isCoolingDown(m));
  const cooledDownReason = attempts[0] !== chain[0] ? tierAvailability.reasonFor(chain[0]) : null;

  // After ensureNewChat the composer pill renders asynchronously — poll up to ~2s so we
  // read a real level (and the pill exists for openIntelligenceMenu to click).
  let before = await readPill(p);
  const beforeDeadline = Date.now() + 2000;
  while (!before.level && Date.now() < beforeDeadline) {
    await settle(250);
    before = await readPill(p);
  }

  // The memo must never override what the UI actually shows: if the requested tier is
  // ALREADY selected, use it and forget the memo. Otherwise the adapter would keep pushing a
  // manually restored (or quota-restored) Pro back down to Extra High for the whole cooldown
  // — the memo undoing a real recovery (Codex review).
  if (attempts[0] !== chain[0] && before.level === MODE_TO_LEVEL[chain[0]]) {
    console.log(`[ui-adapter] "${chain[0]}" is memoized as unavailable but the pill already shows it — clearing the memo`);
    tierAvailability.markAvailable(chain[0], { slotId: menuSlot.id });
    attempts = chain;
  } else if (attempts[0] !== chain[0]) {
    console.log(`[ui-adapter] "${chain[0]}" is in cooldown (${cooledDownReason}) — going straight to "${attempts[0]}"`);
  }
  const firstLevel = MODE_TO_LEVEL[attempts[0]];
  console.log(`[ui-adapter] Intelligence pill before: level=${before.level} text="${before.pillText}" (target=${firstLevel})`);

  const startedAt = { level: before.level, pillText: before.pillText };
  let effectiveMode = attempts[0];   // the tier we ended up aiming at
  let targetLevel = firstLevel;
  let clicked = false;
  let verified = false;
  let unsupportedTier = false;       // requested tier is not selectable for this account
  let adapterFailure = false;        // menu never opened — our problem, not the tier's
  // Every tier in the chain was explicitly unavailable (disabled / not on the track). Since the
  // 2026-12 track has no Extra High, Pro out of quota ends exactly like this — and that is the
  // account's state, not a broken adapter (Codex review).
  let everyHopUnavailable = true;
  // A failed slider walk could not put the thumb back: the composer sits on a position nobody
  // asked for — after a sweep for an absent tier that is the far right, 6.3 Astra Pro.
  let stranded = false;
  let after = before;
  // Why we left the requested tier. 'cooldown' when a previous request already found out.
  let fallbackReason = attempts[0] === chain[0] ? null : `cooldown:${cooledDownReason || 'unavailable'}`;

  for (let i = 0; i < attempts.length; i++) {
    const mode = attempts[i];
    effectiveMode = mode;
    targetLevel = MODE_TO_LEVEL[mode];

    // Any hop (e.g. Pro → Extra High) may be a mode known to be used up — even when the pill
    // already shows it, which it keeps doing after the allowance runs out.
    const hopLimit = reasoningLimits.active(mode);
    if (hopLimit) throw reasoningLimitError(mode, hopLimit, { sent: false });

    // Two slider positions can share an effort word ("6.2 Sol Medium" / "6.3 Astra Medium"),
    // and the pill matcher sees only the effort — so the pill must also agree with the
    // position the slider walk would pick, once the track is known.
    if (before.level === targetLevel && pillAgreesWithSlider(stripTierCaption(before.pillText), targetLevel, { strict: true })) {
      clicked = true;              // already at target — nothing to do
      verified = true;
      after = before;
      console.log(`[ui-adapter] Intelligence already at ${targetLevel}`);
      tierAvailability.markAvailable(mode, { slotId: menuSlot.id });
      break;
    }

    const attempt = await tryLevel(p, targetLevel);
    clicked = attempt.clicked;
    if (attempt.stranded) stranded = true;
    await settle(300);
    // Source of truth — what the composer pill shows AFTER our click.
    after = await readPill(p);
    console.log(`[ui-adapter] Intelligence pill after:  level=${after.level} text="${after.pillText}"`);
    // Strict: a model-qualified pill ("6.3 Astra Medium") is only proof once the track is known.
    // A successful label walk has just learned it, so a real switch verifies; a failed one with
    // nothing learned must not pass the wrong model off as `standard` (Codex review of 2.18.2,
    // which was lenient here). A pill that already showed the target is not counted toward
    // session degradation either way (startedAt.level === targetLevel below).
    // A stranded walk is never proof: the pill can lag a thumb whose position we lost.
    if (!attempt.stranded && after.level === targetLevel
        && pillAgreesWithSlider(stripTierCaption(after.pillText), targetLevel, { strict: true })) {
      verified = true;
      // Proof the tier is back — clear any memo rather than sitting out the cooldown.
      tierAvailability.markAvailable(mode, { slotId: menuSlot.id });
      break;
    }

    if (!attempt.menuOpened) {
      // A different tier lives in the same menu, so retrying one cannot help.
      adapterFailure = true;
      break;
    }
    // The menu was there and we still are not on the tier: treat it as unavailable to us.
    // A click Radix accepted but that left the pill unmoved is exactly how an out-of-quota
    // tier behaves (an upsell dialog eats it), so it counts here too.
    const reason = attempt.disabled
      ? (attempt.quotaHint ? 'quota' : 'disabled')
      : attempt.unsupported
        ? 'not-offered'
        : 'click-not-applied';
    if (mode === requestedMode) unsupportedTier = attempt.unsupported || attempt.disabled;
    if (!(attempt.unsupported || attempt.disabled)) everyHopUnavailable = false;
    const isLast = i === attempts.length - 1;
    console.log(
      `[ui-adapter] "${mode}" not applied (${reason})` +
        `${isLast ? ' — no lower tier configured' : ` — falling back to "${attempts[i + 1]}"`}`,
    );
    // Downgrading THIS request is cheap and always safe; memoizing the tier as gone is not,
    // so the two decisions use different evidence bars (Codex review):
    //   quota/disabled  — the UI said so explicitly: believe it at once;
    //   not-offered     — could be a half-rendered menu (it counts as "open" at two items),
    //                     so require two consecutive agreeing observations;
    //   click-not-applied — a routine Playwright/UI transient: never memoize.
    const strikesNeeded = STICKY_AFTER[reason] ?? Infinity;
    tierAvailability.noteUnavailable(mode, reason, { stickyAfter: strikesNeeded, env, slotId: menuSlot.id });
    // The menu itself says the allowance is used up and there is nothing lower to run on. Sending
    // anyway would run the turn on whatever the pill shows — a silent downgrade.
    if (isLast && attempt.disabled && REASONING_MODES.has(mode) && menuReportsLimit(attempt.itemText)) {
      menuSlot.menuFailures = 0;
      throw reasoningLimitError(mode, reasoningLimits.note(mode, attempt.itemText, { env }), { sent: false });
    }
    if (isLast) break;
    // Why the REQUESTED tier was left — a later hop's reason (Extra High "not-offered" after a
    // Pro "quota") must not overwrite it.
    if (!fallbackReason) fallbackReason = reason;
    before = after;               // next hop compares against what the pill shows now
  }

  const fellBack = effectiveMode !== requestedMode;
  if (verified) {
    menuSlot.menuFailures = 0;
  } else if ((unsupportedTier && !fellBack) || (everyHopUnavailable && !adapterFailure)) {
    // A tier this account cannot select is a caller problem, not a broken adapter. Reset the
    // streak so a run of such requests can never tear the session down.
    menuSlot.menuFailures = 0;
    console.log(`[ui-adapter] "${targetLevel}" is not selectable on this account — not counting as degradation`);
  } else if (stranded || startedAt.level !== targetLevel) {
    // A real switch attempt that did NOT verify (menu didn't open / item click missed /
    // pill unchanged) counts toward degradation regardless of which step failed. Counted
    // ONCE per call, not once per tier in the chain — a downgrade must not double-charge
    // the streak that triggers a session reset.
    menuSlot.menuFailures++;
    if (menuSlot.menuFailures >= 2) {
      degrade(`intelligence switch unverified ${menuSlot.menuFailures}x in a row`);
      menuSlot.menuFailures = 0;
    }
  }
  if (adapterFailure) {
    // The menu itself is broken — that says nothing about tier availability, and a stale
    // memo would keep downgrading Pro requests long after the UI recovered.
    tierAvailability.markAvailable(effectiveMode, { slotId: menuSlot.id });
  }

  // appliedMode reflects what's REALLY active. Prefer the post-click pill read; if that
  // failed, trust the click (target) when we clicked, else fall back to the pre-click level
  // (UI unchanged) and only as a last resort 'instant'. Every level the UI shows is mapped
  // since 2026-07-27, so the `|| 'extended'` below is now only a guard against a level name
  // we have never seen — not the routine downgrade of a top tier it used to be. Never
  // falsely claim 'instant' on a read miss.
  let appliedMode;
  if (after.level) {
    appliedMode = LEVEL_TO_MODE[after.level] || 'extended';
  } else if (clicked) {
    appliedMode = effectiveMode;
  } else if (startedAt.level) {
    appliedMode = LEVEL_TO_MODE[startedAt.level] || 'extended';
  } else {
    appliedMode = 'instant';
  }

  if (after.level && after.level !== targetLevel) {
    console.log(`[ui-adapter] NOTE: requested ${requestedMode}→${targetLevel}, pill shows ${after.level} (applied=${appliedMode})`);
  } else if (!after.level) {
    console.log('[ui-adapter] WARN: could not read pill after set — falling back to click flag');
  }

  // Non-null only when the requested tier was NOT the one applied. `reason` is our own
  // observation, not ChatGPT's wording: quota / disabled / not-offered / click-not-applied /
  // cooldown:<earlier reason>.
  let fallback = null;
  if (fellBack) {
    fallback = { from: requestedMode, to: effectiveMode, reason: fallbackReason || 'unavailable', verified };
    // Counted only when the downgrade actually took effect — the metric means "requests
    // SERVED one tier down", and a failed downgrade is already visible as thinking_verified
    // false plus the degradation counter (Codex review).
    if (verified) tierAvailability.recordFallback(requestedMode, effectiveMode);
    console.log(`[ui-adapter] TIER FALLBACK ${requestedMode} → ${effectiveMode} (${fallback.reason}, verified=${verified})`);
  }

  // Before submit, so no prompt is sent twice: a retry of the whole request is safe here.
  if (stranded && !verified) {
    const err = new Error(`Intelligence slider left on an unrequested position ("${after.pillText || '?'}") after a failed walk — turn not sent`);
    err.code = 'server_error';
    throw err;
  }

  return {
    applied: appliedMode !== 'instant',
    mode: appliedMode,
    // "High effort" means the strong tiers, not literally `extended` — leaving this as an
    // equality check would report effort:false for Extra High and Pro, i.e. the two highest
    // settings the product has.
    effort: HIGH_EFFORT_MODES.has(appliedMode),
    requested: requestedMode,
    // Refers to `mode` (what we ended up aiming at), not to `requested`: after a downgrade,
    // verified:true means "Extra High really is active" and `fallback` carries the deviation.
    verified,
    // Unambiguous answer to "did we get the tier I asked for?" — `verified` alone said yes
    // after a successful downgrade, which a client could read as "Pro confirmed".
    requestedVerified: verified && !fellBack,
    // True when the menu rendered but this account cannot select the REQUESTED tier. Lets a
    // caller tell "your account cannot do Pro" apart from "the adapter failed to switch",
    // which `verified: false` alone cannot express.
    unsupported: unsupportedTier,
    fallback,
  };
}

// Web search UI automation REMOVED 2026-07-10: GPT-5.6 auto-searches the web whenever a
// question needs fresh data (verified live), so forcing the search token via the "+" panel
// became redundant. The `web_search` API field is accepted-and-ignored at the routes layer.
// History (removed code: openToolsMenu / setWebSearch / token arming) — see git a45ead3.

// Helper: combine primary + references into a single setInputFiles call.
// IMPORTANT: ChatGPT's <input type="file"> is "replace-only" — every setInputFiles
// REPLACES the file set, not append. So primary + refs must go in ONE call.
// Returns the number of files for which upload was confirmed (0 if none).
async function uploadPrimaryAndRefs(p, primary, references) {
  const list = [];
  if (primary) list.push(primary);
  if (references && references.length > 0) {
    references.forEach((ref, i) => {
      list.push({
        buffer: ref.buffer,
        mimeType: ref.mimeType || 'image/png',
        filename: ref.filename || `reference_${i}.png`,
      });
    });
  }
  if (list.length === 0) return 0;
  const confirmed = await uploadImage(p, list);
  return confirmed;
}

function appendAspectRatioHint(prompt, aspectRatio) {
  if (!aspectRatio) return prompt;
  const valid = /^\d+:\d+$/.test(aspectRatio);
  if (!valid) return prompt;
  // ChatGPT does not have a native aspect-ratio control in image mode;
  // appending a hint is the only reliable way.
  return `${prompt}\n\nAspect ratio: ${aspectRatio}.`;
}

// Capability probe: check which Image 2.0 toggles are visible in current UI.
// Used by /v1/images/capabilities — does NOT click anything.
async function probeCapabilities(options = {}) {
  const slot = adoptJob(options);
  let p;
  try {
    p = await getPage(slot);
  } catch {
    return { thinking: false, web_search: false, reference_images: false, error: 'no-session' };
  }
  await dismissModals(p);
  return await p.evaluate((anyLevelSrc) => {
    const ANY = new RegExp(anyLevelSrc, 'i');
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
    const has = (rxList) => buttons.some((b) => {
      const label = norm(b.getAttribute('aria-label') || b.textContent || '');
      return rxList.some((rx) => new RegExp(rx, 'i').test(label));
    });
    // Intelligence control present if a composer pill shows any level (Instant/Medium/High/
    // Очень высокий/Pro расширенный) — the new flat "Интеллект" dropdown trigger.
    const thinkingMode = buttons.some((b) => {
      const t = norm(b.innerText || b.textContent || b.getAttribute('aria-label') || '');
      return t.length <= 40 && ANY.test(t);
    });
    return {
      thinking: thinkingMode,
      thinking_mode: thinkingMode,
      // Forced web search REMOVED 2026-07-10 (GPT-5.6 auto-searches on its own) — the API
      // accepts-and-ignores the web_search field, so capabilities always reports false.
      web_search: false,
      reference_images: !!document.querySelector('input[type="file"]'),
    };
  }, ANY_LEVEL_PILL.source).catch(() => ({ thinking: false, web_search: false, reference_images: false, error: 'probe-failed' }));
}

// ==== Core generate / edit ====

// Destructive work (context rebuild, auto-login, hard reset) runs only when the pool
// has no job in a slot. Routes install the hooks after the pool exists. A caller that
// already holds the pool exclusive (warm-up, the maintenance functions themselves)
// passes { exclusive: true } and the work runs inline — requesting maintenance from
// inside an exclusive would deadlock.
let poolHooks = null;

function setPoolHooks(hooks) {
  poolHooks = hooks || null;
}

function getPoolHooks() {
  return poolHooks;
}

function requestMaintenanceNoAwait(name, fn, sinceEpoch) {
  if (!poolHooks || typeof poolHooks.requestMaintenance !== 'function') {
    const err = new Error('pool hooks not set');
    err.code = 'server_error';
    throw err;
  }
  const pending = poolHooks.requestMaintenance(name, fn, { sinceEpoch });
  Promise.resolve(pending).catch((err) => {
    console.log(`[chatgpt] maintenance ${name} failed: ${err && err.message ? err.message : err}`);
  });
}

// `if (!opts.exclusive)` is the seam the milestone mutation flips. The inline arm
// is only for a caller that already holds the pool.
function runOrDefer(name, fn, slot, opts) {
  if (!opts.exclusive) {
    requestMaintenanceNoAwait(name, fn, slot.epoch);
    const err = new Error(opts.message);
    err.code = opts.code;
    err.retryAfterMaintenance = true;
    throw err;
  }
  return fn();
}

function ensureLoggedIn(slot = getSlot(0), opts = {}) {
  return _ensureLoggedIn(slot, opts);
}

// Consecutive inconclusive session checks on the REQUEST path. An unreachable
// /api/auth/session is not evidence of a logout, and re-logging-in is destructive
// (autoLogin → clearSession wipes the cookies), so we refuse to serve but keep the
// session — until it stays unverifiable, which is itself a symptom worth acting on.
let consecutiveUnknownChecks = 0;

// Non-destructive context rebuilds are rate-limited: a session that stays unverifiable
// keeps qualifying for one, and rebuilding the browser per request would be a spin loop.
const CONTEXT_RESET_COOLDOWN_MS = safePositiveInt(process.env.CONTEXT_RESET_COOLDOWN_SEC, 60) * 1000;
const SESSION_SAVE_DEADLINE_MS = safePositiveInt(process.env.SESSION_SAVE_DEADLINE_MS, 5000);
let lastContextResetAt = 0;

async function _ensureLoggedIn(slot, opts) {
  // The watchdog and a request must never drive the page at the same time. The watchdog
  // skips its tick while work is queued, but that check happens before its own await, so
  // a request arriving right after it would still overlap — wait out an in-flight probe
  // before touching the page (Codex review). Capped: a request must never be able to hang
  // on a background timer.
  if (sessionProbeInFlight) {
    const watchedProbe = sessionProbeInFlight;
    const watchedPage = sessionProbePage;
    const lease = await raceDeadline(watchedProbe.catch(() => {}), SESSION_LEASE_WAIT_MS);
    if (lease === PROBE_DEADLINE) {
      // The watchdog is still holding a page that will not answer. Don't start working on
      // it — discard it (which also unblocks the watchdog's own pending call) and rebuild.
      console.log('[chatgpt] watchdog probe did not release the page within the lease budget — discarding it');
      if (sessionProbeInFlight === watchedProbe) {
        markSessionDegraded('session probe lease timeout', slotOf(watchedPage));
        closeWedgedPage(watchedPage);
        sessionProbeInFlight = null;
        sessionProbePage = null;
      }
    }
  }

  let p = await getPage(slot);
  await dismissModals(p);
  const probed = await probeSessionWithRecovery(p, { consecutiveUnknown: consecutiveUnknownChecks });
  const state = probed.state;
  p = probed.page;
  if (p) bindPage(slot, p);
  if (state === 'in') {
    if (probed.renavigated) {
      // The rebuild we just did IS the recovery any pending reset was asking for, and the
      // page it would destroy is the freshly verified one. Leaving the flag set makes the
      // next operation throw away a known-good page for nothing (Codex review) — and a
      // probe deadline sets it on exactly the path that lands us here.
      consumePendingReset(slot, 'session recovered by re-navigation');
    }
    consecutiveUnknownChecks = 0;
    // A confirmed live session means whatever the last login attempt did, we are fine now
    // (it may have failed *after* actually authenticating, or a human fixed it via /login).
    // Leaving a stale cooldown in place would suppress a genuinely needed re-login later.
    loginThrottle.recordSuccess();
    await maybeDisableMemory(p);
    return p;
  }
  if (state === 'unknown') consecutiveUnknownChecks++;
  const action = decideSessionAction({
    state,
    consecutiveUnknown: consecutiveUnknownChecks,
    escalateAt: SESSION_UNKNOWN_ESCALATE,
  });
  if (action === 'refuse') {
    // Fail closed WITHOUT destroying anything: refuse the request (typed, retryable) and
    // leave the cookies alone.
    const e = new Error(
      `session state could not be verified (${consecutiveUnknownChecks}/${SESSION_UNKNOWN_ESCALATE} inconclusive checks) — ` +
        'not serving on an unverified session; cookies left intact',
    );
    e.code = 'login_failed';
    throw e;
  }
  if (action === 'reset') {
    // A streak of inconclusive checks is a symptom worth acting on, but it is NOT evidence
    // of a logout — so the strongest thing it may justify is a non-destructive context
    // rebuild: hardResetBrowser() relaunches from session.json rather than clearing it.
    // Escalating to autoLogin here (the pre-2.10.2 behaviour) wiped a live session and then
    // could not log back in, because a clean login is what Turnstile blocks.
    //
    // Rate-limited: a permanently unverifiable session keeps satisfying this branch, and
    // rebuilding the whole browser on every request would be a spin loop (Codex review).
    // Between rebuilds we refuse cheaply — the alert is what brings a human.
    const now = Date.now();
    if (!shouldRebuildContext({ lastResetAt: lastContextResetAt, now, cooldownMs: CONTEXT_RESET_COOLDOWN_MS })) {
      const e = new Error(
        'session still unverifiable after a browser-context rebuild ' +
          `${Math.round((now - lastContextResetAt) / 1000)}s ago — ` +
          'not serving on an unverified session; cookies left intact',
      );
      e.code = 'login_failed';
      throw e;
    }
    console.log(
      `[chatgpt] ${consecutiveUnknownChecks} inconclusive session checks in a row — ` +
        'rebuilding the browser context (cookies are NOT cleared)',
    );
    lastContextResetAt = now;
    if (opts.exclusive) {
      await rebuildContextMaintenance(slot);
      return getPage(slot);
    }
    return runOrDefer('context-rebuild', () => rebuildContextMaintenance(slot), slot, {
      exclusive: false,
      code: 'login_failed',
      message: 'session unverifiable — rebuilding the browser context',
    });
  }

  // Checked HERE and not earlier: without credentials there is no auto-login to fall back
  // on, but the non-destructive paths above (refuse / context rebuild) are still the right
  // behaviour for a `/login`-managed session. Throwing before them left the streak frozen
  // at 0, so every request paid for a fresh re-navigation and the rebuild never ran.
  // A missing email or a login cooldown throws WITHOUT a retry marker: nothing was requested.
  if (!process.env.CHATGPT_EMAIL || !process.env.CHATGPT_PASSWORD) {
    const e = new Error('Not logged in. Set CHATGPT_EMAIL and CHATGPT_PASSWORD for auto-login.');
    e.code = 'login_failed';
    throw e;
  }
  const blockedFor = loginThrottle.blockedForMs();
  if (blockedFor > 0) {
    const prev = loginThrottle.lastError();
    const reason = prev ? prev.message : 'previous auto-login failed';
    const e = new Error(
      `auto-login on cooldown for ${Math.ceil(blockedFor / 1000)}s after a failed attempt — ${reason}`,
    );
    e.code = 'login_failed';
    if (prev && prev.loginBlocker) e.loginBlocker = prev.loginBlocker;
    if (prev && prev.loginStep) e.loginStep = prev.loginStep;
    if (prev && prev.modelMessage) e.modelMessage = prev.modelMessage;
    throw e;
  }
  consecutiveUnknownChecks = 0;
  if (opts.exclusive) {
    await autoLoginMaintenance(slot, state);
    return getPage(slot);
  }
  return runOrDefer('auto-login', () => autoLoginMaintenance(slot, state), slot, {
    exclusive: false,
    code: 'login_failed',
    message: `session check returned "${state}" — auto-login requested`,
  });
}

async function rebuildContextMaintenance(slot) {
  try {
    // Persist whatever the live context has before tearing it down: hardResetBrowser()
    // reloads the last session.json snapshot, so cookies refreshed since the previous save
    // would otherwise be silently rolled back (Codex review). Best-effort and bounded — a
    // failed save must not block the recovery it is protecting.
    await raceDeadline(saveSession().catch(() => {}), SESSION_SAVE_DEADLINE_MS);
    await hardResetBrowser().catch((e) => console.log('[chatgpt] context rebuild failed:', e.message));
    const rebuilt = await getPage(slot);
    await dismissModals(rebuilt);
    const after = await probeSessionState(rebuilt);
    sessionHealth.recordProbe(after, 'context_reset');
    if (after === 'in') {
      consumePendingReset(slot, 'browser context rebuilt and session confirmed');
      consecutiveUnknownChecks = 0;
      loginThrottle.recordSuccess();
      await maybeDisableMemory(rebuilt);
      return rebuilt;
    }
    if (after === 'unknown') {
      // Still unverifiable after a full rebuild. Refuse (typed, retryable) and let
      // GptWebGatewayLoginFailed bring a human — better than destroying working cookies.
      // The streak is deliberately NOT cleared: zeroing it here would make the next request
      // look like a fresh series and pay for another re-navigation, then another rebuild.
      const e = new Error(
        'session still unverifiable after a full browser-context rebuild — ' +
          'not serving on an unverified session; cookies left intact',
      );
      e.code = 'login_failed';
      throw e;
    }
    // 'out' — confirmed logged out. The destructive login stays inside this maintenance.
    return await autoLoginMaintenance(slot, 'out');
  } finally {
    resetAllSlotPages();
  }
}

async function autoLoginMaintenance(slot, state) {
  if (!process.env.CHATGPT_EMAIL || !process.env.CHATGPT_PASSWORD) {
    const e = new Error('Not logged in. Set CHATGPT_EMAIL and CHATGPT_PASSWORD for auto-login.');
    e.code = 'login_failed';
    throw e;
  }
  const blockedFor = loginThrottle.blockedForMs();
  if (blockedFor > 0) {
    const prev = loginThrottle.lastError();
    const reason = prev ? prev.message : 'previous auto-login failed';
    const e = new Error(
      `auto-login on cooldown for ${Math.ceil(blockedFor / 1000)}s after a failed attempt — ${reason}`,
    );
    e.code = 'login_failed';
    throw e;
  }
  console.log(`[chatgpt] Session check returned "${state}" — triggering auto-login...`);
  // From here on the old session is being destroyed (autoLogin → clearSession), so the
  // gauge must drop immediately and without hysteresis.
  sessionHealth.invalidate(`relogin:${state}`);
  let recordedLoginError = null;
  try {
    resetPage(slot);
    const ctx = await getContext();
    await autoLogin(ctx);
    const fresh = await getPage(slot);
    // Authoritative post-login check: autoLogin() declares success on a visible textarea,
    // which is the same false-positive class we fixed in isLoggedIn.
    const after = await probeSessionState(fresh);
    if (after !== 'in') {
      const e = new Error(`auto-login completed but session is still not authenticated (check="${after}")`);
      e.code = 'login_failed';
      e.loginBlocker = 'unknown';
      recordLoginFailure('unknown');
      loginThrottle.recordFailure(e);
      sessionHealth.invalidate(`post_login:${after}`);
      e.loginRecorded = true;
      recordedLoginError = e;
      throw e;
    }
    sessionHealth.recordProbe(after, 'post_login');
    loginThrottle.recordSuccess();
    await maybeDisableMemory(fresh);
    return fresh;
  } catch (e) {
    if (e && e === recordedLoginError && e.loginRecorded) throw e;
    const err = new Error(`auto-login failed: ${e.message}`);
    err.code = 'login_failed';
    err.loginBlocker = e.loginBlocker || 'unknown';
    err.loginStep = e.loginStep;
    if (e.modelMessage) err.modelMessage = e.modelMessage;
    err.cause = e;
    recordLoginFailure(err.loginBlocker);
    loginThrottle.recordFailure(err);
    sessionHealth.invalidate(`login_failed:${err.loginBlocker}`);
    throw err;
  } finally {
    resetAllSlotPages();
  }
}

// ==== Traffic-independent session watchdog ====
// The failure this closes: pod Running, /health + /health/live 200, blackbox probe green,
// and the session dead for 34 h because nothing checks it unless a request arrives.
//
// Safety rules (it must never become the thing that breaks the session):
//   - never navigates, clicks or clears cookies — a single GET /api/auth/session issued
//     from the page that is already open, i.e. exactly what the browser does anyway;
//   - skips while a job is queued/running, so it cannot interleave with an operation;
//   - skips while a login is in flight (ensureLoggedIn single-flight guard);
//   - skips when real traffic already proved the session valid within the interval;
//   - never triggers auto-login itself. It only reports; recovery stays on the request
//     path (and on the owner, for a session that needs a manual /login).
//
// Acquire the pool exclusive synchronously after the idle check, before probing.
// Publish the pending acquisition and probe as one lease; legacy callers of
// _ensureLoggedIn also wait on it and discard only its page if the lease expires.
let watchdogTimer = null;
let sessionProbeInFlight = null;
let sessionProbePage = null;

async function checkSessionOnce({ force = false } = {}) {
  if (sessionProbeInFlight) {
    // Single-flight: a slow tick must not stack up behind the next one.
    sessionHealth.recordSkip('probe_in_flight');
    return 'skipped';
  }
  const hooks = poolHooks;
  const hasExclusive = hooks && typeof hooks.acquireExclusive === 'function';
  if ((!force || hasExclusive) && !poolIsIdle()) {
    sessionHealth.recordSkip('queue_busy');
    return 'skipped';
  }
  if (getSlot(0).pendingReset && getSlot(0).pendingReset !== 'recycle') {
    // The page is already known-suspect and is about to be rebuilt by the next operation;
    // probing it would only risk another hung call (Codex review).
    sessionHealth.recordSkip('reset_pending');
    return 'skipped';
  }
  if (!force && sessionHealth.isFreshlyValid(SESSION_WATCHDOG_INTERVAL_MS)) {
    sessionHealth.recordSkip('recent_traffic');
    return 'skipped';
  }
  const p = getSlot(0).page;
  if (!p || (p.isClosed && p.isClosed())) {
    // No page = nothing to ask. Deliberately does NOT open one: booting a browser from a
    // timer could race the request path. Stays 'unknown', which keeps the gauge at its
    // last value and ages session_check_age_seconds.
    sessionHealth.recordProbe('unknown', 'no_page');
    return 'unknown';
  }
  // Fewer attempts than the request path: this is a background poll, and the request path
  // may be waiting on this exact promise.
  sessionProbePage = p;
  // Publish the lease before acquisition can settle, so another tick cannot queue
  // a second exclusive. There is no await between the idle check and acquisition.
  const probe = (async () => {
    let release;
    try {
      if (hasExclusive) release = await hooks.acquireExclusive('watchdog');
      return await probeSessionState(p, { attempts: Math.min(2, SESSION_PROBE_ATTEMPTS) });
    } finally {
      if (typeof release === 'function') release();
    }
  })();
  sessionProbeInFlight = probe;
  let state = 'unknown';
  try {
    state = await probe;
  } catch (e) {
    console.log('[session-watchdog] probe error:', e.message);
    state = 'unknown';
  } finally {
    if (sessionProbeInFlight === probe) {
      sessionProbeInFlight = null;
      sessionProbePage = null;
    }
  }
  sessionHealth.recordProbe(state, 'watchdog');
  if (state !== 'in') {
    console.log(`[session-watchdog] session check = ${state} (gauge session_valid=${sessionHealth.snapshot().session_valid})`);
  }
  return state;
}

function startSessionWatchdog() {
  if (!SESSION_WATCHDOG_ENABLED || watchdogTimer) return null;
  watchdogTimer = setInterval(() => {
    checkSessionOnce().catch((e) => console.log('[session-watchdog] tick failed:', e.message));
  }, SESSION_WATCHDOG_INTERVAL_MS);
  // Don't hold the event loop open (tests, CLI entry points).
  if (watchdogTimer.unref) watchdogTimer.unref();
  console.log(`[session-watchdog] enabled — every ${Math.round(SESSION_WATCHDOG_INTERVAL_MS / 1000)}s`);
  return watchdogTimer;
}

function stopSessionWatchdog() {
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = null;
}

// Proactive session warm-up, called once at boot (see server.js). Establishes/validates the
// ChatGPT session BEFORE any traffic arrives instead of lazily on the first request — so a
// fresh pod (or one whose session.json expired while it was down) re-logs-in immediately
// rather than failing the first caller. Best-effort: any failure is logged and swallowed;
// the normal per-request ensureLoggedIn still runs as the safety net.
function poolIsIdle() {
  if (!poolHooks || typeof poolHooks.status !== 'function') {
    return liveness.snapshot().queue_size === 0;
  }
  const status = poolHooks.status();
  const maintenance = status.maintenance || {};
  const pending = maintenance.pending || [];
  return status.running === 0 && status.waiting === 0 && !maintenance.active && pending.length === 0;
}

async function ensureSessionReady() {
  const run = async () => {
    const slot = getSlot(0);
    const p = await ensureLoggedIn(slot, { exclusive: true });
    const state = await probeSessionState(p);
    sessionHealth.recordProbe(state, 'startup');
    console.log(`[startup] session ready — state=${state}`);
    return state === 'in';
  };
  let release = null;
  try {
    if (poolHooks && typeof poolHooks.acquireExclusive === 'function') {
      release = await poolHooks.acquireExclusive('startup');
    }
    return await run();
  } catch (e) {
    // A failed warm-up used to leave zero externally visible trace — the gauge now shows it.
    sessionHealth.recordProbe('out', 'startup_failed');
    console.log('[startup] session warm-up failed (will retry on first request):', e.message);
    if (e.loginBlocker && e.loginBlocker !== 'unknown') {
      console.log(`[startup] login blocker = ${e.loginBlocker} — manual /login may be required`);
    }
    return false;
  } finally {
    if (typeof release === 'function') release();
  }
}

// One attempt per process — the setting persists server-side on the account, so
// repeating it per request would only add noise (and extra unofficial API calls).
let memoryDisableAttempted = false;

async function maybeDisableMemory(p) {
  if (!DISABLE_CHATGPT_MEMORY || memoryDisableAttempted) return;
  memoryDisableAttempted = true;
  try {
    const results = await p.evaluate(async (features) => {
      const out = [];
      let token = null;
      try {
        const r = await fetch('/api/auth/session', { credentials: 'include' });
        if (r.ok) token = (((await r.json()) || {}).accessToken) || null;
      } catch {}
      const headers = token ? { Authorization: 'Bearer ' + token } : {};
      for (const feature of features) {
        try {
          const url = `/backend-api/settings/account_user_setting?feature=${encodeURIComponent(feature)}&value=false`;
          const resp = await fetch(url, { method: 'PATCH', headers, credentials: 'include' });
          out.push({ feature, ok: resp.ok, status: resp.status });
        } catch (e) {
          out.push({ feature, ok: false, error: String((e && e.message) || e) });
        }
      }
      return out;
    }, MEMORY_DISABLE_FEATURES);
    const failed = results.filter((r) => !r.ok);
    console.log(`[memory] disable ChatGPT memory (best-effort): ${JSON.stringify(results)}`);
    if (failed.length) {
      console.log('[memory] some settings PATCHes failed — account memory may still be active. '
        + 'Best-effort feature: the endpoint/feature names are unofficial and may have changed.');
    }
  } catch (e) {
    console.log('[memory] disable attempt failed (best-effort, continuing):', e.message);
  }
}

// options: { thinking/thinkingMode, aspectRatio, quality, references: [{buffer,mimeType,filename}], reuseChat }
// Returns { url, b64_json, contentType, applied: { thinking, references_attached } }
async function generateImage(prompt, options = {}) {
  const slot = adoptJob(options);
  await maybeRecoverSession(slot);
  let p = await ensureLoggedIn(slot);

  if (!options.reuseChat) await ensureNewChat(p);
  else await composerPreflight(p); // reuseChat skips ensureNewChat — overlays still must die

  const isFirstTurn = !options.reuseChat;

  // Thinking level BEFORE upload (Codex plan-review): if the pill flow degrades and forces
  // a session recovery, no uploaded attachments are lost — they aren't there yet.
  const thinkingMode = normalizeThinkingMode(options.thinkingMode ?? options.thinking);
  // setThinkingMode reports the REAL applied state so the API can't lie in `applied`.
  const thinkingState = await setThinkingMode(p, thinkingMode);

  let referencesAttached = 0;
  if (isFirstTurn && options.references && options.references.length > 0) {
    // Bug #6 (Opus): use confirmed count, not requested count.
    // If preview never showed, treat as 0 attached — applied won't lie.
    referencesAttached = await uploadPrimaryAndRefs(p, null, options.references);
  }

  const qualityHint = options.quality ? `\n\nQuality: ${options.quality}.` : '';
  const finalPrompt = appendAspectRatioHint(`Generate an image: ${prompt}${qualityHint}`, options.aspectRatio);
  const beforeState = await captureConversationState(p);
  const preserveAttachments = isFirstTurn && referencesAttached > 0;
  let echo = preserveAttachments ? await buildUploadEcho(p, options.references) : null;
  if (typeof options.beforeSubmit === 'function') await options.beforeSubmit();
  await typeAndSubmit(p, finalPrompt, preserveAttachments, null, null, null, { thinkingMode: thinkingState.mode, image: true });
  echo = await snapshotSentImages(p, beforeState, echo);
  const result = await waitAndExtractImage(p, beforeState, {
    prompt,
    thinkingMode: thinkingState.mode || thinkingMode,
    refs: referencesAttached,
    echo,
  });
  if (thinkingState.verified) markHealthyCompletion(slot);
  return {
    ...result,
    applied: {
      thinking: thinkingState.mode !== 'instant',
      thinking_mode: thinkingState.mode || 'instant',
      thinking_verified: !!thinkingState.verified,
      requested_verified: !!thinkingState.requestedVerified,
      thinking_fallback: thinkingState.fallback || null,
      references_attached: referencesAttached,
      ab_variants: result.ab_variants || 0,
      ab_selected_index: result.ab_selected_index || null,
    },
  };
}

async function editImage(prompt, imageInput, options = {}) {
  const slot = adoptJob(options);
  await maybeRecoverSession(slot);
  let p = await ensureLoggedIn(slot);

  if (!options.reuseChat) await ensureNewChat(p);
  else await composerPreflight(p);

  // Thinking level BEFORE upload — a pill-flow recovery must not cost uploaded files.
  const thinkingMode = normalizeThinkingMode(options.thinkingMode ?? options.thinking);
  const thinkingState = await setThinkingMode(p, thinkingMode);

  // Single setInputFiles for primary + references — appending would REPLACE the file set
  console.log('Uploading image (+ references if any)...');
  const refs = options.references || [];
  const totalFilesConfirmed = await uploadPrimaryAndRefs(p, imageInput, refs);
  // Primary is REQUIRED for an edit. If no chips at all are visible after retries,
  // ChatGPT would otherwise generate a brand-new image from prompt text only —
  // surface as a retryable error instead of silently lying with a mismatched result.
  if (imageInput && totalFilesConfirmed === 0) {
    // Grab the visible UI error (broken upload composer shows a toast/banner) BEFORE
    // cleaning up — its text tells the API client exactly what ChatGPT displayed.
    const uiError = await readUiErrorBanner(p);
    await removePendingAttachments(p).catch(() => {});
    if (uiError) console.log(`[upload] UI error banner: "${uiError}"`);
    const err = new Error('Image upload to ChatGPT failed: no attachment preview after retries');
    err.code = 'upload_failed';
    if (uiError) err.modelMessage = uiError;
    throw err;
  }
  // confirmed count includes primary; refs_attached = max(0, confirmed - 1)
  const referencesConfirmed = Math.max(0, totalFilesConfirmed - 1);

  const qualityHint = options.quality ? `\n\nQuality: ${options.quality}.` : '';
  const finalPrompt = appendAspectRatioHint(`Edit this image: ${prompt}${qualityHint}`, options.aspectRatio);
  const beforeState = await captureConversationState(p);
  let echo = await buildUploadEcho(p, [imageInput, ...refs]);
  if (typeof options.beforeSubmit === 'function') await options.beforeSubmit();
  await typeAndSubmit(p, finalPrompt, true, null, null, null, { thinkingMode: thinkingState.mode, image: true });
  echo = await snapshotSentImages(p, beforeState, echo);
  const result = await waitAndExtractImage(p, beforeState, {
    prompt,
    thinkingMode: thinkingState.mode || thinkingMode,
    refs: referencesConfirmed,
    echo,
  });
  if (thinkingState.verified) markHealthyCompletion(slot);
  return {
    ...result,
    applied: {
      thinking: thinkingState.mode !== 'instant',
      thinking_mode: thinkingState.mode || 'instant',
      thinking_verified: !!thinkingState.verified,
      requested_verified: !!thinkingState.requestedVerified,
      thinking_fallback: thinkingState.fallback || null,
      references_attached: referencesConfirmed,
      ab_variants: result.ab_variants || 0,
      ab_selected_index: result.ab_selected_index || null,
    },
  };
}

async function completeText(prompt, options = {}) {
  const slot = adoptJob(options);
  // Page-load failures on chatgpt.com tend to come in bursts (CF challenge,
  // empty SPA boot, transient 5xx from OpenAI). One in-process retry leaves a
  // visible failure rate on the caller; multiple attempts with a fresh page each
  // time keep the public success ratio close to UI reality. A second consecutive
  // page_load_failed escalates to a full browser-context rebuild (see catch block).
  const maxAttempts = CHATGPT_TEXT_RETRY_ATTEMPTS;
  // Routes supply the same object on a pool restart, even on another slot.
  const stallRetryState = options.stallRetryState || { used: 0 };
  // The request budget for the empty-turn retry counts from when the route accepted the request.
  const requestStartedAt = Number.isFinite(options.requestStartedAt) ? options.requestStartedAt : Date.now();
  const requestDeadline = requestStartedAt + CHAT_REQUEST_BUDGET_MS;
  // Set while the empty-turn resend runs: its wait is capped by the request deadline. Kept in
  // the per-job state so a pool restart (retryAfterMaintenance) resumes the resend under the
  // same deadline instead of a fresh full window (Codex review).
  let retryDeadlineAt = Number.isFinite(stallRetryState.emptyTurnDeadlineAt) ? stallRetryState.emptyTurnDeadlineAt : null;
  let lastError;
  let pageLoadFailures = 0;
  // Streaming guard: once onDelta has fired, bytes of THIS attempt's answer are already
  // on the client's wire. A retry would start a different answer that can never be
  // reconciled with the streamed prefix — so after the first delta, failures are final.
  let anyDeltaEmitted = false;
  const onDelta = options.onDelta
    ? (fullText) => { anyDeltaEmitted = true; options.onDelta(fullText); }
    : undefined;
  // Input time across ALL attempts — a retried turn already spent it once.
  let inputSpentMs = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Becomes true once THIS attempt has actually sent the prompt. A logout/navigation error
    // AFTER submit must not retry — a fresh chat would re-send the same prompt (duplicate
    // generation / side effects). Before submit, retrying is safe.
    let submitted = false;
    try {
      // Prep is INSIDE the try — ensureNewChat/setThinkingMode can also die on a broken
      // page, and those failures must ride the same retry/hard-reset machinery.
      await maybeRecoverSession(slot);
      const p = await ensureLoggedIn(slot);

      if (options.conversationId) await openConversation(p, options.conversationId);
      else if (!options.reuseChat || attempt > 0 || stallRetryState.used > 0
        || (stallRetryState.emptyTurnUsed || 0) > 0) await ensureNewChat(p);
      else await composerPreflight(p);

      const requestedMode = normalizeThinkingMode(options.thinkingMode ?? options.thinking);
      // The last empty-turn resend runs in instant mode (no reasoning phase to end up alone).
      const instantResend = (stallRetryState.emptyTurnUsed || 0) > EMPTY_TURN_RETRIES;
      const thinkingMode = instantResend ? 'instant' : requestedMode;
      const thinkingState = await setThinkingMode(p, thinkingMode);
      // The instant resend exists for its mode: if the composer did not switch, do not send a
      // third turn in the mode that just came back empty twice.
      if (instantResend && thinkingState.mode !== 'instant') {
        const notInstant = new Error(`ChatGPT ended the turn without an answer; the instant resend was not sent: the composer stayed on ${thinkingState.mode}`);
        notInstant.code = 'empty_turn';
        notInstant.resendNotSent = true;
        throw notInstant;
      }

      const beforeState = await captureTextState(p);
      // Prime BEFORE opening the capture, and the order is load-bearing twice over.
      //
      // (a) `page.on('load')` covers real document navigations, but ChatGPT is an SPA and a
      //     client-side route change fires no 'load' — so a turn could start on a main world
      //     Node has never touched, leaving every chunk stranded in the page buffer (agy).
      // (b) Draining AFTER `beginBackendCapture()` would feed the previous navigation's
      //     leftover chunks into the NEW capture: those stream ids predate it but are not in
      //     `staleStreams`, so the first one would win `boundStream` and the real answer would
      //     then be ignored as belonging to a different stream (Codex). Draining first lets
      //     them land while `currentCapture` is still null, which is exactly what marks them
      //     stale.
      await primeMainWorld(p);
      const capture = beginBackendCapture(slot); // null unless READ_VIA_BACKEND_API=1
      if (capture) capture.thinkingMode = thinkingState.mode || thinkingMode;
      // Mark submitted at the confirmed-send instant (inside typeAndSubmit), not just on
      // return — a failure in its trailing settle wait must still count as submitted so we
      // never retry into a duplicate send. The post-call assignment is a backstop.
      const timing = {};
      if (typeof options.beforeSubmit === 'function') await options.beforeSubmit();
      // Preparation and pacing of the resend are not free: re-check the budget at the last moment
      // before anything is sent, and give the client the original empty_turn if it ran out.
      if (retryDeadlineAt !== null && retryDeadlineAt - Date.now() < EMPTY_TURN_SEND_MIN_MS) {
        const late = new Error(`ChatGPT ended the turn without an answer; the resend was not sent: only ${Math.max(0, Math.round((retryDeadlineAt - Date.now()) / 1000))}s of the request budget left after preparing it`);
        late.code = 'empty_turn';
        late.resendNotSent = true;
        throw late;
      }
      try {
        await typeAndSubmit(p, prompt, false, () => { submitted = true; }, timing, capture,
          { thinkingMode: thinkingState.mode || thinkingMode });
      } finally {
        inputSpentMs += timing.inputMs || 0;
      }
      submitted = true;
      // Use the APPLIED mode (what the composer really shows), not the requested one — if the
      // UI stayed on a thinking level the reasoning-placeholder guard must stay armed.
      const result = await waitAndExtractText(p, beforeState, {
        thinkingMode: thinkingState.mode || thinkingMode,
        capture,
        onDelta,
        prompt,      // subtracted from the tier-limit scan: it is rendered on the page too
        inputMs: inputSpentMs, // every attempt's input, not just this one's
        deadlineAt: retryDeadlineAt,
      });
      if (retryDeadlineAt !== null) {
        console.log(`[chatgpt] empty turn retry ${emptyTurnRetryLabel(stallRetryState.emptyTurnUsed || 0)}: answered (${result.text.length} chars, ${Math.round((Date.now() - requestStartedAt) / 1000)}s after the request arrived)`);
      }

      if (thinkingState.verified) markHealthyCompletion(slot);
      // conversation_id sources, best first: backend-api capture → chat URL after the
      // answer → the id the caller asked to continue. May stay null (e.g. the answer
      // finished before the SPA navigated to /c/<id>).
      const conversationId = result.conversationId
        || conversationIdFromUrl(p.url())
        || (options.conversationId ? options.conversationId.toLowerCase() : null);
      // An instant resend is a downgrade the caller did not ask for: report it the way a tier
      // fallback is reported. A caller who asked for instant got what it asked for.
      const instantFallback = instantResend && requestedMode !== 'instant';
      return {
        text: result.text,
        conversation_id: conversationId,
        applied: {
          thinking: thinkingState.mode !== 'instant',
          thinking_mode: thinkingState.mode || 'instant',
          thinking_verified: !!thinkingState.verified,
          requested_verified: !instantFallback && !!thinkingState.requestedVerified,
          thinking_fallback: instantFallback
            ? { from: requestedMode, to: 'instant', reason: 'empty_turn', verified: !!thinkingState.verified }
            : (thinkingState.fallback || null),
        },
      };
    } catch (err) {
      if (err && err.retryAfterMaintenance) throw err;
      lastError = err;
      if (retryDeadlineAt !== null) {
        const label = emptyTurnRetryLabel(stallRetryState.emptyTurnUsed || 0);
        if (err.resendNotSent) console.log(`[chatgpt] empty turn retry ${label}: skipped, ${String(err.message || '').slice(0, 160)}`);
        else console.log(`[chatgpt] empty turn retry ${label}: failed (${err.code || 'error'}): ${String(err.message || '').slice(0, 160)}`);
      }
      // Empty turn (stream COMPLETE, reasoning only, branch frozen): ChatGPT dropped the turn.
      // Resend once in a NEW chat. Safe against a duplicate answer: the abandoned conversation is
      // never read again — the new turn has its own capture, conversation id and poll, and late
      // chunks of the old stream are stale. Not for continuations (a new chat loses their context)
      // and not after streaming started. The resend's wait is capped by the request budget.
      if (err.code === 'empty_turn' && !anyDeltaEmitted && !options.conversationId
          && !err.resendNotSent && (stallRetryState.emptyTurnUsed || 0) < EMPTY_TURN_RETRIES_TOTAL) {
        const leftMs = requestDeadline - Date.now();
        const label = emptyTurnRetryLabel((stallRetryState.emptyTurnUsed || 0) + 1);
        if (leftMs >= EMPTY_TURN_RETRY_MIN_MS) {
          stallRetryState.emptyTurnUsed = (stallRetryState.emptyTurnUsed || 0) + 1;
          retryDeadlineAt = requestDeadline;
          stallRetryState.emptyTurnDeadlineAt = requestDeadline;
          if (typeof options.onAttemptFinished === 'function') options.onAttemptFinished();
          console.log(`[chatgpt] empty turn retry ${label}: resending in a new chat, ${Math.round(leftMs / 1000)}s of the request budget left`);
          attempt -= 1;
          continue;
        }
        console.log(`[chatgpt] empty turn retry ${label}: skipped, ${Math.round(leftMs / 1000)}s of the request budget left, need ${Math.round(EMPTY_TURN_RETRY_MIN_MS / 1000)}s`);
      }
      if (err.stallNoAnswer && !anyDeltaEmitted && !options.conversationId
          && slot.pendingReset !== 'hard' && stallRetryState.used < TEXT_STALL_RETRIES) {
        stallRetryState.used += 1;
        if (typeof options.onAttemptFinished === 'function') options.onAttemptFinished();
        console.log(`[chatgpt] stall with no answer after submit — fresh page, resending once (stall retry ${stallRetryState.used}/${TEXT_STALL_RETRIES})`);
        // This resend has its own budget, including when normal attempts = 1.
        // The next iteration consumes this slot's pending page reset.
        attempt -= 1;
        continue;
      }
      const isPageLoad =
        err.code === 'page_load_failed' || /content failed to load/i.test(err.message || '');
      // Session died MID-turn: ChatGPT redirected to /auth/login while we were driving the
      // composer/menu, so Playwright's execution context vanished under us. "Execution context
      // was destroyed" ALSO fires on benign SPA navigation (/ → /c/<id>).
      const isLogout =
        err.code === 'logged_out' ||
        /execution context was destroyed|because of a navigation/i.test(err.message || '');
      const transient =
        isPageLoad || isLogout || /target page, context or browser has been closed/i.test(err.message || '');
      // Only a genuine page_load_failed (not a normal close race) counts toward the
      // hard-reset escalation: a repeated one means the context's service-worker cache
      // is serving a broken app-shell, so a fresh page in the same context won't help.
      if (isPageLoad) pageLoadFailures++;
      const needsHardReset = isPageLoad && pageLoadFailures >= 2 && TEXT_HARD_RESET_ENABLED;
      const lastAttempt = attempt >= maxAttempts - 1;

      // Once the prompt is submitted, NO transient error is retried — a fresh page + a fresh
      // chat would re-issue the same prompt (duplicate generation / side effects). This
      // subsumes the streaming guard for non-streaming turns. Retries only ever recover
      // PRE-submit failures (login / new-chat / thinking-mode / page load during boot).
      if (!transient || lastAttempt || anyDeltaEmitted || submitted) {
        if (submitted && transient && !lastAttempt && !anyDeltaEmitted) {
          console.log('[chatgpt] transient failure AFTER submit — not retrying (would resubmit the prompt)');
        }
        if (anyDeltaEmitted && transient && !lastAttempt) {
          console.log('[chatgpt] transient failure AFTER streaming started — not retrying (streamed prefix cannot be reconciled)');
        }
        // Giving up — request a hard reset without holding the slot, and rethrow
        // the original error. The prompt was already submitted, or this was the
        // last attempt, so the pool must not retry it as a fresh send.
        if (needsHardReset) {
          requestMaintenanceNoAwait('hard-reset', () => hardResetBrowser(), slot.epoch);
        }
        throw err;
      }

      console.log(`[chatgpt] Text turn failed (${err.code || 'page_load'}) — ${needsHardReset ? 'hard browser reset' : 'fresh page'}, retry ${attempt + 2}/${maxAttempts}...`);
      if (needsHardReset) {
        // Pre-submit: hand the slot back and let the pool run the reset between jobs.
        requestMaintenanceNoAwait('hard-reset', () => hardResetBrowser(), slot.epoch);
        const again = new Error(err.message);
        again.code = err.code || 'page_load_failed';
        again.retryAfterMaintenance = true;
        throw again;
      } else {
        resetPage(slot);
      }
      // Light backoff so we don't slam ChatGPT during a wider outage.
      await new Promise(r => setTimeout(r, 1500 + 1000 * attempt));
    } finally {
      // Stop feeding this turn's accumulator — a late/leaked SSE body from an aborted
      // attempt must never bleed into the next turn's capture.
      endBackendCapture(slot);
    }
  }
  throw lastError;
}

function discardSlotPage(slot) {
  const victim = slot;
  const p = victim.page;
  try {
    if (p && (!p.isClosed || !p.isClosed())) {
      const closed = p.close();
      if (closed && typeof closed.catch === 'function') closed.catch(() => {});
    }
  } catch {}
  if (p) pageToSlot.delete(p);
  victim.page = null;
  victim.pagePromise = null;
  victim.capture = null;
  victim.lastConversationFetch = null;
  victim.completedJobs = 0;
  victim.recycleAfterJob = false;
}

// Called once when a pool job settles, not when it yields to maintenance or
// between stall attempts. Batch image requests are also one job.
function recordSlotJobFinished(slotId) {
  const slot = getSlot(slotId);
  const memoryRecycle = slot.recycleAfterJob;
  slot.recycleAfterJob = false;
  if (!slot.page) return;
  slot.completedJobs += 1;
  if (memoryRecycle && !slot.pendingReset) {
    slot.pendingReset = 'recycle';
    console.log(`[recycle] slot ${slot.id}: memory recycle deferred to the end of the job — fresh page on next job`);
  }
  if (PAGE_RECYCLE_AFTER_JOBS > 0 && slot.completedJobs >= PAGE_RECYCLE_AFTER_JOBS && !slot.pendingReset) {
    slot.pendingReset = 'recycle';
    console.log(`[recycle] slot ${slot.id}: page served ${slot.completedJobs} jobs — fresh page on next job`);
  }
}

// Memory guard, soft level: every slot that has a page gets a fresh one on its next job.
// A stronger pending reset ('page'/'hard') is never downgraded. A slot that is running a
// job only gets recycleAfterJob: maybeRecoverSession runs before EVERY operation, so a
// pendingReset set now would close the tab between two images of the same batch (or two
// attempts of one turn); recordSlotJobFinished turns the flag into the reset at job end.
function markAllSlotsForRecycle(reason, busySlotIds = []) {
  const busy = new Set(busySlotIds);
  let marked = 0;
  for (const slot of slotsById.values()) {
    if (!slot.page || slot.pendingReset) continue;
    if (busy.has(slot.id)) {
      slot.recycleAfterJob = true;
      console.log(`[recycle] slot ${slot.id}: ${reason} — fresh page after the running job`);
    } else {
      slot.pendingReset = 'recycle';
      console.log(`[recycle] slot ${slot.id}: ${reason} — fresh page on next job`);
    }
    marked += 1;
  }
  return marked;
}

// Memory guard, hard level. Runs as pool maintenance (no job holds a slot). The live
// cookies are saved first: hardResetBrowser() relaunches from session.json, and a cookie
// refreshed since the last save would otherwise be rolled back.
async function recycleBrowser() {
  await raceDeadline(saveSession().catch(() => {}), SESSION_SAVE_DEADLINE_MS);
  await hardResetBrowser();
}

function resetPage(slot = getSlot(0)) {
  discardSlotPage(slot);
}

function resetAllSlotPages() {
  for (const slot of slotsById.values()) {
    discardSlotPage(slot);
    slot.pendingReset = null;
    slot.staleStreams = new Set();
  }
}

// Full browser-context rebuild: closes every slot's page, then the browser, so the
// next getContext() relaunches a clean context. Login is preserved — getContext
// reloads session.json and ensureLoggedIn re-triggers auto-login if expired.
async function hardResetBrowser() {
  resetAllSlotPages();
  await closeBrowser().catch(() => {});
}

module.exports = {
  generateImage,
  editImage,
  completeText,
  getPage,
  isLoggedIn,
  probeSessionState,
  probeSessionWithRecovery,
  ensureSessionReady,
  startSessionWatchdog,
  stopSessionWatchdog,
  checkSessionOnce,
  resetPage,
  resetAllSlotPages,
  hardResetBrowser,
  ensureLoggedIn,
  setPoolHooks,
  getPoolHooks,
  getSlot,
  recordSlotJobFinished,
  markAllSlotsForRecycle,
  recycleBrowser,
  probeCapabilities,
  normalizeThinkingMode,
  READ_VIA_BACKEND_API,
  // Test-only: pure page-context predicate (reads the global `document`). Exported so
  // scripts/test-refusal-detect.js can exercise refusal/success detection with a DOM stub.
  // setThinkingMode is exported with its dependency seam so scripts/test-tiers.js can drive
  // the tier-fallback loop (chain walking, cooldown, degradation accounting) without a browser.
  // waitAndExtractImage is exported so scripts/test-refusal-detect.js can assert what a
  // non-success outcome turns INTO (error code + retryability), not just that the DOM
  // predicate spotted it. That half was untested, which is how the 2.10.0 temporal-dead-zone
  // regression shipped: it threw for every refusal, and `node --check` plus the whole suite
  // stayed green. A page double is enough — the throw happens long before any image work.
  _test: {
    LEVEL_MATCH,
    PILL_MODEL_PREFIX,
    beginBackendCapture,
    saveDebugSnapshot,
    maybeRecoverSession,
    fillTimeoutMs,
    typeFallbackTimeoutMs,
    responseBaseBudgetMs,
    CHAT_COMPLETION_TIMEOUT_MS,
    waitAndExtractText,
    typeAndSubmit,
    appendAspectRatioHint,
    imageOutcomePredicate,
    ensureChatMode,
    setThinkingMode,
    applyLevelViaSlider,
    waitAndExtractImage,
    canvasExtractInPage,
    isUploadEcho,
    buildUploadEcho,
    snapshotSentImages,
    IMAGE_RESULT_WAIT_MS,
    menuFailures: () => getSlot(0).menuFailures,
    resetMenuFailures: () => { getSlot(0).menuFailures = 0; },
    acceptSseChunk,
    conversationPollInPage,
    pollConversation,
    backgroundPollBudgetMs,
    composerCoverProbe,
    clickOverlayDismiss,
    dismissBlockingOverlay,
    dismissModals,
    noteConversation: rememberConversation,
    bindPage,
    markHealthyCompletion,
    closeWedgedPage,
    slotOf,
  },
};
