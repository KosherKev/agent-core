import { test } from 'node:test';
import assert from 'node:assert/strict';

// Proof artifact for gateway decision 9. This test fails on purpose so that a pull request carrying it is red.
// It must never be merged.
test('deliberately failing test (proof artifact, never merge)', () => {
  assert.equal(1 + 1, 3);
});
