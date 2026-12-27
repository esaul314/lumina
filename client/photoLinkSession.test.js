import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyPhotoLinkSession,changePhotoLinkDraft,canChangePhotoLinkDraft,photoLinkBusy,photoLinkAtRisk,photoLinkUncertain,createPhotoLinkId} from './src/state/permanentGallery.js';
test('photo-link IDs use secure browser randomness even without randomUUID',()=>{
  const random={getRandomValues:bytes=>{bytes.fill(0);return bytes;}};
  assert.equal(createPhotoLinkId(random),'00000000-0000-4000-8000-000000000000');
  assert.equal(createPhotoLinkId({}),null);
  assert.equal(createPhotoLinkId({getRandomValues:()=>{throw new Error('unavailable');}}),null);
});
const local={url:'/synthetic',title:'Local',pool:'A',exclusions:[]};
const capture={type:'capture',photo:local,scope:'A',scopeId:'local:A'};
test('link choices and unresolved writes are retained and reported as at risk',()=>{
  const empty=emptyPhotoLinkSession();assert.equal(photoLinkAtRisk(empty),false);
  const selected=changePhotoLinkDraft(empty,capture);assert.equal(photoLinkAtRisk(selected),true);
  assert.equal(photoLinkAtRisk({...selected,phase:'saved'}),false);
  assert.equal(photoLinkAtRisk({...empty,phase:'saving'}),true);
  assert.equal(photoLinkAtRisk({...empty,phase:'listing',attempt:{link:{id:'synthetic'}}}),true);
  assert.equal(photoLinkAtRisk({...empty,phase:'listing',removeId:'synthetic'}),true);
  assert.equal(photoLinkUncertain({...empty,phase:'listing',pendingFromUncertain:true}),true);
  assert.equal(photoLinkAtRisk({...empty,phase:'listing',pendingFromUncertain:true}),true);
});
test('busy or uncertain link operations cannot be silently replaced by a new choice',()=>{
  const selected=changePhotoLinkDraft(emptyPhotoLinkSession(),capture);
  for(const phase of ['checking','preparing','reviewing','saving','listing','removing','prepare-uncertain','save-uncertain','unlink-uncertain']){
    const current={...selected,phase};assert.equal(canChangePhotoLinkDraft(current),false);
    assert.equal(changePhotoLinkDraft(current,{type:'clear'}),current);
  }
  const cleared=changePhotoLinkDraft(selected,{type:'clear'});
  assert.equal(cleared.draft.local,null);assert.equal(cleared.epoch,selected.epoch+1);
});


test('a read-only saved-pair review is busy without creating write uncertainty',()=>{
  const empty=emptyPhotoLinkSession(), current={...empty,previewBusy:true};
  assert.equal(photoLinkBusy(current),true);assert.equal(canChangePhotoLinkDraft(current),false);
  assert.equal(changePhotoLinkDraft(current,{type:'clear'}),current);
  assert.equal(photoLinkUncertain(current),false);assert.equal(photoLinkAtRisk(current),false);
});
