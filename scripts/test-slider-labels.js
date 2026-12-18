// Tests for the label-addressed tier slider (2026-12 UI, src/chatgpt-tiers.js walkSliderToLevel
// + applyLevelViaSlider in src/chatgpt.js).
//
// On 2026-12-14 the tier track grew from five positions to six and started spanning two models.
// The header above the thumb names the current position; captured live on 2026-12-18:
//
//   0 "6.2 Sol Instant"  1 "6.2 Sol Medium"  2 "6.2 Sol High"
//   3 "6.3 Astra Light"  4 "6.3 Astra Medium"  5 "6.3 Astra Pro" (+ "Consumes usage faster")
//
// The index-based adapter refused any track longer than LEVEL_ORDER, so EVERY tier switch failed,
// each request ran on whatever the pill showed with thinking_verified=false, and two in a row
// marked the session degraded. These tests pin the label-based behaviour on exactly that track.
//
// Run via `npm test`.
const assert = require('assert');
const {
  parseSliderLabel,
  pickSliderLabel,
  pickCaptionLines,
  walkSliderToLevel,
  pillAgreesWithSlider,
  _resetSliderMemo,
} = require('../src/chatgpt-tiers');
const { _test } = require('../src/chatgpt');

const TRACK_2026_12 = [
  '6.2 Sol Instant', '6.2 Sol Medium', '6.2 Sol High',
  '6.3 Astra Light', '6.3 Astra Medium', '6.3 Astra Pro',
];

// A page double for the slider path. `evaluate` answers readSliderState() (the only evaluate the
// slider path makes on success); keys move a thumb clamped to the track like the real widget.
function sliderPage(labels, start, { stuck = false, captions = true, leftLockedAt = null, jumpFrom = null } = {}) {
  let index = start;
  const presses = [];
  const state = () => ({
    native: false, min: 0, max: labels.length - 1, step: 1, value: index, index,
    positions: labels.length, valueText: '', label: '',
    // The track's own text comes first (live 2.18.1: two non-label lines stopped the reader),
    // then the header.
    // What readSliderState's page function reports: the track ancestor, then the popover root.
    ancestors: [
      { lines: ['Faster', 'Smarter'], textLength: 14, isRoot: false },
      {
        lines: captions
          ? ['Faster', 'Smarter', labels[index], ...(/ pro$/i.test(labels[index]) ? ['Consumes usage faster'] : [])]
          : ['Faster', 'Smarter'],
        textLength: 80,
        isRoot: true,
      },
    ],
    inPopover: true,
  });
  return {
    presses,
    get index() { return index; },
    evaluate: async () => state(),
    keyboard: {
      press: async (k) => {
        presses.push(k);
        if (stuck) return;
        if (index === leftLockedAt) leftLockedAt = 'locked';
        if (k === 'ArrowRight' && index === jumpFrom) { index = Math.min(index + 2, labels.length - 1); return; }
        if (k === 'ArrowRight' && index < labels.length - 1) index++;
        if (k === 'ArrowLeft' && index > 0 && leftLockedAt !== 'locked') index--;
      },
    },
    locator: () => ({ first: () => ({ focus: async () => {}, evaluate: async () => true }) }),
    waitForTimeout: async () => {},
  };
}

// A walker io over the same model, for the pure tests.
function sliderIo(labels, start, opts = {}) {
  const p = sliderPage(labels, start, opts);
  return {
    page: p,
    read: async () => {
      const s = await p.evaluate();
      if (!s) return null;
      const parsed = pickSliderLabel(pickCaptionLines(s.ancestors, { inPopover: s.inPopover }));
      return { index: s.index, positions: s.positions, label: parsed ? parsed.label : null };
    },
    press: (k) => p.keyboard.press(k),
  };
}

let passed = 0;
const tests = [];
function t(name, fn) {
  tests.push(async () => {
    _resetSliderMemo();
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  });
}

// ---------------------------------------------------------------------------
// Label parsing
// ---------------------------------------------------------------------------

t('every captured position parses to model + effort', () => {
  const got = TRACK_2026_12.map((l) => {
    const p = parseSliderLabel(l);
    return [p.model, p.effort, p.level];
  });
  assert.deepStrictEqual(got, [
    ['6.2 sol', 'instant', 'instant'],
    ['6.2 sol', 'medium', 'medium'],
    ['6.2 sol', 'high', 'high'],
    ['6.3 astra', 'light', null],
    ['6.3 astra', 'medium', 'medium'],
    ['6.3 astra', 'pro', 'pro'],
  ]);
});

