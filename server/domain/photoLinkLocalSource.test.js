const test = require('node:test');
const assert = require('node:assert/strict');
const { observePhotoLinkSources, photoLinkSourceStatus } = require('./photoLinks.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google',id:'synthetic'};
const owners = () => ({local:{status:'available',collections:{A:[
  {url:'https://one.invalid/photo',localReferenceId:local.id,rating:3}
]}},google:{status:'available',items:[
  {id:'synthetic',url:'/api/google-photos/media/synthetic',googlePickerSessionId:'synthetic-session',identitySourceUrls:[]}
]}});
const linked = current => ({
  id:'00000000-0000-4000-8000-000000000202',local,google,
  sourcePairFingerprint:observePhotoLinkSources(local,google,current).sourcePairFingerprint
});

test('a changed local source requires review even when the occurrence ID remains', () => {
  const current = owners(), link = linked(current), changed = structuredClone(current);
  changed.local.collections.A[0].url = 'https://different.invalid/photo';
  assert.equal(photoLinkSourceStatus(link,changed),'needs-review');
});

test('a rating edit alone does not change the saved source assertion', () => {
  const current = owners(), link = linked(current), changed = structuredClone(current);
  changed.local.collections.A[0].rating = 9;
  assert.equal(photoLinkSourceStatus(link,changed),'observed');
});
