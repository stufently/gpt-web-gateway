// ChatGPT's "unusual activity" anti-abuse notice is a rate limit: 429 + retry_after, and the
// liveness probe must not count it as an infra failure (2026-12-06 incident: three parallel
// streams drew the notice, every turn timed out with 504 and /health/live restarted the pod).
// Run with: docker run --rm -u 1002:1002 -v $PWD:/app -w /app node:24-slim node scripts/test-unusual-activity.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { fixture } = require('./test-stall-diagnostics');
const { detectUnusualActivity, unusualActivityError } = require('../src/unusual-activity');
const { classifyError, shouldRetryKind } = require('../src/metrics');
const { INFRA_ERROR_KINDS } = require('../src/progress');

const NOTICE = 'Our systems have detected unusual activity coming from your system. Please try again later.';

test('detects the notice, skips the prompt echo and a notice already on the page', () => {
  assert.equal(detectUnusualActivity(`prompt\n${NOTICE}`).text, NOTICE);
  assert.ok(detectUnusualActivity('Our systems have detected unusual activity coming from your system. Please'));
  assert.ok(detectUnusualActivity('Наши системы обнаружили необычную активность с вашего устройства.'));
  assert.equal(detectUnusualActivity('an ordinary answer about activity'), null);
  assert.equal(detectUnusualActivity(`hi\n${NOTICE}`, { prompt: `hi\n${NOTICE}` }), null, 'prompt echo');
  assert.ok(detectUnusualActivity(`explain this: ${NOTICE}\n${NOTICE}`, { prompt: `explain this: ${NOTICE}` }),
    'a quoting prompt does not hide a real notice');
  assert.equal(detectUnusualActivity(`old\n${NOTICE}`, { seen: `old\n${NOTICE}` }), null);
});

test('the error is a non-infra rate_limit', () => {
  const err = unusualActivityError(NOTICE);
  const kind = classifyError(err.message, err.code);
  assert.equal(kind, 'rate_limit');
  assert.equal(classifyError(err.message), 'rate_limit', 'message alone must classify too');
  assert.match(err.message, /rate limit/, 'handleRateLimitError arms the cooldown on this phrase');
  assert.equal(INFRA_ERROR_KINDS.has(kind), false);
  assert.equal(shouldRetryKind(kind), false);
  assert.equal(err.modelMessage, NOTICE);
});

// ---- Image predicate (runs in the page; here over a DOM stub) ------------------------
function withDocument({ bodyText, userTurns = [] }, fn) {
  global.document = {
    body: { innerText: bodyText },
    querySelectorAll: (sel) => (sel.includes(':user') ? userTurns : []),
  };
  try { return fn(); } finally { delete global.document; }
}
const PREV = { previousImageIds: [], previousLargeImages: [], previousTailText: 'old tail before submit' };

test('image predicate reports a new notice as unusual', () => {
  const { _test } = require('../src/chatgpt');
  const prompt = 'Generate an image: kirigami, aspect ratio 16:9.';
  assert.equal(withDocument({ bodyText: `history\n${prompt}\n${NOTICE}`, userTurns: [{ innerText: prompt }] },
    () => _test.imageOutcomePredicate(PREV)), 'unusual');
  assert.equal(withDocument({ bodyText: `history\n${prompt}` , userTurns: [{ innerText: prompt }] },
    () => _test.imageOutcomePredicate(PREV)), false, 'no notice, keep polling');
  assert.equal(withDocument({ bodyText: `history\n${NOTICE}` },
    () => _test.imageOutcomePredicate({ ...PREV, previousTailText: `history\n${NOTICE}` })), false,
  'a notice from before submit is not this turn');
  assert.equal(withDocument({ bodyText: `history\nquote: ${NOTICE}`, userTurns: [{ innerText: `quote: ${NOTICE}` }] },
    () => _test.imageOutcomePredicate(PREV)), false, 'the caller\'s own prompt is not a notice');
  assert.equal(withDocument({ bodyText: `history\nquote: ${NOTICE}\n${NOTICE}`, userTurns: [{ innerText: `quote: ${NOTICE}` }] },
    () => _test.imageOutcomePredicate(PREV)), 'unusual', 'a quoting prompt does not hide a real notice on its own line');
  assert.equal(withDocument({ bodyText: 'history\nThe log says it detected unusual activity on the server.' },
    () => _test.imageOutcomePredicate(PREV)), false, 'ordinary text about unusual activity is not the notice');
});

