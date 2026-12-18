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
function sliderPage(labels, start, { stuck = false, captions = true } = {}) {
  let index = start;
  const presses = [];
  const state = () => ({
    native: false, min: 0, max: labels.length - 1, step: 1, value: index, index,
    positions: labels.length, valueText: '', label: '',
    captionLines: captions
      ? [labels[index], ...(/ pro$/i.test(labels[index]) ? ['Consumes usage faster'] : [])]
      : [],
  });
  return {
    presses,
    get index() { return index; },
    evaluate: async () => state(),
    keyboard: {
      press: async (k) => {
        presses.push(k);
        if (stuck) return;
        if (k === 'ArrowRight' && index < labels.length - 1) index++;
        if (k === 'ArrowLeft' && index > 0) index--;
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
      const parsed = pickSliderLabel(s.captionLines);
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
});

t('non-labels do not parse (an unreadable label must never pick a tier)', () => {
  for (const s of ['', 'Consumes usage faster', 'Select model', 'High', '6.2 Sol', '6.2 Sol Turbo', null]) {
    assert.strictEqual(parseSliderLabel(s), null, String(s));
  }
  assert.strictEqual(pickSliderLabel(['Consumes usage faster', '6.3 Astra Pro']).level, 'pro');
  assert.strictEqual(pickSliderLabel([]), null);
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

// ---------------------------------------------------------------------------
// Pill vs. slider: two positions share an effort word
// ---------------------------------------------------------------------------

t('pill "6.3 Astra Medium" is not "standard" once the track is known', async () => {
  // Nothing known yet: nothing contradicts the pill.
  assert.strictEqual(pillAgreesWithSlider('6.3 astra medium', 'medium'), true);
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

(async () => {
  for (const fn of tests) await fn();
  console.log(`\n${passed} slider label tests passed`);
})().catch((err) => {
  console.error('FAIL:', err && err.message);
  console.error(err);
  process.exit(1);
});
