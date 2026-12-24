// The used-up allowance of a reasoning mode (Standard / High / Extra High) is an error of that
// mode: no global cooldown, instant keeps being served, nothing is downgraded silently. The
// anti-abuse cooldown must stay exactly as strict as before.
// Run with: docker run --rm -u 1002:1002 -v $PWD:/app -w /app node:24-slim node scripts/test-usage-limit.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { fixture, response, flush } = require('./test-stall-diagnostics');
const {
  detectUsageLimit, detectUsageLimitBody, parseUsageReset, reasoningLimits, reasoningLimitError,
} = require('../src/usage-limit');
const { classifyError, shouldRetryKind, metricsHandler } = require('../src/metrics');
const { INFRA_ERROR_KINDS } = require('../src/progress');

const NOTICE = "You've reached your usage limit. Your limit resets in 3 hours.";
const UNUSUAL = 'Our systems have detected unusual activity coming from your system. Please try again later.';
const THROTTLE = "You're making requests too quickly. We've temporarily limited access to your conversations.";
const EXPENSIVE = ['standard', 'extended', 'extra_high'];

test.beforeEach(() => reasoningLimits._reset());

test('a limit notice is recognised for each reasoning mode and never for instant or pro', () => {
  for (const mode of EXPENSIVE) {
    assert.deepEqual(detectUsageLimit(`hello\n${NOTICE}`, mode), { mode, text: NOTICE });
  }
  for (const mode of ['instant', 'pro', undefined]) assert.equal(detectUsageLimit(NOTICE, mode), null);
  for (const text of ['You’ve hit your limit. Please try again later.', 'Usage limit reached',
    "You've reached the current usage cap for this model.", 'You have reached your weekly limit',
    "You've reached your limit. Switch to Instant to keep chatting.", 'Вы достигли лимита использования', 'Лимит исчерпан']) {
    assert.ok(detectUsageLimit(text, 'extended'), text);
  }
});

test('other limits, throttles and plain prose are not a reasoning limit', () => {
  for (const text of [UNUSUAL, THROTTLE, 'Too many requests', 'You have reached our limit of messages per hour.',
    "You've reached your image creation limit", "You've reached your file upload limit", "You've hit the limit for deep research",
    'An API returns an error once you have reached your usage limit', 'Upgrade to get higher limits',
    'You have reached the end of the chapter on speed limits', '']) {
    assert.equal(detectUsageLimit(text, 'extended'), null, text);
  }
  for (const near of [UNUSUAL, THROTTLE, "You're making requests too quickly"]) {
    assert.equal(detectUsageLimit(`${NOTICE}\n${near}`, 'extended'), null, 'the throttle outranks the limit');
  }
  for (const pace of ['You can send 10 messages per minute.', 'Rate limit: 5 messages every 10 minutes', 'Не больше 10 сообщений в минуту']) {
    assert.equal(detectUsageLimit(`You've reached your limit.\n${pace}`, 'extended'), null, pace);
    assert.equal(detectUsageLimit(`${pace}\nYou've reached your limit.`, 'extended'), null, pace);
  }
  const threeLines = "Usage limit reached\nYou've reached your limit.\n10 messages per minute";
  assert.equal(detectUsageLimit(threeLines, 'extended'), null, 'a pace anywhere in the new text');
  // Accepted: prose that names a pace hides a real limit. The turn then times out, nothing is re-sent.
  assert.equal(detectUsageLimit(`60 beats per minute\nThinking\n${NOTICE}`, 'extended'), null, 'accepted miss');
  assert.ok(detectUsageLimit(`60 beats per minute\n${NOTICE}`, 'extended', { prompt: '60 beats per minute' }), 'a quoted pace is not a throttle');
  assert.ok(detectUsageLimit(`Analyzing the request\n${NOTICE}`, 'extended'), 'a request is not a pace');
});

test('prompt echo and notices from before the turn are subtracted as whole lines', () => {
  assert.equal(detectUsageLimit(`hi\n${NOTICE}`, 'extended', { prompt: `hi\n${NOTICE}` }), null);
  assert.equal(detectUsageLimit(`Translate:\n${NOTICE}`, 'extended', { prompt: `Translate:\r${NOTICE}` }), null, 'CR ends a line, as in the composer');
  assert.equal(detectUsageLimit(`old\n${NOTICE}`, 'extended', { seen: `old\n${NOTICE}` }), null);
  assert.ok(detectUsageLimit(`explain: ${NOTICE}\n${NOTICE}`, 'extended', { prompt: `explain: ${NOTICE}` }));
  assert.ok(detectUsageLimit(`${UNUSUAL}\n${NOTICE}`, 'extended', { prompt: UNUSUAL }), 'a quoted throttle is not a throttle');
});

