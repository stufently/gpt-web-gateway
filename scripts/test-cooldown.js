// Router-level tests for the reactive cooldown and the queue-full estimate.
//
// pacer.js has its own 16 tests, and they all passed while the cooldown could
// extend itself indefinitely: the defect lived in how the router USES the pacer,
// not in the pacer. These tests reach into src/routes/images.js's module state
// through its _internals surface for that reason.

const assert = require('assert');
const { _internals } = require('../src/routes/images');

const {
  assertNotRateLimited, handleRateLimitError, queueFullRetryAfterSec,
  getRateLimitedUntil, setRateLimitedUntil,
} = _internals;

const tests = [];
const add = (name, fn) => tests.push({ name, fn });

add('no cooldown armed: a turn is allowed through', () => {
  setRateLimitedUntil(0);
  assert.doesNotThrow(() => assertNotRateLimited());
});

add('an armed cooldown refuses the turn as rate_limit', () => {
  setRateLimitedUntil(Date.now() + 60_000);
  let caught = null;
  try { assertNotRateLimited(); } catch (err) { caught = err; }
  assert.ok(caught, 'the turn must be refused');
  assert.strictEqual(caught.code, 'rate_limit', 'rate_limit is NOT an infra failure — see progress.js');
  assert.match(caught.message, /not sending/);
});

add('an expired cooldown lets turns through again', () => {
  setRateLimitedUntil(Date.now() - 1);
  assert.doesNotThrow(() => assertNotRateLimited());
});

add('OUR refusal does not re-arm the cooldown', () => {
  // The whole point: this error's message contains "rate limit", which is what
  // handleRateLimitError matches on. Arming for it would move the deadline to
  // now + a full cooldown, so a client polling every minute would hold its own
  // service shut forever, and each refusal would log a limit ChatGPT never sent.
  const deadline = Date.now() + 5_000;
  setRateLimitedUntil(deadline);
  let caught = null;
  try { assertNotRateLimited(); } catch (err) { caught = err; }
  handleRateLimitError(caught);
  assert.strictEqual(getRateLimitedUntil(), deadline, 'the deadline must not move');
});

add("ChatGPT's own rate limit DOES arm the cooldown", () => {
  setRateLimitedUntil(0);
  const before = Date.now();
  handleRateLimitError(new Error('You have hit the rate limit for image generation'));
  assert.ok(getRateLimitedUntil() > before, 'a real limit must arm a cooldown');
});

add('the wording of the limit is matched in any case', () => {
  setRateLimitedUntil(0);
  handleRateLimitError(new Error('Rate limit exceeded, please slow down'));
  assert.ok(getRateLimitedUntil() > Date.now(), 'a capitalised limit must arm a cooldown');
});

add('a limit of one tier arms nothing, whatever its text says', () => {
  setRateLimitedUntil(0);
  const err = new Error('ChatGPT reported the pro tier limit for this account: Pro Rate limit reached');
  err.code = 'tier_limit';
  handleRateLimitError(err);
  assert.strictEqual(getRateLimitedUntil(), 0);
});

add('a reset time named by ChatGPT is honoured over the default', () => {
  setRateLimitedUntil(0);
  const before = Date.now();
  handleRateLimitError(new Error('rate limit reached, try again in 2 hours'));
  const armedFor = getRateLimitedUntil() - before;
  assert.ok(armedFor > 100 * 60 * 1000, `expected ~2h, got ${Math.round(armedFor / 60000)}min`);
});

add('an unrelated failure arms nothing', () => {
  setRateLimitedUntil(0);
  handleRateLimitError(new Error('Timeout 240000ms exceeded'));
  assert.strictEqual(getRateLimitedUntil(), 0);
});

add('the queue-full estimate counts a gap per concurrency slice of waiters', () => {
  // Default concurrency is 3 and the default gap is 60s. Waiting jobs share
  // the slots, so one slice of the pool is one gap: 1 and 3 waiters cost 60s,
  // 4 waiters cost 120s. The empty queue is the base Retry-After only.
  const empty = queueFullRetryAfterSec(0);
  const one = queueFullRetryAfterSec(1);
  const three = queueFullRetryAfterSec(3);
  const four = queueFullRetryAfterSec(4);
  assert.strictEqual(one - empty, 60, 'one waiter costs one gap');
  assert.strictEqual(three - empty, 60, 'a full slice of concurrency still costs one gap');
  assert.strictEqual(four - empty, 2 * 60, 'one waiter past a slice costs a second gap');
});

add('the queue-full estimate is always whole seconds', () => {
  // Retry-After carries no fraction, and a gap of 2.5s is a legal setting.
  for (const queued of [0, 1, 3, 5]) {
    const sec = queueFullRetryAfterSec(queued);
    assert.strictEqual(sec, Math.trunc(sec), `${queued} queued gave ${sec}`);
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}\n      ${err.message}`);
  }
}
setRateLimitedUntil(0);
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