t('other shapes: bare version, GPT- prefix, RU effort, extra high', () => {
  assert.strictEqual(parseSliderLabel('6 Pro').level, 'pro');
  assert.strictEqual(parseSliderLabel('GPT-6.3 Astra Pro').model, '6.3 astra');
  assert.strictEqual(parseSliderLabel('5.6 Sol Очень высокий').level, 'veryhigh');
  assert.strictEqual(parseSliderLabel('6.2 Sol Extra High').level, 'veryhigh');
  assert.strictEqual(parseSliderLabel('6.2 Sol High').level, 'high');
  // A compound effort without a model name is NOT model "extra" + effort "high".
  assert.strictEqual(parseSliderLabel('6 Extra High').level, 'veryhigh');
  assert.strictEqual(parseSliderLabel('6 Very High').level, 'veryhigh');
});

t('non-labels do not parse (an unreadable label must never pick a tier)', () => {
  for (const s of ['', 'Consumes usage faster', 'Select model', 'High', '6.2 Sol', '6.2 Sol Turbo', null]) {
    assert.strictEqual(parseSliderLabel(s), null, String(s));
  }
  assert.strictEqual(pickSliderLabel(['Consumes usage faster', '6.3 Astra Pro']).level, 'pro');
  assert.strictEqual(pickSliderLabel([]), null);
  // Model and effort in separate block elements → separate innerText lines.
  assert.strictEqual(pickSliderLabel(['6.2 Sol', 'High']).label, '6.2 Sol High');
  assert.strictEqual(pickSliderLabel(['6.3 Astra', 'Pro', 'Consumes usage faster']).level, 'pro');
});

// ---------------------------------------------------------------------------
// The adapter on the six-position track (red before the fix: it refused the track)
// ---------------------------------------------------------------------------

t('standard → "6.2 Sol Medium" (leftmost Medium), not "6.3 Astra Medium"', async () => {
  const p = sliderPage(TRACK_2026_12, 2);
  const r = await _test.applyLevelViaSlider(p, 'medium');
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.result.clicked, true);
  assert.strictEqual(r.result.unsupported, false);
  assert.strictEqual(p.index, 1);
});

t('extended → "6.2 Sol High"; instant → "6.2 Sol Instant"; pro → "6.3 Astra Pro"', async () => {
  for (const [level, want] of [['high', 2], ['instant', 0], ['pro', 5]]) {
    for (const start of [0, 2, 5]) {
      _resetSliderMemo();
      const p = sliderPage(TRACK_2026_12, start);
      const r = await _test.applyLevelViaSlider(p, level);
      assert.strictEqual(r.result.clicked, true, `${level} from ${start}`);
      assert.strictEqual(p.index, want, `${level} from ${start}`);
    }
  }
});

t('extra_high is not on the track: unsupported, and the thumb goes back to where it was', async () => {
  const p = sliderPage(TRACK_2026_12, 2);
  const r = await _test.applyLevelViaSlider(p, 'veryhigh');
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.result.clicked, false);
  assert.strictEqual(r.result.unsupported, true);
  // Left on the far right the turn would silently run on 6.3 Astra Pro.
  assert.strictEqual(p.index, 2);
});

t('the learned map makes the next switch direct', async () => {
  const first = sliderPage(TRACK_2026_12, 2);
  await _test.applyLevelViaSlider(first, 'medium');
  const again = sliderPage(TRACK_2026_12, 2);
  await _test.applyLevelViaSlider(again, 'medium');
  assert.deepStrictEqual(again.presses, ['ArrowLeft']);
  assert.strictEqual(again.index, 1);
  // ...and once the whole track is known (one full sweep), an absent tier is answered from
  // the map without touching the thumb.
  await _test.applyLevelViaSlider(sliderPage(TRACK_2026_12, 2), 'veryhigh');
  const vh = sliderPage(TRACK_2026_12, 2);
  const r = await _test.applyLevelViaSlider(vh, 'veryhigh');
  assert.strictEqual(r.result.unsupported, true);
  assert.deepStrictEqual(vh.presses, []);
});

