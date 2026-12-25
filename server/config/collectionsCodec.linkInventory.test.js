const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { prepareLocalReference } = require('./collectionsCodec.js');

const reserved = '00000000-0000-4000-8000-000000000101';
const revision = '00000000-0000-4000-8000-000000000202';
const link = {id:'00000000-0000-4000-8000-000000000303',local:{source:'local',id:reserved},
  google:{source:'google',id:'synthetic'},sourcePairFingerprint:'a'.repeat(64)};
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-inventory-'));
  const jsonPath = path.join(dir,'collections.json');
  const feeds = {A:[{url:'synthetic-photo',rating:3}]};
  const options = {jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,googleProxy:false,
    withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})};
  const selection = {url:'synthetic-photo',pool:'A'};
  try { return run({jsonPath,feeds,options,selection}); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
test('a generated ID reserved by a dangling link is not assigned to another occurrence', t => fixture(({jsonPath,feeds,options,selection}) => {
  const source = JSON.stringify({feeds,privateObservationLinks:{version:1,revision,links:[link]}});
  fs.writeFileSync(jsonPath,source);
  t.mock.method(crypto,'randomUUID',()=>reserved);
  assert.equal(prepareLocalReference(options,selection),null);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),source);
}));

test('unknown link ownership fails closed for new assignments but not existing-only lookup', t => fixture(({jsonPath,feeds,options,selection}) => {
  const source = JSON.stringify({feeds,privateObservationLinks:{version:2,links:[]}});
  fs.writeFileSync(jsonPath,source);
  t.mock.method(crypto,'randomUUID',()=>reserved);
  assert.equal(prepareLocalReference(options,selection),null);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),source);
  const prepared = {A:[{...feeds.A[0],localReferenceId:reserved}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:prepared,privateObservationLinks:{version:2,links:[]}}));
  const result = prepareLocalReference({...options,collections:prepared,existingOnly:true},selection);
  assert.equal(result.status,'confirmed');
  assert.equal(result.reference.id,reserved);
}));

test('an unreserved ID can still be assigned on first use', t => fixture(({jsonPath,feeds,options,selection}) => {
  fs.writeFileSync(jsonPath,JSON.stringify({feeds}));
  t.mock.method(crypto,'randomUUID',()=>reserved);
  const result = prepareLocalReference(options,selection);
  assert.equal(result.status,'assigned');
  assert.equal(result.reference.id,reserved);
}));
