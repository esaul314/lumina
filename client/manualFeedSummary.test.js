import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCacheSummary, formatReferenceSummary } from './src/state/manualFeedSummary.js';

const base = {resolved:3,count:3,missing:0,ambiguous:0,unavailable:0,visibleCount:2,
  exclusionReasons:{rating:1},scheduledCount:1};
const prefix = '3 of 3 references resolved. Missing: 0 · ambiguous: 0 · source unavailable: 0.';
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

test('explains why unresolved references make the whole feed unavailable', () => {
  const message = 'At this check, the feed is unavailable for a fresh playback selection because a reference could not be resolved.';
  const incomplete = {...base,resolved:2,visibleCount:null,exclusionReasons:null,scheduledCount:null};
  [{missing:1}, {ambiguous:1}, {unavailable:1}].forEach(issue => {
    assert.ok(formatReferenceSummary({...incomplete,...issue}).includes(message));
  });
});

test('separates unchecked local references from Google cache failures', () => {
  const suffix = 'This does not validate image content, provider access or future playback; a missing cache file does not mean the original is deleted.';
  const variants = [
    [{total:3,nonempty:1,missing:1,unavailable:1,localNotChecked:1},
      `1 of 2 Google references have nonempty local cache files. Missing or empty: 1 · Google cache check unavailable: 0. 1 local reference was not checked. ${suffix}`],
    [{total:2,nonempty:0,missing:0,unavailable:2,localNotChecked:2},
      `No Google references to check. 2 local references were not checked. ${suffix}`],
    [{total:3,nonempty:1,missing:1,unavailable:1,localNotChecked:0},
      `1 of 3 Google references have nonempty local cache files. Missing or empty: 1 · Google cache check unavailable: 1. ${suffix}`]
  ];
  variants.forEach(([input, expected]) => assert.equal(formatCacheSummary(input), expected));
});