t('a stale map is dropped when the header disagrees', async () => {
  await _test.applyLevelViaSlider(sliderPage(TRACK_2026_12, 2), 'medium');
  // The UI reorders: Medium now sits at index 3.
  const moved = ['6.2 Sol Instant', '6.2 Sol Light', '6.2 Sol High', '6.2 Sol Medium', '6.3 Astra Medium', '6.3 Astra Pro'];
  const p = sliderPage(moved, 2);
  const r = await _test.applyLevelViaSlider(p, 'medium');
  assert.strictEqual(r.result.clicked, true);
  assert.strictEqual(p.index, 3);
});

t('six positions without readable labels: refused, never guessed by index', async () => {
  const p = sliderPage(TRACK_2026_12, 2, { captions: false });
  const r = await _test.applyLevelViaSlider(p, 'medium');
  assert.strictEqual(r.handled, false);
  assert.deepStrictEqual(p.presses, []);
});

t('legacy five-position track without labels still maps by index', async () => {
  const p = sliderPage(['a', 'b', 'c', 'd', 'e'], 2, { captions: false });
  const r = await _test.applyLevelViaSlider(p, 'medium');
  assert.strictEqual(r.result.clicked, true);
  assert.strictEqual(p.index, 1);
});

t('a thumb that will not move is inconclusive, not "unavailable"', async () => {
  const p = sliderPage(TRACK_2026_12, 2, { stuck: true });
  const r = await _test.applyLevelViaSlider(p, 'pro');
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.result.clicked, false);
  assert.strictEqual(r.result.unsupported, false);
});

// ---------------------------------------------------------------------------
// Pure walker edge cases
// ---------------------------------------------------------------------------

t('walker: unreadable label mid-track → inconclusive and restored', async () => {
  const labels = [...TRACK_2026_12];
  labels[3] = 'something new';
  const io = sliderIo(labels, 2);
  const r = await walkSliderToLevel(io, 'veryhigh');
  assert.strictEqual(r.status, 'inconclusive');
  assert.strictEqual(io.page.index, 2);
});

t('walker: move budget bounds the walk', async () => {
  const io = sliderIo(TRACK_2026_12, 2);
  const r = await walkSliderToLevel(io, 'veryhigh', { maxMoves: 3 });
  assert.notStrictEqual(r.status, 'selected');
  assert.ok(io.page.presses.length <= 3);
});

t('walker: a thumb that cannot be put back is inconclusive, never "not-offered"', async () => {
  // ArrowLeft stops working once the sweep has reached the far right (6.3 Astra Pro).
  const io = sliderIo(TRACK_2026_12, 2, { leftLockedAt: 5 });
  const r = await walkSliderToLevel(io, 'veryhigh');
  assert.strictEqual(r.status, 'inconclusive');
  assert.match(r.reason, /not-restored/);
  assert.strictEqual(r.restored, false);
});

t('walker: an unreadable position left of a match blocks the match', async () => {
  const labels = [...TRACK_2026_12];
  labels[1] = '6.2 Sol ???';
  const io = sliderIo(labels, 2);
  const r = await walkSliderToLevel(io, 'medium');
  // Must not settle on "6.3 Astra Medium" just because "6.2 Sol Medium" did not parse.
  assert.strictEqual(r.status, 'inconclusive');
  assert.strictEqual(io.page.index, 2);
});

t('walker: a key that skips a position is inconclusive (never "first match")', async () => {
  // ArrowRight from index 0 lands on 2, skipping "6.2 Sol Medium".
  const io = sliderIo(TRACK_2026_12, 0, { jumpFrom: 0 });
  const r = await walkSliderToLevel(io, 'medium');
  assert.strictEqual(r.status, 'inconclusive');
  assert.notStrictEqual(io.page.index, 4);
});

t('adapter: a thumb stranded after a failed walk is an adapter failure', async () => {
  const p = sliderPage(TRACK_2026_12, 2, { leftLockedAt: 5 });
  const r = await _test.applyLevelViaSlider(p, 'veryhigh');
  assert.strictEqual(r.result.menuOpened, false);
  assert.strictEqual(r.result.unsupported, false);
});