test('image outcome unusual becomes a rate_limit error, not a timeout', async () => {
  const { _test } = require('../src/chatgpt');
  const page = {
    waitForFunction: async () => ({ jsonValue: async () => 'unusual' }),
    evaluate: async () => `prompt\n${NOTICE}`,
  };
  const err = await _test.waitAndExtractImage(page, undefined, { thinkingMode: 'instant' }).then(() => null, (e) => e);
  assert.ok(err, 'must throw');
  assert.equal(err.code, 'rate_limit');
  assert.equal(err.modelMessage, NOTICE);
});

// ---- Text turn through the real adapter and router -----------------------------------
function request(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const SCENARIOS = [
  { name: 'JSON text turn', stream: false },
  { name: 'streaming text turn', stream: true },
  // The notice refuses the send itself: no user turn, no POST, only the banner.
  { name: 'unconfirmed submit with the notice banner', stream: false, unconfirmed: true },
];
for (const { name, stream, unconfirmed } of SCENARIOS) {
  test(`${name} showing the notice answers 429 + retry_after and keeps liveness`, async () => {
    const saved = { MAX_CONCURRENT_JOBS: process.env.MAX_CONCURRENT_JOBS, MIN_JOB_GAP_SEC: process.env.MIN_JOB_GAP_SEC,
      MIN_TURN_STAGGER_SEC: process.env.MIN_TURN_STAGGER_SEC };
    Object.assign(process.env, { MAX_CONCURRENT_JOBS: '1', MIN_JOB_GAP_SEC: '0', MIN_TURN_STAGGER_SEC: '0' });
    try {
      await fixture({}, async ({ chat, page, queue }) => {
        const p = page(unconfirmed ? { unconfirmed: true } : {});
        const evaluate = p.evaluate.bind(p);
        p.evaluate = async (fn, arg) => {
          if (unconfirmed && p.sends && String(fn).includes('[role="alert"]')) return NOTICE;
          if (!unconfirmed && p.sends && String(fn).includes('assistantCount: assistantMessages.length')) {
            return { assistantCount: 0, lastAssistantText: '', bodyTail: `hello\n${NOTICE}` };
          }
          return evaluate(fn, arg);
        };
        queue.push(p);
        const routerId = require.resolve('../src/routes/images');
        delete require.cache[routerId];
        const { progress } = require('../src/progress');
        // Two infra failures already on the streak: a third would fail /health/live.
        for (let i = 0; i < 2; i++) { progress.jobStarted(); progress.jobFinished('timeout'); }
        assert.equal(progress.snapshot().consecutive_infra_failures, 2);
        const app = express(); app.use(express.json()); app.use(require(routerId));
        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
          const res = await request(server.address().port, { input: 'hello', thinking_mode: 'instant', stream });
          assert.equal(res.status, 429, res.text);
          const body = JSON.parse(res.text);
          assert.equal(body.error_kind, 'rate_limit');
          assert.ok(Number.isFinite(body.error.retry_after) && body.error.retry_after > 0, res.text);
          assert.equal(res.headers['retry-after'], String(body.error.retry_after));
          assert.equal(body.should_retry, false);
          assert.ok(p.sends >= 1);
          if (!unconfirmed) assert.equal(p.sends, 1, 'the prompt is not resent');
          assert.equal(progress.snapshot().consecutive_infra_failures, 0, 'rate_limit resets the infra streak');
          assert.deepEqual(progress.liveness(), { alive: true, reason: 'ok' });
          assert.equal(chat.getSlot(0).pendingReset || null, null, 'no degraded-session reset for a throttle');
        } finally {
          await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
          delete require.cache[routerId];
        }
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
}
