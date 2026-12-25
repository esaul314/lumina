const test = require('node:test');
const assert = require('node:assert/strict');
const { observePhotoLinkSources, photoLinkSourceStatus } = require('./photoLinks.js');

const local = {source:'local', id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google', id:'synthetic-google-id'};
const owners = () => ({
  local:{status:'available',collections:{Pool:[{url:'https://local.invalid/photo',localReferenceId:local.id,rating:3}]}},
  google:{status:'available',items:[{id:google.id,url:'/api/google-photos/media/synthetic-google-id',
    googlePickerSessionId:'private-synthetic-session',identitySourceUrls:[],googleBaseUrl:'https://private.invalid/photo',rating:7}]}
});

test('an explicit pair receives private change observations, never source data', () => {
  assert.equal(typeof observePhotoLinkSources, 'function');
  const current = owners(), before = structuredClone(current);
  const observation = observePhotoLinkSources(local, google, current);
  assert.ok(observation);
  for (const field of ['localExpected','googleExpected','sourcePairFingerprint']) {
    assert.match(observation[field], /^[a-f0-9]{64}$/);
  }
  assert.doesNotMatch(JSON.stringify(observation), /private-synthetic-session|https:|Pool/);
  assert.deepEqual(current,before);
  assert.deepEqual(observePhotoLinkSources(local, google, current), observation);
});

test('missing, unavailable and ambiguous source owners fail closed', () => {
  const cases = [];
  const missingLocal = owners(); missingLocal.local.collections.Pool = []; cases.push(missingLocal);
  const duplicateLocal = owners(); duplicateLocal.local.collections.Pool.push({...duplicateLocal.local.collections.Pool[0]}); cases.push(duplicateLocal);
  const missingGoogle = owners(); missingGoogle.google.items = []; cases.push(missingGoogle);
  const duplicateGoogle = owners(); duplicateGoogle.google.items.push({...duplicateGoogle.google.items[0]}); cases.push(duplicateGoogle);
  const unavailable = owners(); unavailable.google = {status:'unavailable'}; cases.push(unavailable);
  const missingSession = owners(); delete missingSession.google.items[0].googlePickerSessionId; cases.push(missingSession);
  for (const current of cases) assert.equal(observePhotoLinkSources(local, google, current), null);
  assert.equal(observePhotoLinkSources(google, local, owners()), null);
});

test('source changes require a fresh observation; source-owned ratings stay independent', () => {
  const current = owners(), first = observePhotoLinkSources(local, google, current);
  assert.ok(first);
  const ratings = structuredClone(current);
  ratings.google.items[0].rating = 1;
  assert.deepEqual(observePhotoLinkSources(local, google, ratings), first);
  const changedGoogle = structuredClone(current);
  changedGoogle.google.items[0].googlePickerSessionId = 'another-synthetic-session';
  const next = observePhotoLinkSources(local, google, changedGoogle);
  assert.notEqual(next.googleExpected, first.googleExpected);
  assert.notEqual(next.sourcePairFingerprint, first.sourcePairFingerprint);
  const changedLocal = structuredClone(current);
  changedLocal.local.collections.Pool[0].rating = 9;
  assert.notEqual(observePhotoLinkSources(local, google, changedLocal).localExpected, first.localExpected);
});

test('changed Google source aliases invalidate the preview observation', () => {
  const current=owners();
  current.google.items[0].identitySourceUrls=['/api/google-photos/media/synthetic-google-id','https://private.invalid/photo'];
  const first=observePhotoLinkSources(local,google,current);assert.ok(first);
  const changed=structuredClone(current);changed.google.items[0].identitySourceUrls[0]+='?variant=2';
  const next=observePhotoLinkSources(local,google,changed);assert.ok(next);
  assert.notEqual(next.googleExpected,first.googleExpected);
});

test('conflicting Google proxy aliases are unavailable, not identity proof', () => {
  const current=owners();current.google.items[0].identitySourceUrls=['/api/google-photos/media/different-id'];
  assert.equal(observePhotoLinkSources(local,google,current),null);
  const cross=owners();cross.google.items[0].identitySourceUrls=[];
  cross.google.items.push({id:'other-id',url:'/api/google-photos/media/other-id',googlePickerSessionId:'other-session',
    identitySourceUrls:['/api/google-photos/media/synthetic-google-id']});
  assert.equal(observePhotoLinkSources(local,google,cross),null);
});

test('saved assertions remain recorded when a source is missing or changes', () => {
  assert.equal(typeof photoLinkSourceStatus, 'function');
  const current = owners(), source = observePhotoLinkSources(local, google, current);
  const link = {id:'00000000-0000-4000-8000-000000000202',local,google,sourcePairFingerprint:source.sourcePairFingerprint};
  assert.equal(photoLinkSourceStatus(link,current), 'observed');
  const changed = structuredClone(current);
  changed.google.items[0].googlePickerSessionId = 'changed-session';
  assert.equal(photoLinkSourceStatus(link,changed), 'needs-review');
  const missing = structuredClone(current);
  missing.local.collections.Pool = [];
  assert.equal(photoLinkSourceStatus(link,missing), 'needs-review');
  assert.equal(link.sourcePairFingerprint,source.sourcePairFingerprint);
});
