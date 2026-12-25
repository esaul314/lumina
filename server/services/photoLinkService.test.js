const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhotoLinksStore, createPhotoLinksService } = require('./photoLinks.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google',id:'synthetic-google-id'};
const id = '00000000-0000-4000-8000-000000000202';
const owners = () => ({
  local:{status:'available',collections:{Pool:[{url:'https://local.invalid/photo',localReferenceId:local.id}]}},
  google:{status:'available',items:[{id:google.id,url:'/api/google-photos/media/synthetic-google-id',googlePickerSessionId:'private-session',identitySourceUrls:[]}]}
});
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-link-service-'));
  const jsonPath = path.join(dir, 'collections.json');
  fs.writeFileSync(jsonPath, JSON.stringify({feeds:{Pool:[]}}));
  const store = createPhotoLinksStore({jsonPath});
  let current = owners(), diskMatches = true, observations = 0;
  const service = createPhotoLinksService({
    store,
    observeOwners() { observations++; return current; },
    confirmLocalCollection() { return diskMatches; }
  });
  try {
    return run({jsonPath,store,service,source:value => {current = value;},
      matching:value => {diskMatches = value;},count:() => observations});
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
const requestFrom = preview => ({
  link:{id,local,google,sourcePairFingerprint:preview.sourcePairFingerprint},
  expected:preview.revision, localExpected:preview.localExpected, googleExpected:preview.googleExpected
});

test('preview is read-only and explicit save records only the reviewed pair', () => fixture(({jsonPath,service}) => {
  const before = fs.readFileSync(jsonPath), preview = service.preview(local, google);
  assert.equal(preview.status,'ready');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
  assert.doesNotMatch(JSON.stringify(preview), /private-session|https:/);
  const result = service.link(requestFrom(preview));
  assert.equal(result.status,'created');
  const saved = JSON.parse(fs.readFileSync(jsonPath));
  assert.deepEqual(saved.privateObservationLinks.links,[requestFrom(preview).link]);
  assert.deepEqual(saved.feeds,{Pool:[]});
  assert.doesNotMatch(JSON.stringify(saved.privateObservationLinks), /private-session|https:/);
}));

test('a changed, unavailable or unconfirmed source prevents a new link', () => fixture(({jsonPath,service,source,matching}) => {
  const preview = service.preview(local, google), request = requestFrom(preview), before = fs.readFileSync(jsonPath);
  const changed = owners(); changed.google.items[0].googlePickerSessionId = 'different-session'; source(changed);
  assert.equal(service.link(request).status,'source-changed');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
  source(owners()); matching(false);
  assert.equal(service.link(request).status,'source-changed');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
  matching(true);
  const missing = owners(); missing.google.items = []; source(missing);
  assert.equal(service.link(request).status,'source-changed');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
}));

test('a changed raw Google alias invalidates a reviewed save without writing', () => fixture(({jsonPath,service,source}) => {
  const initial=owners();initial.google.items[0].identitySourceUrls=['/api/google-photos/media/synthetic-google-id'];source(initial);
  const request=requestFrom(service.preview(local,google)), before=fs.readFileSync(jsonPath);
  const changed=structuredClone(initial);changed.google.items[0].identitySourceUrls[0]+='?variant=2';source(changed);
  assert.equal(service.link(request).status,'source-changed');assert.deepEqual(fs.readFileSync(jsonPath),before);
  changed.google.items[0].identitySourceUrls=['/api/google-photos/media/different-id'];source(changed);
  assert.equal(service.link(request).status,'source-changed');assert.deepEqual(fs.readFileSync(jsonPath),before);
}));

test('an exact retry observes the existing assertion without consulting unavailable sources', () => fixture(({service,source,count}) => {
  const request = requestFrom(service.preview(local, google));
  assert.equal(service.link(request).status,'created');
  source({local:{status:'unavailable'},google:{status:'unavailable'}});
  const before = count();
  assert.equal(service.link(request).status,'existing');
  assert.equal(count(),before);
  const changed = {...request,link:{...request.link,sourcePairFingerprint:'b'.repeat(64)}};
  assert.equal(service.link(changed).status,'conflict');
  assert.equal(count(),before);
}));

test('unlink needs no source observation and keeps stale creates from replaying', () => fixture(({service,source,count}) => {
  const request = requestFrom(service.preview(local, google));
  const created = service.link(request);
  source({local:{status:'unavailable'},google:{status:'unavailable'}});
  const before = count();
  assert.equal(service.unlink(id,created.document.revision).status,'removed');
  assert.equal(count(),before);
  assert.equal(service.link(request).status,'conflict');
  assert.equal(count(),before);
}));
