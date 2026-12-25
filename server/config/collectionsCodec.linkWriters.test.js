const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {saveCollectionsSnapshot,readPhotoCuration,commitPhotoCuration,commitOccurrenceCuration} = require('./collectionsCodec.js');
const {observeOccurrence} = require('../domain/occurrenceCuration.js');
const {createPhotoLinksStore} = require('../services/photoLinks.js');

const link={id:'00000000-0000-4000-8000-000000000201',
  local:{source:'local',id:'00000000-0000-4000-8000-000000000102'},
  google:{source:'google',id:'synthetic'},sourcePairFingerprint:'a'.repeat(64)};
function fixture(run) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-writer-reentry-')),jsonPath=path.join(dir,'collections.json');
  const feeds={A:[{url:'target',rating:3,isBroken:true},{url:'other',localReferenceId:link.local.id}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds}));
  const store=createPhotoLinksStore({jsonPath});
  let linked=false;
  const normalizeFeeds=value=>{
    if (!linked) {linked=true;assert.equal(store.link(link,null,()=>true).status,'created');}
    return value;
  };
  try {return run({jsonPath,feeds,store,normalizeFeeds});}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
}
function preserved(jsonPath,store) {
  assert.deepEqual(store.read().links,[link]);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].rating,3);
}

test('a broad save does not erase a link committed by a synchronous normalizer', () => fixture(({jsonPath,feeds,store,normalizeFeeds}) => {
  assert.throws(()=>saveCollectionsSnapshot({jsonPath,collections:feeds,previousCollections:feeds,state:{},normalizeFeeds}),/changed|conflict/i);
  preserved(jsonPath,store);
}));

test('an occurrence edit does not erase a link committed by a synchronous normalizer', () => fixture(({jsonPath,feeds,store,normalizeFeeds}) => {
  const target={url:'target',pool:'A',index:0};
  const request={...target,expected:observeOccurrence(feeds,target),patch:{rating:7}};
  assert.equal(commitOccurrenceCuration({jsonPath,collections:feeds,normalizeFeeds},request),null);
  preserved(jsonPath,store);
}));

test('a recovery edit does not erase a link committed by a synchronous normalizer', () => fixture(({jsonPath,feeds,store,normalizeFeeds}) => {
  const options={jsonPath,collections:feeds,recovery:true,recoveryGeneration:'a'.repeat(64)};
  const observed=readPhotoCuration({...options,url:'target'}).current;
  assert.equal(observed.editable,true);
  const result=commitPhotoCuration({...options,normalizeFeeds},{
    url:'target',capability:'curated-fields-v1',expected:observed.expected,patch:{isBroken:false}
  });
  assert.equal(result.conflict,true);
  preserved(jsonPath,store);
}));