t('walker: the learned map expires and the track is read again', async () => {
  await walkSliderToLevel(sliderIo(TRACK_2026_12, 2), 'veryhigh', { now: 0 });
  const fresh = sliderIo(TRACK_2026_12, 2);
  assert.strictEqual((await walkSliderToLevel(fresh, 'veryhigh', { now: 60_000 })).reason, 'memo');
  assert.deepStrictEqual(fresh.page.presses, []);
  const stale = sliderIo(TRACK_2026_12, 2);
  const r = await walkSliderToLevel(stale, 'veryhigh', { now: 11 * 60_000 });
  assert.strictEqual(r.reason, 'sweep');
  assert.ok(stale.page.presses.length > 0);
});

// ---------------------------------------------------------------------------
// Pill vs. slider: two positions share an effort word
// ---------------------------------------------------------------------------

t('pill "6.3 Astra Medium" is not "standard" once the track is known', async () => {
  // Nothing known yet: nothing contradicts the pill.
  assert.strictEqual(pillAgreesWithSlider('6.3 astra medium', 'medium'), true);
  // ...but the "already there, skip the menu" shortcut is strict about it.
  assert.strictEqual(pillAgreesWithSlider('6.3 astra medium', 'medium', { strict: true }), false);
  assert.strictEqual(pillAgreesWithSlider('medium', 'medium', { strict: true }), true);
  // A caption in front of the label is stripped by the caller (stripTierCaption) — pinned here.
  const { stripTierCaption } = require('../src/composer-dom');
  assert.strictEqual(pillAgreesWithSlider(stripTierCaption('Intelligence 6.3 Astra Medium'), 'medium', { strict: true }), false);
  await walkSliderToLevel(sliderIo(TRACK_2026_12, 0), 'veryhigh'); // full sweep learns the track
  assert.strictEqual(pillAgreesWithSlider('6.3 astra medium', 'medium'), false);
  assert.strictEqual(pillAgreesWithSlider('6.2 sol medium', 'medium'), true);
  assert.strictEqual(pillAgreesWithSlider('6.3 astra pro', 'pro'), true);
  assert.strictEqual(pillAgreesWithSlider('medium', 'medium'), true);
});

t('setThinkingMode does not accept "6.3 Astra Medium" as already on standard', async () => {
  await walkSliderToLevel(sliderIo(TRACK_2026_12, 0), 'veryhigh');
  const reads = [
    { level: 'medium', pillText: '6.3 astra medium' },
    { level: 'medium', pillText: '6.2 sol medium' },
  ];
  const calls = [];
  const r = await _test.setThinkingMode({}, 'standard', {
    env: {},
    settle: async () => {},
    readPill: async () => (reads.length > 1 ? reads.shift() : reads[0]),
    applyLevel: async (_p, level) => { calls.push(level); return { menuOpened: true, clicked: true, unsupported: false, disabled: false }; },
    markDegraded: () => {},
  });
  assert.deepStrictEqual(calls, ['medium']);
  assert.strictEqual(r.verified, true);
});

t('after a restart, a pill on "6.3 Astra Medium" is not taken as standard without a walk', async () => {
  const calls = [];
  await _test.setThinkingMode({}, 'standard', {
    env: {},
    settle: async () => {},
    readPill: async () => ({ level: 'medium', pillText: calls.length ? '6.2 sol medium' : '6.3 astra medium' }),
    applyLevel: async (_p, level) => { calls.push(level); return { menuOpened: true, clicked: true, unsupported: false, disabled: false }; },
    markDegraded: () => {},
  });
  assert.deepStrictEqual(calls, ['medium']);
});

t('a click that did not happen is not verified by a pill the known track contradicts', async () => {
  await walkSliderToLevel(sliderIo(TRACK_2026_12, 0), 'veryhigh'); // learn the track
  const r = await _test.setThinkingMode({}, 'standard', {
    env: {},
    settle: async () => {},
    readPill: async () => ({ level: 'medium', pillText: '6.3 astra medium' }),
    applyLevel: async () => ({ menuOpened: true, clicked: false, unsupported: false, disabled: false }),
    markDegraded: () => {},
  });
  assert.strictEqual(r.verified, false);
});

