import test from 'node:test';
import assert from 'node:assert/strict';
import * as links from './src/state/permanentGallery.js';

const id='00000000-0000-4000-8000-000000000201';
const document={revision:'00000000-0000-4000-8000-000000000202',links:[{id}]};

test('a pending follow-up cannot dismiss an uncertain exact retry',()=>{
  assert.equal(typeof links.dismissPhotoLinkUncertainty,'function');
  const uncertain={...links.emptyPhotoLinkSession(),phase:'save-uncertain',attempt:{link:{id}}};
  assert.equal(links.dismissPhotoLinkUncertainty(uncertain,true),uncertain);
  const listing={...uncertain,phase:'listing',pendingFromUncertain:true};
  assert.equal(links.dismissPhotoLinkUncertainty(listing,false),listing);
  assert.equal(links.dismissPhotoLinkUncertainty(uncertain,false).attempt,null);
});

test('pending review actions cannot restore approval onto a refreshed list',()=>{
  assert.equal(typeof links.changePhotoLinkReview,'function');
  assert.equal(typeof links.applyPhotoLinkList,'function');
  const listed={...links.emptyPhotoLinkSession(),...document};
  const reviewed=links.changePhotoLinkReview(listed,{type:'open',id,revision:document.revision},false);
  const approved=links.changePhotoLinkReview(reviewed,{type:'verify',id,revision:document.revision,value:true},false);
  assert.equal(approved.unlinkVerified,true);
  assert.equal(links.changePhotoLinkReview(approved,{type:'verify',id,revision:document.revision,value:true},true),approved);
  const busy={...approved,phase:'listing'};
  assert.equal(links.changePhotoLinkReview(busy,{type:'open',id,revision:document.revision},false),busy);
  const refreshed=links.applyPhotoLinkList(approved,{...document,revision:'00000000-0000-4000-8000-000000000203'},'idle');
  assert.equal(refreshed.removeId,null);assert.equal(refreshed.unlinkVerified,false);
  assert.equal(links.changePhotoLinkReview(refreshed,{type:'open',id,revision:document.revision},false),refreshed);
  const uncertain={...approved,phase:'unlink-uncertain'};
  const checked=links.applyPhotoLinkList(uncertain,document,'unlink-uncertain');
  assert.equal(checked.removeId,id);assert.equal(checked.unlinkVerified,false);
});

test('a saved-link read cannot resolve uncertain local preparation',()=>{
  assert.equal(typeof links.applyPhotoLinkList,'function');
  const state={...links.emptyPhotoLinkSession(),phase:'prepare-uncertain'};
  const result=links.applyPhotoLinkList(state,{revision:null,links:[]},'prepare-uncertain');
  assert.equal(result.phase,'prepare-uncertain');assert.match(result.notice,/still unconfirmed/);
});
