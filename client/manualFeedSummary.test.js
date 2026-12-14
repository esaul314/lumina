import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReferenceSummary } from './src/state/manualFeedSummary.js';

const base = {resolved:2,count:3,missing:1,ambiguous:0,unavailable:0,visibleCount:2,
  exclusionReasons:{rating:1},scheduledCount:1};
const prefix = '2 of 3 references resolved. Missing: 1 · ambiguous: 0 · source unavailable: 0.';
const suffix = 'This does not verify photo files or provider connectivity; time, preferences and other feeds can change playback.';

test('summarizes visibility, exclusions and a partially matching schedule', () => {
  assert.equal(formatReferenceSummary(base), `${prefix} 2 of 3 currently visible in this feed alone. Excluded: 1 rated 1. Smart rotation: 1 of 2 currently match their schedules; manual Next/Previous can differ. ${suffix}`);
});
test('distinguishes unavailable visibility, unavailable schedule and full schedule', () => {
  const variants = [
    [{...base,visibleCount:null,exclusionReasons:null,scheduledCount:null}, `${prefix} Feed visibility unavailable. ${suffix}`],
    [{...base,scheduledCount:null}, `${prefix} 2 of 3 currently visible in this feed alone. Excluded: 1 rated 1. Smart-rotation schedule check unavailable. ${suffix}`],
    [{...base,scheduledCount:2}, `${prefix} 2 of 3 currently visible in this feed alone. Excluded: 1 rated 1. ${suffix}`]
  ];
  variants.forEach(([input, expected]) => assert.equal(formatReferenceSummary(input), expected));
});