t('labels unreadable, pill already on "6.2 Sol High": unverified, but no degradation', async () => {
  _test.resetMenuFailures();
  const degraded = [];
  const r = await _test.setThinkingMode({}, 'extended', {
    env: {},
    settle: async () => {},
    readPill: async () => ({ level: 'high', pillText: '6.2 sol high' }),
    // the slider path could not read labels → nothing clicked
    applyLevel: async () => ({ menuOpened: true, clicked: false, unsupported: false, disabled: false }),
    markDegraded: (reason) => degraded.push(reason),
  });
  // Nothing learned and nothing selected: the pill alone cannot tell "6.2 Sol High" from a
  // later model's High, so it is not proof (Codex review of 2.18.2) — but the pill did not move
  // away from the target, so the session is not charged for it.
  assert.strictEqual(r.verified, false);
  assert.strictEqual(r.mode, 'extended');
  assert.strictEqual(_test.menuFailures(), 0);
  assert.deepStrictEqual(degraded, []);
});

t('Pro unavailable and no Extra High on the track: no session degradation', async () => {
  _test.resetMenuFailures();
  const degraded = [];
  const NOT_OFFERED = { menuOpened: true, clicked: false, unsupported: true, disabled: false, itemText: '', quotaHint: false };
  for (let i = 0; i < 3; i++) {
    const r = await _test.setThinkingMode({}, 'pro', {
      env: { TIER_UNAVAILABLE_COOLDOWN_SEC: '0' },
      settle: async () => {},
      readPill: async () => ({ level: 'high', pillText: '6.2 sol high' }),
      applyLevel: async () => NOT_OFFERED,
      markDegraded: (reason) => degraded.push(reason),
    });
    assert.strictEqual(r.verified, false);
  }
  assert.deepStrictEqual(degraded, []);
  assert.strictEqual(_test.menuFailures(), 0);
});

// ---------------------------------------------------------------------------
// Codex result review of 2.18.1..2.18.2 (2026-12-18)
// ---------------------------------------------------------------------------

t('after a failed switch with nothing learned, a pill on "6.3 Astra Medium" is not verified standard', async () => {
  _test.resetMenuFailures();
  const r = await _test.setThinkingMode({}, 'standard', {
    env: {},
    settle: async () => {},
    readPill: async () => ({ level: 'medium', pillText: '6.3 astra medium' }),
    // labels unreadable / walk inconclusive: nothing was selected, nothing learned
    applyLevel: async () => ({ menuOpened: true, clicked: false, unsupported: false, disabled: false }),
    markDegraded: () => {},
  });
  assert.strictEqual(r.verified, false);
  assert.strictEqual(r.requestedVerified, false);
});

t('a slider stranded after a failed walk stops the turn before submit', async () => {
  _test.resetMenuFailures();
  // Thumb at "6.3 Astra Pro" and it will not come back.
  const p = sliderPage(TRACK_2026_12, 2, { leftLockedAt: 5 });
  let pill = { level: 'high', pillText: '6.2 sol high' };
  await assert.rejects(
    _test.setThinkingMode(p, 'extra_high', {
      env: { TIER_FALLBACK_EXTRA_HIGH: 'off' },
      settle: async () => {},
      readPill: async () => pill,
      applyLevel: async (pp, level) => {
        const r = await _test.applyLevelViaSlider(pp, level);
        pill = { level: 'pro', pillText: '6.3 astra pro' };
        return r.result;
      },
      markDegraded: () => {},
    }),
    (err) => err.code === 'server_error' && /slider/i.test(err.message),
  );
});

t('walker: a read that fails after a key press never reports the thumb as restored', async () => {
  const io = sliderIo(TRACK_2026_12, 2);
  const read = io.read;
  let n = 0;
  // The first read (start) works; the read after the first ArrowLeft returns null — the thumb
  // DID move to 1, but the walker cannot see it.
  io.read = async () => (n++ === 1 ? null : read());
  const r = await walkSliderToLevel(io, 'veryhigh');
  assert.notStrictEqual(r.status, 'selected');
  assert.notStrictEqual(r.status, 'not-offered');
  assert.notStrictEqual(r.restored, true);
});

t('adapter: a lost slider read is an adapter failure, not a clean "unsupported"', async () => {
  const p = sliderPage(TRACK_2026_12, 2);
  const ev = p.evaluate;
  let n = 0;
  p.evaluate = async () => (n++ === 1 ? null : ev());
  const r = await _test.applyLevelViaSlider(p, 'veryhigh');
  assert.strictEqual(r.result.unsupported, false);
  assert.strictEqual(r.result.menuOpened, false);
});

