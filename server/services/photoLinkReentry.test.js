const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhotoLinksStore, createPhotoLinksService } = require('./photoLinks.js');

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const local = n => ({source:'local',id:id(n)});
const google = {source:'google',id:'synthetic-google'};
const link = n => ({id:id(n),local:local(n+100),google:{source:'google',id:`google-${n}`},sourcePairFingerprint:'a'.repeat(64)});
function fixture(run) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-reentry-'));
  const jsonPath=path.join(dir,'collections.json');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[]}}));
  try { return run({jsonPath,store:createPhotoLinksStore({jsonPath})}); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

test('a new assertion requires an explicit source confirmation', () => fixture(({jsonPath,store}) => {
  const before=fs.readFileSync(jsonPath);
  assert.throws(()=>store.link(link(1),null),/confirm/i);
  assert.deepEqual(fs.readFileSync(jsonPath),before);
}));

test('a re-entrant link write cannot be lost by an earlier save', () => fixture(({store}) => {
  const outer=store.link(link(1),null,()=>{
    const inner=store.link(link(2),null,()=>true);
    assert.equal(inner.status,'created');
    return true;
  });
  assert.equal(outer.status,'conflict');
  assert.deepEqual(store.read().links,[link(2)]);
}));

test('confirmation checks the planned link even when the request object changes', () => fixture(({jsonPath,store}) => {
  const first=local(101), second=local(102);
  const owners={local:{status:'available',collections:{A:[
    {url:'photo-one',localReferenceId:first.id},{url:'photo-two',localReferenceId:second.id}
  ]}},google:{status:'available',items:[
    {id:google.id,url:'/api/google-photos/media/synthetic-google',googlePickerSessionId:'session',identitySourceUrls:[]}
  ]}};
  let mutate=false, request;
  const service=createPhotoLinksService({store,observeOwners:()=>owners,confirmLocalCollection:()=>{
    if (mutate) request.link.local.id=first.id;
    return true;
  }});
  const preview=service.preview(first,google);
  request={link:{id:id(3),local:{...second},google,sourcePairFingerprint:preview.sourcePairFingerprint},expected:preview.revision,
    localExpected:preview.localExpected,googleExpected:preview.googleExpected};
  mutate=true;
  const before=fs.readFileSync(jsonPath), result=service.link(request);
  assert.equal(result.status,'source-changed');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
}));
