const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codec = require('./collectionsCodec.js');

function fixture(run) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-reconcile-')),jsonPath=path.join(dir,'collections.json');
  const id='00000000-0000-4000-8000-000000000101';
  const feeds={A:[{url:'target',rating:3,localReferenceId:id,isBroken:true}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds}));
  try {return run({jsonPath,feeds,id});}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
}

test('existing-ID lookup refuses confirmation after a nested collection change', () => fixture(({jsonPath,feeds}) => {
  let changed=false;
  const normalizeFeeds=value=>{
    if (!changed) {changed=true;codec.saveCollectionsSnapshot({jsonPath,
      collections:{A:[{...feeds.A[0],url:'replacement'}]},state:{}});}
    return value;
  };
  const result=codec.prepareLocalReference({jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,
    googleProxy:false,existingOnly:true,normalizeFeeds,
    withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})},{url:'target',pool:'A'});
  assert.equal(result,null);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].url,'replacement');
}));

test('lost-ack recovery does not confirm a stale reread after a nested write', () => fixture(({jsonPath,feeds}) => {
  const options={jsonPath,collections:feeds,recovery:true,recoveryGeneration:'a'.repeat(64)};
  const observed=codec.readPhotoCuration({...options,url:'target'}).current;
  assert.equal(observed.editable,true);
  let afterRename=false,changed=false;
  const normalizeFeeds=value=>{
    if (afterRename&&!changed) {
      changed=true;const saved=JSON.parse(fs.readFileSync(jsonPath));saved.feeds.A[0].rating=9;
      codec.writeCollectionsFile(jsonPath,JSON.stringify(saved));
    }
    return value;
  };
  const fsImpl={...fs,renameSync(from,to){fs.renameSync(from,to);afterRename=true;throw new Error('lost acknowledgement');}};
  assert.throws(()=>codec.commitPhotoCuration({...options,normalizeFeeds,fsImpl},
    {url:'target',capability:'curated-fields-v1',expected:observed.expected,patch:{isBroken:false}}),/not confirmed/i);
  assert.equal(changed,true);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].rating,9);
}));