t('walker: the fast path does not confirm a target once a header on the way dropped the map', async () => {
  // Learned: Medium is at 1 ("6.2 Sol Medium") ... on the old track.
  await walkSliderToLevel(sliderIo(['6.2 Sol Instant', '6.2 Sol Light', '6.2 Sol High', '6.3 Astra Light', '6.3 Astra Medium', '6.3 Astra Pro'], 5), 'veryhigh');
  // Now the track changed: a Medium appeared at 1, left of the remembered "6.3 Astra Medium" at 4.
  // Start at the left, so the remembered route to index 4 passes the changed position 1.
  const io = sliderIo(TRACK_2026_12, 0);
  const r = await walkSliderToLevel(io, 'medium');
  assert.strictEqual(r.status, 'selected');
  assert.strictEqual(io.page.index, 1, 'must settle on the leftmost Medium after re-reading the track');
});

t('caption lines: without a popover root, an ancestor holding page text is not collected', () => {
  const ancestors = [
    { lines: ['Faster', 'Smarter'], textLength: 14, isRoot: false },
    { lines: ['Faster', 'Smarter', '6.2 Sol High'], textLength: 27, isRoot: false },
    // the conversation: long, with a label-shaped line in a message
    { lines: ['Faster', 'Smarter', '6.2 Sol High', '6.2 Sol Medium', 'ok'], textLength: 5000, isRoot: false },
  ];
  assert.deepStrictEqual(pickCaptionLines(ancestors, { inPopover: false }), ['Faster', 'Smarter', '6.2 Sol High']);
  // Inside a recognised popover root, every level up to the root counts.
  const rooted = [
    { lines: ['Faster', 'Smarter'], textLength: 14, isRoot: false },
    { lines: ['Faster', 'Smarter', '6.2 Sol High', 'Advanced'], textLength: 900, isRoot: true },
    { lines: ['page', '6.3 Astra Pro'], textLength: 9000, isRoot: false },
  ];
  assert.deepStrictEqual(pickCaptionLines(rooted, { inPopover: true }), ['Faster', 'Smarter', '6.2 Sol High', 'Advanced']);
  // Without a root the climb is also bounded in depth.
  const deep = Array.from({ length: 10 }, (_, i) => ({ lines: [`l${i}`], textLength: 10 + i, isRoot: false }));
  assert.ok(pickCaptionLines(deep, { inPopover: false }).length <= 4);
});

// ---------------------------------------------------------------------------
// extra_high: no position on the 2026-12 track; TIER_FALLBACK_EXTRA_HIGH=extended (production values)
// ---------------------------------------------------------------------------

t('extra_high with TIER_FALLBACK_EXTRA_HIGH=extended runs on extended, verified, marked fallback', async () => {
  _test.resetMenuFailures();
  const { tierAvailability } = require('../src/chatgpt-tiers');
  tierAvailability._reset();
  const p = sliderPage(TRACK_2026_12, 0);
  const levels = { 0: 'instant', 1: 'medium', 2: 'high', 4: 'medium', 5: 'pro' };
  const pill = () => ({ level: levels[p.index] || null, pillText: TRACK_2026_12[p.index].toLowerCase() });
  const calls = [];
  const degraded = [];
  const r = await _test.setThinkingMode(p, 'extra_high', {
    env: { TIER_FALLBACK_EXTRA_HIGH: 'extended' },
    settle: async () => {},
    readPill: async () => pill(),
    applyLevel: async (pp, level) => { calls.push(level); return (await _test.applyLevelViaSlider(pp, level)).result; },
    markDegraded: (reason) => degraded.push(reason),
  });
  assert.deepStrictEqual(calls, ['veryhigh', 'high']);
  assert.strictEqual(p.index, 2);
  assert.strictEqual(r.mode, 'extended');
  assert.strictEqual(r.verified, true);
  assert.strictEqual(r.requestedVerified, false);
  assert.deepStrictEqual(r.fallback, { from: 'extra_high', to: 'extended', reason: 'not-offered', verified: true });
  assert.deepStrictEqual(degraded, []);
  assert.strictEqual(_test.menuFailures(), 0);
  // Once the track is known the absent tier costs no key presses at all.
  const before = p.presses.length;
  const again = await _test.setThinkingMode(p, 'extra_high', {
    env: { TIER_FALLBACK_EXTRA_HIGH: 'extended' },
    settle: async () => {},
    readPill: async () => pill(),
    applyLevel: async (pp, level) => (await _test.applyLevelViaSlider(pp, level)).result,
    markDegraded: (reason) => degraded.push(reason),
  });
  assert.strictEqual(again.verified, true);
  assert.strictEqual(again.mode, 'extended');
  assert.strictEqual(p.presses.length, before, 'already on 6.2 Sol High: no walk');
  tierAvailability._reset();
});