test('the first line of a cut tail may be the end of a prompt line and is not a notice', () => {
  const prompt = `Translate this: ${NOTICE}`;
  assert.equal(detectUsageLimit(`${NOTICE}\nThinking`, 'extended', { prompt, cut: true }), null);
  assert.ok(detectUsageLimit(`rest of a line\n${NOTICE}`, 'extended', { prompt, cut: true }));
  assert.ok(detectUsageLimit(`\n${NOTICE}`, 'extended', { cut: true }), 'only the cut fragment is skipped');
  const login = 'Explain this alert: suspicious login attempt';
  assert.ok(detectUsageLimit(`suspicious login attempt\n${NOTICE}`, 'extended', { prompt: login, cut: true }), 'the end of the prompt is not a throttle');
  assert.equal(detectUsageLimit(`${UNUSUAL}\n${NOTICE}`, 'extended', { prompt: login, cut: true }), null, 'a throttle first in the tail still counts');
  assert.equal(detectUsageLimit("messages per minute\nYou've reached your limit.", 'extended', { cut: true }), null, 'so does a pace');
  assert.ok(detectUsageLimit(`beats per minute\n${NOTICE}`, 'extended', { prompt: 'Explain 60 beats per minute', cut: true }), 'unless it ends the prompt');
});

test('an image turn needs a notice that names usage or reasoning', () => {
  assert.equal(detectUsageLimit("You've reached your limit", 'extended', { image: true }), null);
  assert.ok(detectUsageLimit(NOTICE, 'extended', { image: true }));
});

test('a 429 body is a usage limit only when it says so', () => {
  const cap = '{"detail":{"message":"You\'ve reached the current usage cap for this model.","code":"model_cap_exceeded","clears_in":7200}}';
  assert.ok(detectUsageLimitBody(cap));
  assert.ok(detectUsageLimitBody('{"detail":"You\'ve hit your limit. Please try again later."}'));
  for (const body of ['', null, '{"detail":"Too many requests"}', `{"detail":"${UNUSUAL}"}`, '<html>limit reached</html>', '{"detail":"Rate limit reached"}',
    '{"detail":{"message":"Too many requests","code":"model_cap_exceeded"}}', '{"code":"usage_limit_reached","detail":"Unusual activity"}',
    '{"code":"usage_limit_reached","detail":"Слишком много запросов"}', '{"code":"usage_limit_reached","detail":"You are going too fast"}',
    '{"code":"usage_limit_reached","detail":"Unusual\\nactivity coming from your system"}', '{"code":"usage_limit_reached","detail":"Unusual\\u0020activity"}',
    '{"detail":"You have reached your request limit of 10 requests every minute"}', '{"detail":"You have reached your limit of 5 messages every 10 minutes"}',
    '{"detail":"You have reached your Pro limit"}',
    '{"detail":{"message":"You\'ve reached your limit. Please slow down.","code":"too_many_requests"}}', '{"detail":"You\'ve reached your limit. Please slow down."}',
    '{"code":"some_new_code","detail":"You\'ve reached your limit."}', '{"code":"model_cap_exceeded","detail":"Try later","error":{"code":"some_new_code"}}',
    '{"code":"usage_limit_reached","detail":"Unusual\\ractivity"}', '{"code":"usage_limit_reached","detail":"Unusual\\tactivity"}', '{"code":"model_cap_exceeded","detail":"You\'ve reached your limit of 10 requests a minute"}']) {
    assert.equal(detectUsageLimitBody(body), null, String(body));
  }
  // Beside a quota code too. Accepted: an allowance counted in requests arms the global cooldown.
  for (const said of ['10 requests in 60 seconds', '10 requests/minute', '10 запросов за минуту', 'your weekly limit of 100 requests for Thinking']) {
    assert.equal(detectUsageLimitBody(JSON.stringify({ detail: { message: `You've reached ${said}.`, code: 'model_cap_exceeded' } })), null, said);
  }
});

