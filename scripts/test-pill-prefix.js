// The model name in front of the tier ("6.2 Sol High") is stripped before the tier is matched.
const test = require('node:test');
const assert = require('node:assert/strict');
const { _test: { LEVEL_MATCH, PILL_MODEL_PREFIX } } = require('../src/chatgpt');

// Same steps as readPillLevel: the text as is, then without the model prefix.
const levelOf = (label) => {
  const text = label.toLowerCase();
  for (const candidate of [text, text.replace(PILL_MODEL_PREFIX, '')]) {
    const hit = Object.entries(LEVEL_MATCH).find(([, re]) => re.test(candidate));
    if (hit) return hit[0];
  }
  return null;
};

for (const [label, level] of [
  ['6.2 Pro Extended', 'pro'], ['6.2 Pro расширенный', 'pro'], ['6.2 Extra High', 'veryhigh'], ['6.2 Very high', 'veryhigh'],
  ['6 Pro', 'pro'], ['Pro Extended', 'pro'], ['6.3 Astra Pro', 'pro'], ['6.3 Astra Pro Extended', 'pro'],
  ['6.2 Sol High', 'high'], ['6.2 High', 'high'], ['5.6 Pro High', 'high'], ['5.6 Sol Extra High', 'veryhigh'],
  ['GPT-5.6 Sol Very high', 'veryhigh'], ['5.6 Sol Очень высокий', 'veryhigh'], ['6.2 Sol Instant', 'instant'], ['Select model', null],
]) {
  test(label + ' → ' + level, () => assert.equal(levelOf(label), level));
}

test('a model-prefixed label is still recognised as prefixed', () => {
  for (const label of ['6.2 Pro Extended', '6 Pro', '5.6 Sol High']) assert.ok(PILL_MODEL_PREFIX.test(label), label);
  assert.equal(PILL_MODEL_PREFIX.test('Pro Extended'), false);
});
