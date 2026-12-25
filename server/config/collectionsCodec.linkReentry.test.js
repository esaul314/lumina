const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assignLocalReference } = require('./collectionsCodec.js');
const { observeOccurrence, observeSavedDocument } = require('../domain/occurrenceCuration.js');
const { createPhotoLinksStore } = require('../services/photoLinks.js');

test('a re-entrant link save is not erased by an older local-reference assignment', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-assignment-reentry-'));
  const jsonPath=path.join(dir,'collections.json');
  const targetId='00000000-0000-4000-8000-000000000101';
  const link={id:'00000000-0000-4000-8000-000000000201',
    local:{source:'local',id:'00000000-0000-4000-8000-000000000102'},
    google:{source:'google',id:'synthetic'},sourcePairFingerprint:'a'.repeat(64)};
  const feeds={A:[{url:'target'}, {url:'other',localReferenceId:link.local.id}]};
  const raw=Buffer.from(JSON.stringify({feeds})), target={url:'target',pool:'A',index:0};
  fs.writeFileSync(jsonPath,raw);
  const store=createPhotoLinksStore({jsonPath});
  let linked=false;
  const normalizeFeeds=value=>{
    if (!linked) {linked=true;assert.equal(store.link(link,null,()=>true).status,'created');}
    return value;
  };
  const options={jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,googleProxy:false,
    referenceInventory:{status:'available',complete:true,ids:[]},normalizeFeeds};
  const request={...target,id:targetId,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(raw)};
  try {
    assert.equal(assignLocalReference(options,request),null);
    const saved=JSON.parse(fs.readFileSync(jsonPath));
    assert.deepEqual(saved.privateObservationLinks.links,[link]);
    assert.equal(saved.feeds.A[0].localReferenceId,undefined);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
