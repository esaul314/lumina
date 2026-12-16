import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStoredPhotoCounts, buildUsablePhotoCounts, isPoolAtTarget } from './src/state/poolCounts.js';

test('pool target warnings use only valid reported entry counts and targets', () => {
  const counts = buildStoredPhotoCounts([
    { name: 'Below', photosCount: 11 },
    { name: 'At', photosCount: 12 },
    { name: 'Above', photosCount: 14 },
    { name: 'Zero', photosCount: 0 },
    { name: 'Invalid', photosCount: -1 },
    { name: 'String', photosCount: '12' },
    { name: 'Fraction', photosCount: 12.5 },
    null
  ]);
  assert.deepEqual(counts, { Below: 11, At: 12, Above: 14, Zero: 0 });
  assert.deepEqual(buildStoredPhotoCounts(null), {});
  assert.deepEqual(buildUsablePhotoCounts([
    { name: 'Empty', usablePhotosCount: 0, photosCount: 12 },
    { name: 'Usable', usablePhotosCount: 4, photosCount: 12 },
    { name: 'Invalid', usablePhotosCount: -1 }
  ]), { Empty: 0, Usable: 4 });
  assert.equal(isPoolAtTarget(counts.Below, 12), false);
  assert.equal(isPoolAtTarget(counts.At, 12), true);
  assert.equal(isPoolAtTarget(counts.Above, 12), true);
  for (const target of [undefined, null, '', '12', 0, 11, 10001, Infinity]) {
    assert.equal(isPoolAtTarget(12, target), false);
  }
  assert.equal(isPoolAtTarget(undefined, 12), false);
});