test('an image turn reads the notice from the end of the page, not around the first "limit"', async () => {
  const { _test } = require('../src/chatgpt');
  const run = (innerText, tailText = '') => {
    const page = {
      waitForFunction: async () => ({ jsonValue: async () => 'limit' }),
      evaluate: async (fn) => new Function('document', `return (${fn})()`)({ body: { innerText } }),
    };
    return _test.waitAndExtractImage(page, { tailText }, { thinkingMode: 'extended', prompt: 'x' }).then(() => null, (e) => e);
  };
  const prompt = `Draw a road without speed limits. ${'Trees. '.repeat(200)}`;
  assert.equal((await run(`${prompt}\nВы достигли лимита использования режима High`)).code, 'reasoning_limit');
  assert.equal((await run(`${prompt}\n${NOTICE}`)).code, 'reasoning_limit');
  assert.equal((await run(`${prompt}\nYou've reached your image creation limit`)).code, 'rate_limit');
  assert.equal((await run(`${prompt}\n${NOTICE}\nToo many requests`)).code, 'rate_limit');
  assert.equal((await run(`${prompt}\nYou've reached your limit`)).code, 'rate_limit', 'most likely the image allowance');
  assert.equal((await run(`${NOTICE}\nNew picture\nYou've reached your image creation limit`, NOTICE)).code, 'rate_limit', 'an old notice does not count');
});

test('the 429 body of a Pro turn may name Pro', () => {
  const body = '{"detail":"You have reached your Pro limit"}';
  assert.deepEqual(detectUsageLimitBody(body, { pro: true }), { text: 'You have reached your Pro limit' });
  assert.equal(detectUsageLimitBody('{"detail":"Too many requests, upgrade to Pro"}', { pro: true }), null);
});

test('the reset is parsed when stated and never guessed from a calendar date', () => {
  const now = new Date(2026, 11, 24, 10, 0, 0).getTime();
  assert.equal(parseUsageReset('resets in 2 days', now), 2 * 86400e3);
  assert.equal(parseUsageReset(NOTICE, now), 3 * 3600e3);
  assert.equal(parseUsageReset('try again in 20 minutes', now), 20 * 60e3);
  assert.equal(parseUsageReset('{"clears_in":7200}', now), 7200e3);
  assert.equal(parseUsageReset('resets at 3:45 PM', now), 5.75 * 3600e3);
  assert.equal(parseUsageReset('resets at 9:00 AM', now), 23 * 3600e3);
  assert.equal(parseUsageReset('resets on Monday at 3:45 PM', now), null);
  assert.equal(parseUsageReset('resets Dec 30, 3:45 PM', now), null);
  assert.equal(parseUsageReset("You've hit your limit", now), null);
});

test('the memo is short, per mode, and off with a zero cooldown', () => {
  const now = 1e12;
  reasoningLimits.note('extended', 'Your limit resets in 2 days', { env: {}, now });
  assert.ok(reasoningLimits.active('extended', now + 899e3));
  assert.equal(reasoningLimits.active('extended', now + 901e3), null, 'one probe per window, not one per reset');
  reasoningLimits.note('extended', 'resets in 5 minutes', { env: {}, now });
  assert.equal(reasoningLimits.active('extended', now + 301e3), null, 'never past the stated reset');
  reasoningLimits.note('extended', NOTICE, { env: { TIER_UNAVAILABLE_COOLDOWN_SEC: '0' }, now });
  assert.equal(reasoningLimits.active('extended', now), null);
  assert.equal(reasoningLimits.active('standard', now), null);
});

test('the status names the refusal window, not the reset, and drops an expired one', () => {
  const now = 1e12;
  reasoningLimits.note('extended', NOTICE, { env: {}, now });
  assert.deepEqual(reasoningLimits.snapshot(now), [{ thinking_mode: 'extended',
    refused_until: new Date(now + 900e3).toISOString(), resets_at: new Date(now + 3 * 3600e3).toISOString() }]);
  assert.deepEqual(reasoningLimits.snapshot(now + 901e3), []);
});