// ---------------------------------------------------------------------------
// Codex result review of 2.18.3 (second pass)
// ---------------------------------------------------------------------------

t('a stranded walk is never verified, even when the pill reads as the target', async () => {
  _test.resetMenuFailures();
  const reads = [{ level: 'high', pillText: 'high' }, { level: 'medium', pillText: 'medium' }];
  await assert.rejects(
    _test.setThinkingMode({}, 'standard', {
      env: {},
      settle: async () => {},
      readPill: async () => (reads.length > 1 ? reads.shift() : reads[0]),
      applyLevel: async () => ({ menuOpened: false, clicked: false, unsupported: false, disabled: false, stranded: true }),
      markDegraded: () => {},
    }),
    (err) => err.code === 'server_error',
  );
});

t('index path: a read lost after a key press is a stranded slider', async () => {
  const p = sliderPage(['a', 'b', 'c', 'd', 'e'], 0, { captions: false });
  const ev = p.evaluate;
  let n = 0;
  p.evaluate = async () => (n++ === 1 ? null : ev());
  const r = await _test.applyLevelViaSlider(p, 'high');
  assert.strictEqual(r.handled, true);
  assert.strictEqual(r.result.clicked, false);
  assert.strictEqual(r.result.stranded, true);
  assert.strictEqual(r.result.menuOpened, false);
});

t('degradation counts a stranded walk and a known-wrong model on the same effort', async () => {
  await walkSliderToLevel(sliderIo(TRACK_2026_12, 0), 'veryhigh'); // learn the track
  _test.resetMenuFailures();
  await assert.rejects(_test.setThinkingMode({}, 'standard', {
    env: {},
    settle: async () => {},
    readPill: async () => ({ level: 'medium', pillText: '6.3 astra medium' }),
    applyLevel: async () => ({ menuOpened: false, clicked: false, unsupported: false, disabled: false, stranded: true }),
    markDegraded: () => {},
  }));
  assert.strictEqual(_test.menuFailures(), 1, 'stranded walk from "6.3 Astra Medium"');
  _test.resetMenuFailures();
  const r = await _test.setThinkingMode({}, 'standard', {
    env: {},
    settle: async () => {},
    readPill: async () => ({ level: 'medium', pillText: '6.3 astra medium' }),
    applyLevel: async () => ({ menuOpened: true, clicked: false, unsupported: false, disabled: false }),
    markDegraded: () => {},
  });
  assert.strictEqual(r.verified, false);
  assert.strictEqual(_test.menuFailures(), 1, 'switch away from the known-wrong model failed');
});

t('the fallback reason is why the REQUESTED tier was left, not the last hop', async () => {
  _test.resetMenuFailures();
  const { tierAvailability } = require('../src/chatgpt-tiers');
  tierAvailability._reset();
  let level = 'medium';
  const r = await _test.setThinkingMode({}, 'pro', {
    env: { TIER_FALLBACK_EXTRA_HIGH: 'extended', TIER_UNAVAILABLE_COOLDOWN_SEC: '0' },
    settle: async () => {},
    readPill: async () => ({ level, pillText: level }),
    applyLevel: async (_p, target) => {
      if (target === 'pro') return { menuOpened: true, clicked: false, unsupported: false, disabled: true, quotaHint: true };
      if (target === 'veryhigh') return { menuOpened: true, clicked: false, unsupported: true, disabled: false };
      level = target;
      return { menuOpened: true, clicked: true, unsupported: false, disabled: false };
    },
    markDegraded: () => {},
  });
  assert.strictEqual(r.mode, 'extended');
  assert.strictEqual(r.verified, true);
  assert.strictEqual(r.fallback.reason, 'quota');
  tierAvailability._reset();
});

(async () => {
  for (const fn of tests) await fn();
  console.log(`\n${passed} slider label tests passed`);
})().catch((err) => {
  console.error('FAIL:', err && err.message);
  console.error(err);
  process.exit(1);
});
