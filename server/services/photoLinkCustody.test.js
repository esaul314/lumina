const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { createPhotoLinksStore, createPhotoLinksService } = require('./photoLinks.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google',id:'synthetic'};
const linkId = '00000000-0000-4000-8000-000000000202';
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-custody-'));
  const jsonPath = path.join(dir,'collections.json');
  const collections = {A:[{url:'synthetic-photo',localReferenceId:local.id,rating:4}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:collections}));
  const owners = {local:{status:'available',collections},google:{status:'available',items:[
    {id:'synthetic',url:'/api/google-photos/media/synthetic',googlePickerSessionId:'synthetic-session',identitySourceUrls:[]}
  ]}};
  const store = createPhotoLinksStore({jsonPath});
  try { return run({jsonPath,collections,owners,store}); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
const requestFrom = preview => ({link:{id:linkId,local,google,sourcePairFingerprint:preview.sourcePairFingerprint},
  expected:preview.revision,localExpected:preview.localExpected,googleExpected:preview.googleExpected});

test('a disk change after preview is refused instead of being overwritten', () => fixture(({jsonPath,collections,owners,store}) => {
  const service = createPhotoLinksService({store,observeOwners:()=>owners,
    confirmLocalCollection:()=>isDeepStrictEqual(JSON.parse(fs.readFileSync(jsonPath)).feeds,collections)});
  const preview = service.preview(local,google);
  assert.equal(preview.status,'ready');
  const changed = {feeds:{A:[{...collections.A[0],rating:9}]}};
  fs.writeFileSync(jsonPath,JSON.stringify(changed));
  const before = fs.readFileSync(jsonPath);
  assert.equal(service.link(requestFrom(preview)).status,'source-changed');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
}));

test('an unexpectedly asynchronous custody confirmation never admits a write', () => fixture(({jsonPath,owners,store}) => {
  const good = createPhotoLinksService({store,observeOwners:()=>owners,confirmLocalCollection:()=>true});
  const request = requestFrom(good.preview(local,google)), before = fs.readFileSync(jsonPath);
  const asyncConfirmation = createPhotoLinksService({store,observeOwners:()=>owners,confirmLocalCollection:()=>Promise.resolve(true)});
  assert.equal(asyncConfirmation.preview(local,google).status,'unavailable');
  assert.equal(asyncConfirmation.link(request).status,'source-changed');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
}));
