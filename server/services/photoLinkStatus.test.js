const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhotoLinksStore, createPhotoLinksService } = require('./photoLinks.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google',id:'synthetic'};
const id = '00000000-0000-4000-8000-000000000202';
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-status-'));
  const jsonPath = path.join(dir,'collections.json');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[]}}));
  const store = createPhotoLinksStore({jsonPath});
  let owners = {local:{status:'available',collections:{A:[{url:'synthetic',localReferenceId:local.id}]}},
    google:{status:'available',items:[{id:'synthetic',url:'/api/google-photos/media/synthetic',googlePickerSessionId:'session',identitySourceUrls:[]}]}};
  let confirmed = true, reads = 0;
  const service = createPhotoLinksService({store,observeOwners:()=>{reads++;return owners;},confirmLocalCollection:()=>confirmed});
  try { return run({store,service,owners:()=>owners,update:value=>{owners=value;},confirm:value=>{confirmed=value;},reads:()=>reads}); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
const save = service => {
  const p = service.preview(local,google);
  return service.link({link:{id,local,google,sourcePairFingerprint:p.sourcePairFingerprint},expected:p.revision,
    localExpected:p.localExpected,googleExpected:p.googleExpected});
};

test('status observes a saved pair on demand without mutating it', () => fixture(({store,service}) => {
  const created = save(service), before = store.read();
  assert.deepEqual(service.status(id),{status:'observed',descriptions:{local:{title:'Untitled photo',pool:'A'},google:{title:'Untitled photo'}}});
  assert.deepEqual(store.read(),before);
  assert.equal(created.status,'created');
}));

test('missing, changed or unconfirmed sources leave the relationship for review', () => fixture(({store,service,owners,update,confirm}) => {
  const created = save(service), before = store.read(), changed = structuredClone(owners());
  changed.local.collections.A[0].url = 'different-photo'; update(changed);
  assert.equal(service.status(id).status,'needs-review');
  update({local:{status:'unavailable'},google:{status:'unavailable'}});
  assert.deepEqual(service.status(id),{status:'needs-review',descriptions:null});
  confirm(false);
  assert.deepEqual(service.status(id),{status:'needs-review',descriptions:null});
  assert.deepEqual(store.read(),before);
  assert.equal(service.unlink(id,created.document.revision).status,'removed');
}));

test('status exposes only current source labels for a saved pair', () => fixture(({service,owners}) => {
  owners().local.collections.A[0].title = 'Local fixture';
  owners().google.items[0].title = 'Google fixture';
  save(service);
  const status = service.status(id);
  assert.equal(status.status,'observed');
  assert.deepEqual(status.descriptions,{local:{title:'Local fixture',pool:'A'},google:{title:'Google fixture'}});
  assert.doesNotMatch(JSON.stringify(status),/session|synthetic\/media/);
}));

test('an unknown link is reported missing without reading source owners', () => fixture(({service,reads}) => {
  const before = reads();
  assert.deepEqual(service.status(id),{status:'missing'});
  assert.equal(reads(),before);
}));
