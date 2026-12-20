import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCacheSummary, formatReferenceSummary, readReferenceSummary, encodeManualFeedRetry, decodeManualFeedRetry, nextBatchAdditionUndo, parseManualPreviewRevision } from './src/state/manualFeedSummary.js';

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

const referenceResponse = () => ({
  capability:'manual-feeds-v1', id:'feed',
  members:[
    {reference:{source:'google',id:'g1'},status:'resolved',observation:{position:0}},
    {reference:{source:'local',id:'l1'},status:'resolved',observation:{pool:'Scenic',position:1}}
  ],
  visibleCount:1, exclusionReasons:{rating:1}, scheduledCount:1
});

test('decodes a resolved mixed-source reference summary without changing its input', () => {
  const input = referenceResponse(), before = structuredClone(input);
  assert.deepEqual(readReferenceSummary(input, 'feed'), {
    members:input.members, count:2, resolved:2, missing:0, ambiguous:0, unavailable:0,
    local:1, visibleCount:1, exclusionReasons:{rating:1}, scheduledCount:1
  });
  assert.deepEqual(input, before);
});

test('decodes unresolved references without inventing visibility or schedule', () => {
  const input = referenceResponse();
  input.members[1] = {reference:{source:'local',id:'l1'},status:'missing'};
  input.visibleCount = null; input.exclusionReasons = null; delete input.scheduledCount;
  assert.deepEqual(readReferenceSummary(input, 'feed'), {
    members:input.members, count:2, resolved:1, missing:1, ambiguous:0, unavailable:0,
    local:1, visibleCount:null, exclusionReasons:null, scheduledCount:null
  });
});

test('rejects malformed members, duplicate references and inconsistent visibility', () => {
  const invalid = [
    {...referenceResponse(),id:'other'},
    {...referenceResponse(),members:[null]},
    {...referenceResponse(),members:[{reference:{source:'local',id:'l1'},status:'resolved',observation:{position:0}}]},
    {...referenceResponse(),members:[referenceResponse().members[0],referenceResponse().members[0]]},
    {...referenceResponse(),exclusionReasons:{rating:2}},
    {...referenceResponse(),visibleCount:3}
  ];
  invalid.forEach(input => assert.throws(() => readReferenceSummary(input, 'feed'), /References unavailable/));
});

test('keeps an invalid schedule separate from an invalid reference response', () => {
  [-1,2,'1'].forEach(scheduledCount =>
    assert.throws(() => readReferenceSummary({...referenceResponse(),scheduledCount}, 'feed'), /Schedule unavailable/));
});

test('a saved create retry retains only the bounded exact request', () => {
  const payload={requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Fixture feed',
    members:[{source:'google',id:'synthetic-google'},{source:'local',id:'synthetic-local'}],expected:'epoch:1:1.'+'a'.repeat(64)+'.'+'b'.repeat(64)};
  const before=structuredClone(payload), encoded=encodeManualFeedRetry(payload);
  assert.deepEqual(decodeManualFeedRetry(encoded),payload);
  assert.deepEqual(payload,before);
  assert.equal(JSON.parse(encoded).version,1);
});

test('a saved create retry refuses malformed, oversized or ambiguous records', () => {
  const good={requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Fixture feed',
    members:[{source:'google',id:'synthetic-google'}],expected:'epoch:1:1.'+'b'.repeat(64)};
  const invalid=[
    {...good,requestId:'not-a-uuid'}, {...good,name:' '}, {...good,name:'bad\nname'},
    {...good,expected:''}, {...good,expected:'epoch:1:1'}, {...good,extra:'unexpected'},
    {...good,members:[{source:'local',id:'synthetic-local'}],expected:'epoch:1:1.abcdef'},
    {...good,members:[]}, {...good,members:[good.members[0],good.members[0]]},
    {...good,members:[{source:'google',id:'synthetic',url:'not allowed'}]},
    {...good,members:[{source:'other',id:'synthetic'}]}
  ];
  invalid.forEach(payload=>assert.throws(()=>encodeManualFeedRetry(payload),/retry/i));
  const badLocal={...good,members:[{source:'local',id:'synthetic-local'}],expected:'epoch:bad'};
  ['not json',JSON.stringify({version:2,payload:good}),JSON.stringify({version:1,payload:good,extra:true}),
    JSON.stringify({version:1,payload:badLocal}),'x'.repeat(262145)]
    .forEach(value=>assert.throws(()=>decodeManualFeedRetry(value),/retry/i));
  const bounded='a'.repeat(191)+'.'+'b'.repeat(64);
  assert.equal(decodeManualFeedRetry(encodeManualFeedRetry({...good,expected:bounded})).expected.length,256);
  assert.throws(()=>encodeManualFeedRetry({...good,expected:'a'+bounded}),/retry/i);
});


test('batch undo retains each original source guard and updates only feed revision and total', () => {
  const first = {kind:'batch-add',members:[{source:'local',id:'local-1'}],sourceExpected:'original',previous:null};
  const last = {kind:'batch-add',members:[{source:'google',id:'g1'}],previous:first,revision:'old',total:3};
  const before=structuredClone(last);
  assert.deepEqual(nextBatchAdditionUndo(last,{revision:'new',total:2}),{...first,revision:'new',total:2});
  assert.equal(nextBatchAdditionUndo(first,{revision:'new',total:1}),null);
  assert.deepEqual(last,before);
});


test('manual preview revision requires all selected-source observations', () => {
  const local='a'.repeat(64),google='b'.repeat(64),base='fixture:1:1';
  const g=[{source:'google',id:'g'}],l=[{source:'local',id:'l'}],mixed=[...l,...g];
  assert.equal(parseManualPreviewRevision(base,g),null);
  assert.deepEqual(parseManualPreviewRevision(`${base}.${google}`,g),{control:base,local:null,google});
  assert.deepEqual(parseManualPreviewRevision(`${base}.${local}`,l),{control:base,local,google:null});
  assert.equal(parseManualPreviewRevision(`${base}.${local}`,mixed),null);
  assert.deepEqual(parseManualPreviewRevision(`${base}.${local}.${google}`,mixed),{control:base,local,google});
  for (const bad of ['',`${base}.bad`,`${base}.${local}.${google}.extra`]) {
    assert.equal(parseManualPreviewRevision(bad,mixed),null);
  }
});