test('the error is its own kind: not retryable, not infra, no cooldown wording', () => {
  const err = reasoningLimitError('extended', reasoningLimits.note('extended', NOTICE));
  assert.equal(classifyError(err.message, err.code), 'reasoning_limit');
  assert.equal(shouldRetryKind('reasoning_limit'), false);
  assert.equal(INFRA_ERROR_KINDS.has('reasoning_limit'), false);
  assert.doesNotMatch(err.message, /rate.?limit|лимит/i);
  let body = '';
  metricsHandler({}, { set() {}, send(b) { body = b; } });
  assert.ok(body.includes('gpt_web_gateway_errors_total{type="reasoning_limit"}'));
  assert.ok(body.includes('gpt_web_gateway_duration_seconds_count{result="reasoning_limit"}'));
});

test('a disabled menu item that names the limit fails instead of sending on another mode', async () => {
  const { _test } = require('../src/chatgpt');
  const run = (mode, itemText, env = {}, pill = 'instant') => _test.setThinkingMode({}, mode, {
    env, settle: async () => {}, markDegraded: () => {}, readPill: async () => ({ level: pill, pillText: pill }),
    applyLevel: async () => ({ menuOpened: true, clicked: false, unsupported: true, disabled: true, itemText, quotaHint: true }),
  });
  await assert.rejects(run('extended', 'High — limit reached, resets in 3 hours'), (e) => e.code === 'reasoning_limit'
    && e.thinkingMode === 'extended' && e.resetsAt > Date.now() && /not sent/.test(e.message));
  reasoningLimits._reset();
  await assert.rejects(run('extended', 'You have reached your request limit'), (e) => e.code === 'reasoning_limit');
  // Known by now: refused even though the pill already shows the mode, and as the last hop too.
  await assert.rejects(run('extended', '', {}, 'high'), (e) => e.code === 'reasoning_limit');
  await assert.rejects(run('extra_high', 'x', { TIER_FALLBACK_EXTRA_HIGH: 'extended' }, 'high'), (e) =>
    e.code === 'reasoning_limit' && e.thinkingMode === 'extended');
  // A middle hop as well: the chain does not send into it.
  reasoningLimits._reset();
  require('../src/chatgpt-tiers').tierAvailability._reset();
  reasoningLimits.note('extra_high', NOTICE);
  await assert.rejects(run('pro', 'x', { TIER_FALLBACK_PRO: 'extra_high', TIER_FALLBACK_EXTRA_HIGH: 'extended' }, 'veryhigh'), (e) =>
    e.code === 'reasoning_limit' && e.thinkingMode === 'extra_high');
  // The requested mode itself, skipped as unavailable: no silent downgrade to its fallback.
  const { tierAvailability } = require('../src/chatgpt-tiers');
  tierAvailability._reset();
  reasoningLimits._reset();
  reasoningLimits.note('extended', NOTICE);
  tierAvailability.markUnavailable('extended', 'quota');
  await assert.rejects(run('extended', 'x', { TIER_FALLBACK_EXTENDED: 'standard' }, 'medium'), (e) =>
    e.code === 'reasoning_limit' && e.thinkingMode === 'extended');
  tierAvailability._reset();
  reasoningLimits._reset();
  assert.equal((await run('extended', 'Upgrade to unlock')).verified, false, 'a plan restriction stays what it was');
});

// ---- The whole path: adapter + router over HTTP ----------------------------------------
function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path,
      headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

