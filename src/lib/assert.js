// Real Node's assert module is itself a callable function that also has
// methods hanging off it (assert(x), assert.strictEqual(a, b), ...) -
// same shape here, since a JS function is already an object and can
// carry its own properties for free, no special trick needed.
// Simplified vs real Node: no AssertionError class (plain Error), no
// assert.deepEqual (loose)/assert.notStrictEqual/etc. - just the
// handful actually useful for a learning project's own sanity checks.

function assert(value, message) {
  if (!value) throw new Error(message || "Assertion failed");
}

assert.ok = assert;

assert.strictEqual = function (actual, expected, message) {
  if (actual !== expected) {
    throw new Error(
      message || `Expected ${JSON.stringify(actual)} to strictly equal ${JSON.stringify(expected)}`
    );
  }
};

// "Deep" via JSON.stringify comparison - a real shortcut, not a real
// structural-equality algorithm (misses key order sensitivity, doesn't
// handle undefined/functions/circular references the way real Node's
// does) - good enough for comparing plain data (the kind readFile/JSON
// parsing in this project actually produces).
assert.deepStrictEqual = function (actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(message || `Expected ${a} to deep-equal ${e}`);
  }
};

assert.throws = function (fn, message) {
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = true;
  }
  if (!threw) throw new Error(message || "Expected function to throw");
};

module.exports = assert;
