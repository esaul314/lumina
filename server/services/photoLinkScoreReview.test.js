const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createPhotoLinksStore,createPhotoLinksService} = require('./photoLinks.js');

const local={source:'local',id:'00000000-0000-4000-8000-000000000202'};
const google={source:'google',id:'fixture-google'};
const id='00000000-0000-4000-8000-000000000303', missing='00000000-0000-4000-8000-000000000404';
const googleRow=(id,rating)=>({id,url:`/api/google-photos/media/${id}?w=2560&h=1440`,title:`Source ${id}`,
  rating,googlePickerSessionId:'PRIVATE-SESSION',identitySourceUrls:[]});

function fixture(run) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-score-review-')),file=path.join(dir,'collections.json');
  let current={local:{status:'available',collections:{A:[
    {url:'https://fixture.invalid/shared',title:'First',rating:2,localReferenceId:'00000000-0000-4000-8000-000000000101'},
    {url:'https://fixture.invalid/shared',title:'Second',rating:8,localReferenceId:local.id}
  ]}},google:{status:'available',items:[googleRow(google.id,4)]}};
  fs.writeFileSync(file,JSON.stringify({feeds:current.local.collections,privatePhotoComments:{secret:'PRIVATE-NOTE'}}));
  const store=createPhotoLinksStore({jsonPath:file});let confirmed=true,reads=0,onObserve=()=>{};
  const service=createPhotoLinksService({store,confirmLocalCollection:()=>confirmed,observeOwners:()=>{reads++;onObserve();return current;}});
  const preview=service.preview(local,google),saved=service.link({link:{id,local,google,sourcePairFingerprint:preview.sourcePairFingerprint},
    expected:preview.revision,localExpected:preview.localExpected,googleExpected:preview.googleExpected});
  assert.equal(saved.status,'created');
  try {return run({file,store,service,revision:saved.document.revision,owners:()=>current,
    update:value=>{current=value;},confirm:value=>{confirmed=value;},reads:()=>reads,whenObserved:fn=>{onObserve=fn;}});}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
}

test('explicit score read returns only the two referenced scores without a write',()=>fixture(f=>{
  const before=fs.readFileSync(f.file),owners=structuredClone(f.owners());
  const view=f.service.reviewScores(id,f.revision);
  assert.deepEqual(view,{status:'ready',descriptions:{local:{title:'Second',pool:'A'},google:{title:'Source fixture-google'}},
    scores:{local:{state:'scored',value:8},google:{state:'scored',value:4}}});
  assert.doesNotMatch(JSON.stringify(view),/PRIVATE-NOTE|PRIVATE-SESSION|fixture\.invalid|api\/google|sourcePairFingerprint|localExpected|googleExpected/);
  assert.deepEqual(fs.readFileSync(f.file),before);assert.deepEqual(f.owners(),owners);
  assert.doesNotMatch(JSON.stringify(f.service.reviewSaved(id,f.revision)),/scores|rating/,'the existing preview remains score-free');
}));

test('missing and stale saved links do not inspect owners or return partial scores',()=>fixture(f=>{
  const reads=f.reads(),before=fs.readFileSync(f.file);
  assert.deepEqual(f.service.reviewScores(missing,f.revision),{status:'missing'});
  assert.deepEqual(f.service.reviewScores(id,'00000000-0000-4000-8000-000000000505'),{status:'conflict'});
  assert.equal(f.reads(),reads);assert.deepEqual(fs.readFileSync(f.file),before);
}));

test('changed, ambiguous, unavailable and asynchronous observations fail closed',()=>fixture(f=>{
  const before=fs.readFileSync(f.file),original=structuredClone(f.owners());
  const changed=structuredClone(original);changed.local.collections.A[1].url='https://fixture.invalid/changed';f.update(changed);
  assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});
  const duplicate=structuredClone(original);duplicate.google.items.push({...duplicate.google.items[0]});f.update(duplicate);
  assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});
  const unavailable=structuredClone(original);unavailable.local={status:'unavailable'};f.update(unavailable);
  assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});
  f.update(original);f.confirm(false);assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});
  f.confirm(Promise.resolve(true));assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});
  f.confirm(true);f.update(Promise.resolve(original));assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});
  assert.deepEqual(fs.readFileSync(f.file),before);
}));

test('a re-entrant unlink prevents releasing a stale score comparison',()=>fixture(f=>{
  f.whenObserved(()=>{f.whenObserved(()=>{});assert.equal(f.store.unlink(id,f.revision).status,'removed');});
  assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'conflict'});
  assert.equal(f.store.read().links.length,0);
}));

test('score changes are fresh observations and do not alter the saved link',()=>fixture(f=>{
  const before=fs.readFileSync(f.file),source=f.owners();source.local.collections.A[1].rating=9;source.google.items[0].rating=1;
  const result=f.service.reviewScores(id,f.revision);
  assert.deepEqual(result.scores,{local:{state:'scored',value:9},google:{state:'scored',value:1}});
  assert.deepEqual(fs.readFileSync(f.file),before);
}));

test('each saved edge compares its own Google reference even when the local reference is shared',()=>fixture(f=>{
  const other={source:'google',id:'fixture-other'},otherId='00000000-0000-4000-8000-000000000606';
  f.owners().google.items.push(googleRow(other.id,10));
  const preview=f.service.preview(local,other),saved=f.service.link({link:{id:otherId,local,google:other,sourcePairFingerprint:preview.sourcePairFingerprint},
    expected:preview.revision,localExpected:preview.localExpected,googleExpected:preview.googleExpected});
  assert.equal(saved.status,'created');const revision=saved.document.revision;
  assert.equal(f.service.reviewScores(id,revision).scores.google.value,4);
  assert.equal(f.service.reviewScores(otherId,revision).scores.google.value,10);
}));


test('re-entrant score reads invalidate both observations',()=>fixture(f=>{
  let nested;f.whenObserved(()=>{f.whenObserved(()=>{});nested=f.service.reviewScores(id,f.revision);});
  assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'conflict'});
  assert.deepEqual(nested,{status:'conflict'});
}));

test('a rejected lazy thenable is not invoked by score admission',async()=>{
  let calls=0;const lazy={then(){calls++;}};
  fixture(f=>{f.update(lazy);assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
});


test('a rejected native promise remains unavailable without an unhandled rejection',async()=>{
  fixture(f=>{f.confirm(Promise.reject(new Error('synthetic rejected confirmation')));
    assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});});
  await new Promise(resolve=>setImmediate(resolve));
});


test('rejecting a fulfilled native promise does not assimilate its later lazy value',async()=>{
  let calls=0;const value={},promise=Promise.resolve(value);value.then=()=>{calls++;};
  fixture(f=>{f.update(promise);assert.deepEqual(f.service.reviewScores(id,f.revision),{status:'source-changed'});});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
});
