const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhotoLinksStore, createPhotoLinksService } = require('./photoLinks.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google',id:'synthetic-google'};
const id = '00000000-0000-4000-8000-000000000202';
const absent = '00000000-0000-4000-8000-000000000303';
const localUrl = 'https://images.example.test/local.jpg';
const googleUrl = '/api/google-photos/media/synthetic-google?w=2560&h=1440';

function fixture(run, {localImage=localUrl, googleImage=googleUrl} = {}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-saved-link-preview-'));
  const jsonPath=path.join(dir,'collections.json');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[]},privatePhotoComments:{secret:'PRIVATE-NOTE'}}));
  const store=createPhotoLinksStore({jsonPath});
  let current={local:{status:'available',collections:{A:[{url:localImage,localReferenceId:local.id,title:'Local fixture',rating:7}]}},
    google:{status:'available',items:[{id:google.id,url:googleImage,title:'Google fixture',
      googlePickerSessionId:'PRIVATE-SESSION',identitySourceUrls:[],googleBaseUrl:'PRIVATE-PROVIDER-URL'}]}};
  let confirmed=true, reads=0, onObserve=()=>{};
  const service=createPhotoLinksService({store,confirmLocalCollection:()=>confirmed,
    observeOwners:()=>{reads++;onObserve();return current;}});
  const preview=service.preview(local,google);
  const saved=service.link({link:{id,local,google,sourcePairFingerprint:preview.sourcePairFingerprint},expected:preview.revision,
    localExpected:preview.localExpected,googleExpected:preview.googleExpected});
  assert.equal(saved.status,'created');
  try {return run({store,service,jsonPath,revision:saved.document.revision,owners:()=>current,
    update:value=>{current=value;},confirm:value=>{confirmed=value;},reads:()=>reads,whenObserved:fn=>{onObserve=fn;}});}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
}

test('explicit saved-pair review returns only source-qualified preview addresses without a write',()=>fixture(f=>{
  const bytes=fs.readFileSync(f.jsonPath), before=structuredClone(f.owners());
  const value=f.service.reviewSaved(id,f.revision);
  assert.deepEqual(value,{status:'ready',descriptions:{local:{title:'Local fixture',pool:'A'},google:{title:'Google fixture'}},
    previews:{local:localUrl,google:googleUrl}});
  assert.doesNotMatch(JSON.stringify(value),/PRIVATE-NOTE|PRIVATE-SESSION|PRIVATE-PROVIDER-URL|rating/);
  assert.doesNotMatch(JSON.stringify(f.service.status(id)),/images\.example|api\/google|PRIVATE/,'ordinary status remains label-only');
  assert.deepEqual(fs.readFileSync(f.jsonPath),bytes);assert.deepEqual(f.owners(),before);
}));

test('missing and stale links never return a preview or inspect sources unnecessarily',()=>fixture(f=>{
  const reads=f.reads();
  assert.deepEqual(f.service.reviewSaved(absent,f.revision),{status:'missing'});
  assert.deepEqual(f.service.reviewSaved(id,'00000000-0000-4000-8000-000000000404'),{status:'conflict'});
  assert.equal(f.reads(),reads);
}));

test('changed, ambiguous and unconfirmed source observations refuse the saved-pair review',()=>fixture(f=>{
  const before=fs.readFileSync(f.jsonPath), original=structuredClone(f.owners());
  const changed=structuredClone(original);changed.local.collections.A[0].url='https://images.example.test/different.jpg';f.update(changed);
  assert.deepEqual(f.service.reviewSaved(id,f.revision),{status:'source-changed'});
  const duplicate=structuredClone(original);duplicate.google.items.push({...duplicate.google.items[0]});f.update(duplicate);
  assert.deepEqual(f.service.reviewSaved(id,f.revision),{status:'source-changed'});
  f.update(original);f.confirm(false);
  assert.deepEqual(f.service.reviewSaved(id,f.revision),{status:'source-changed'});
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}));

test('unsupported image addresses are omitted instead of disclosing credentials or fetching a provider',()=>fixture(f=>{
  const value=f.service.reviewSaved(id,f.revision);
  assert.equal(value.status,'ready');assert.deepEqual(value.previews,{local:null,google:null});
  assert.doesNotMatch(JSON.stringify(value),/password|outside\.invalid/);
},{localImage:'https://user:password@images.example.test/photo.jpg',googleImage:'https://outside.invalid/provider.jpg'}));

test('a re-entrant removal invalidates an in-flight source observation',()=>fixture(f=>{
  f.whenObserved(()=>{f.whenObserved(()=>{});assert.equal(f.store.unlink(id,f.revision).status,'removed');});
  assert.deepEqual(f.service.reviewSaved(id,f.revision),{status:'conflict'});
  assert.equal(f.store.read().links.length,0);
}));