const LEVEL = { instant: 'instant', standard: 'medium', extended: 'high', extra_high: 'veryhigh', pro: 'pro' };
// The page behaves as ChatGPT would: every mode but instant is refused in the given way.
async function served(refusal, fn) {
  const env = { MAX_CONCURRENT_JOBS: '1', MIN_JOB_GAP_SEC: '0', MIN_TURN_STAGGER_SEC: '0', TIER_FALLBACK_EXTRA_HIGH: 'off' };
  await fixture(env, async ({ chat, page, queue }) => {
    const state = { mode: 'instant' };
    const p = page({ answer: true, unconfirmed: Boolean(refusal.banner), onSend: async (self) => {
      if (state.mode !== 'instant' && refusal.body !== undefined) {
        self.emit('response', response({ status: 429, ct: 'application/json', text: refusal.text || (async () => refusal.body) }));
      }
      if (state.mode === 'instant') self.scenario.unconfirmed = false;
      await flush();
    } });
    const evaluate = p.evaluate.bind(p);
    p.evaluate = async (fn_, arg) => {
      const code = String(fn_);
      if (code.includes('captionSrc') && arg?.matchers) return { level: LEVEL[state.mode], pillText: LEVEL[state.mode] };
      if (state.mode !== 'instant' && p.sends) {
        if (refusal.banner && code.includes('[role="alert"]')) {
          if (refusal.onBanner) { p.emit('response', response(refusal.onBanner)); await flush(); }
          return refusal.banner;
        }
        if (refusal.tail && code.includes('assistantCount: assistantMessages.length')) {
          if (refusal.late) { // the POST is refused while the page is being read
            p.emit('response', response({ status: 429, ct: 'application/json', text: async () => refusal.late }));
            await flush();
          }
          return { assistantCount: 0, lastAssistantText: '', bodyTail: `hello\n${refusal.tail}` };
        }
      }
      return evaluate(fn_, arg);
    };
    queue.push(p);
    const routerId = require.resolve('../src/routes/images');
    delete require.cache[routerId];
    const router = require(routerId);
    router._internals.setRateLimitedUntil(0);
    const app = express(); app.use(express.json()); app.use(router);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const ask = async (mode, stream = false) => {
      state.mode = mode;
      p.scenario.unconfirmed = Boolean(refusal.banner) && mode !== 'instant';
      p.sends = 0;
      const res = await request(server.address().port, 'POST', '/v1/chat/completions', { input: 'hello', thinking_mode: mode, stream });
      return { ...res, sends: p.sends };
    };
    const status = async () => JSON.parse((await request(server.address().port, 'GET', '/v1/images/status')).text);
    try { await fn({ ask, status, until: router._internals.getRateLimitedUntil, chat }); }
    finally {
      router._internals.setRateLimitedUntil(0);
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      delete require.cache[routerId];
    }
  });
}

const CAP_BODY = '{"detail":{"message":"You\'ve reached the current usage cap.","code":"model_cap_exceeded","clears_in":7200}}';
for (const [name, refusal, seconds] of [
  ['notice in place of the answer', { tail: NOTICE }, 3 * 3600],
  ['429 on the conversation POST', { body: CAP_BODY }, 7200],
  ['429 whose body arrives late', { body: CAP_BODY, text: () => new Promise((resolve) => { setTimeout(() => resolve(CAP_BODY), 50); }) }, 7200],
  ['banner over an unsent prompt', { banner: NOTICE }, 3 * 3600],
]) {
  for (const mode of EXPENSIVE) {
    test(`${name}, ${mode}: own error, no cooldown, instant is served`, async () => {
      await served(refusal, async ({ ask, status, until, chat }) => {
        const res = await ask(mode);
        assert.equal(res.status, 502, res.text);
        const body = JSON.parse(res.text);
        assert.equal(body.error_kind, 'reasoning_limit');
        assert.equal(body.thinking_mode, mode);
        const left = (Date.parse(body.resets_at) - Date.now()) / 1000;
        assert.ok(left > seconds - 60 && left <= seconds, String(left));
        assert.equal(body.should_retry, false);
        assert.equal(until(), 0, 'no global cooldown');
        assert.equal(chat.getSlot(0).pendingReset || null, null, 'the session is fine');

        const st = await status();
        assert.equal(st.status, 'ok');
        assert.deepEqual(st.reasoning_limits.map((l) => l.thinking_mode), [mode]);

        const again = await ask(mode);
        assert.equal(JSON.parse(again.text).error_kind, 'reasoning_limit');
        assert.equal(again.sends, 0, 'nothing is sent into a known refusal');

        const instant = await ask('instant');
        assert.equal(instant.status, 200, instant.text);
        assert.equal(instant.sends, 1);
      });
    });
  }
}

test('a streaming request gets the same error', async () => {
  await served({ tail: NOTICE }, async ({ ask, until }) => {
    const res = await ask('extended', true);
    assert.match(res.text, /reasoning_limit/);
    assert.equal(until(), 0);
  });
});

for (const [name, refusal] of [
  ['unusual activity', { tail: UNUSUAL }],
  ['unusual activity next to a limit', { tail: `${NOTICE}\n${UNUSUAL}` }],
  ['429 arriving while the page shows a limit', { tail: NOTICE, late: '{"detail":"Too many requests"}' }],
  ['429 arriving while the banner is read', { banner: NOTICE, onBanner: { status: 429, ct: 'application/json', text: async () => '{"detail":"Too many requests"}' } }],
  ['429 with a throttle at the end of an overlong body', { body: `{"detail":"You've reached your usage limit. ${'x'.repeat(5000)} Too many requests"}` }],
  ['429 asking to slow down', { body: '{"detail":{"message":"You\'ve reached your limit. Please slow down.","code":"too_many_requests"}}' }],
  ['429 too many requests', { body: '{"detail":"Too many requests"}' }],
  ['429 naming the throttle past the logged snippet', { body: `{"detail":"You've reached your usage limit. ${'x'.repeat(300)} Too many requests"}` }],
  ['429 with an empty body', { body: '' }],
  ['429 with an unreadable body', { body: '', text: async () => { throw new Error('gone'); } }],
]) {
  test(`anti-abuse is untouched in a reasoning mode: ${name}`, async () => {
    await served(refusal, async ({ ask, status, until }) => {
      const res = await ask('extended');
      assert.equal(res.status, 429, res.text);
      assert.equal(JSON.parse(res.text).error_kind, 'rate_limit');
      assert.ok(until() > Date.now(), 'the global cooldown is armed');
      assert.equal((await status()).reasoning_limits, undefined);
      assert.equal((await ask('instant')).status, 429, 'and covers instant');
    });
  });
}

test('a Pro 429 naming the limit is a tier limit: no cooldown, the memo is set', async () => {
  const { tierAvailability } = require('../src/chatgpt-tiers');
  tierAvailability._reset();
  try {
    await served({ body: '{"detail":"You have reached your Pro limit"}' }, async ({ ask, status, until }) => {
      const res = await ask('pro');
      assert.equal(res.status, 503, res.text);
      assert.equal(JSON.parse(res.text).error_kind, 'tier_limit');
      assert.equal(until(), 0, 'no global cooldown');
      assert.equal(tierAvailability.isCoolingDown('pro'), true);
      assert.equal((await status()).reasoning_limits, undefined);
    });
  } finally { tierAvailability._reset(); }
});

test('a POST accepted while the banner is read wins over the banner', async () => {
  await served({ banner: NOTICE, onBanner: { status: 200 } }, async ({ ask, status }) => {
    const res = await ask('extended');
    assert.equal(res.status, 200, res.text);
    assert.equal((await status()).reasoning_limits, undefined);
  });
});

test('a text turn subtracts the page before it and the cut end of its prompt', async () => {
  for (const [bodyTail, seen, prompt] of [
    [`old\n${NOTICE}`, `old\n${NOTICE}`, 'hi'],
    [`${NOTICE}\n${'x'.repeat(1000)}`, '', `Translate this: ${NOTICE}`],
  ]) {
    await fixture({}, async ({ chat, page }) => {
      const p = page();
      const evaluate = p.evaluate.bind(p);
      p.evaluate = async (fn, arg) => (String(fn).includes('assistantCount: assistantMessages.length')
        ? { assistantCount: 0, lastAssistantText: '', bodyTail } : evaluate(fn, arg));
      await assert.rejects(chat._test.waitAndExtractText(p, { assistantCount: 0, lastAssistantText: '', bodyTail: seen },
        { thinkingMode: 'extended', prompt }), (e) => e.code === 'timeout');
    });
  }
});

test('a bare limit banner on an image send is not a reasoning limit', async () => {
  for (const send of [(chat) => chat.generateImage('x', { thinkingMode: 'extended' }), (chat) => chat.editImage('x', null, { thinkingMode: 'extended' })]) {
    for (const [banner, code] of [["You've reached your limit", 'page_load_failed'], [NOTICE, 'reasoning_limit']]) {
      reasoningLimits._reset();
      await fixture({}, async ({ chat, page, queue }) => {
        const p = page({ unconfirmed: true });
        p.keyboard.type = async (text) => { p.composer += text; };
        const evaluate = p.evaluate.bind(p);
        p.evaluate = async (fn, arg) => {
          if (String(fn).includes('captionSrc') && arg?.matchers) return { level: 'high', pillText: 'high' };
          return String(fn).includes('[role="alert"]') ? banner : evaluate(fn, arg);
        };
        queue.push(p);
        await assert.rejects(send(chat), (e) => e.code === code);
      });
    }
  }
});
