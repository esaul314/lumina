const test = require('node:test');
const assert = require('node:assert/strict');
const {projectPhotoCuration,decidePhotoCuration} = require('./photoCuration.js');

const collections = (rating,loved) => ({Fixture:[{url:'fixture:photo',rating,loved}]});
const observation = saved => projectPhotoCuration({url:'fixture:photo',collections:saved,persisted:saved});

test('curation fingerprints reflect current fields, not intervening mutation history',()=>{
  const original=collections(7,true), restored=collections(7,true);
  const before=observation(original), after=observation(restored);
  for (const {middle,patch} of [
    {middle:collections(8,false),patch:{rating:5}},
    {middle:collections(7,false),patch:{rating:5}},
    {middle:collections(8,true),patch:{loved:false}}
  ]) {
    const changed=observation(middle), request={url:'fixture:photo',expected:before.expected,patch};
    assert.notEqual(before.expected.revision,changed.expected.revision);
    assert.equal(before.expected.revision,after.expected.revision,'ABA is not distinguishable from no intervening edit');
    assert.equal(before.expected.owners,after.expected.owners);
    assert.equal(decidePhotoCuration(changed,middle,request),'conflict','different current state is fenced when desired patch is absent');
    assert.equal(decidePhotoCuration(after,restored,request),'write','equal fingerprint admits a write despite intervening changes');
  }
});

test('different fingerprint with the requested current value confirms without requesting a write',()=>{
  const before=observation(collections(7,true)), current=collections(7,false);
  const request={url:'fixture:photo',expected:before.expected,patch:{loved:false}};
  assert.notEqual(observation(current).expected.revision,before.expected.revision);
  assert.equal(decidePhotoCuration(observation(current),current,request),'confirmed');
});

test('generation-aware curation is opt-in and requires one supported field',()=>{
  const {curationPatchRequest}=require('./photoCuration.js');
  const current=observation(collections(7,true));
  const generation='a'.repeat(64);
  const request={url:'fixture:photo',patch:{rating:8},expected:{...current.expected,generation},capability:'curated-fields-generation-v1'};
  assert.deepEqual(curationPatchRequest(request),request);
  assert.equal(curationPatchRequest({...request,expected:current.expected}),null);
  assert.equal(curationPatchRequest({...request,expected:{...current.expected,generation:'bad'}}),null);
  assert.equal(curationPatchRequest({...request,patch:{rating:8,loved:false}}),null);
  assert.equal(curationPatchRequest({...request,patch:{isBroken:false}}),null);
  const legacy=curationPatchRequest({...request,capability:'curated-fields-v1'});
  assert.deepEqual(legacy.expected,current.expected,'normal edits retain their existing payload');
});

test('generation-aware Google decisions require the original row even for matching values',()=>{
  const {projectGooglePhotoCuration,decideGooglePhotoCuration}=require('./photoCuration.js');
  const url='fixture:google',row={id:'fixture',rating:7,loved:true},current=projectGooglePhotoCuration(url,row);
  const request={url,patch:{rating:7},expected:{...current.expected,generation:'a'.repeat(64)},capability:'curated-fields-generation-v1'};
  assert.equal(decideGooglePhotoCuration(current,row,request),'confirmed');
  const changed={...row,rating:8},latest=projectGooglePhotoCuration(url,changed);
  assert.equal(decideGooglePhotoCuration(latest,changed,{...request,patch:{rating:8}}),'conflict',
    'a matching value does not confirm an older guarded observation');
});

test('generation-aware writer invalidates on an uncertain attempt and resets per process',()=>{
  const {spawnSync}=require('node:child_process');
  const {writeAtomicFile,getMutationGeneration}=require('../config/atomicFile.js');
  const previous=getMutationGeneration();
  const failing={writeFileSync(){throw new Error('synthetic failure');},rmSync(){}};
  assert.throws(()=>writeAtomicFile('/fixture/not-written','{}',failing),/synthetic failure/);
  assert.notEqual(getMutationGeneration(),previous);
  const target=require.resolve('../config/atomicFile.js');
  const child=spawnSync(process.execPath,['-e',`process.stdout.write(require(${JSON.stringify(target)}).getMutationGeneration())`],{encoding:'utf8',timeout:5000});
  assert.equal(child.status,0,child.stderr);
  assert.match(child.stdout,/^[a-f0-9]{64}$/);
  assert.notEqual(child.stdout,getMutationGeneration(),'a new process cannot reuse the old session token');
});

test('ordinary local curation refuses a changed acquisition observation',()=>{
  const url='fixture:owner',row={url,rating:4,loved:false,addedAt:'2026-01-01T00:00:00Z'};
  const original={Fixture:[row]}, before=projectPhotoCuration({url,collections:original,persisted:original});
  const request={url,expected:before.expected,patch:{rating:8}};
  const after={Fixture:[{...row,addedAt:'2026-02-01T00:00:00Z'}]};
  const observed=projectPhotoCuration({url,collections:after,persisted:after});
  assert.notEqual(observed.expected.owners,before.expected.owners);
  assert.equal(decidePhotoCuration(observed,after,request),'conflict');
  assert.equal(decidePhotoCuration(observed,after,{...request,patch:{rating:4}}),'conflict',
    'a matching value must not confirm a different observed owner');
  assert.equal(projectPhotoCuration({url,collections:original,persisted:after}).editable,false,
    'runtime and saved acquisition observations must agree');
});

test('curation owner observation keeps unknown and unrelated metadata behavior',()=>{
  const url='fixture:owner',row={url,rating:4,loved:false};
  const initial={Fixture:[row]},before=projectPhotoCuration({url,collections:initial,persisted:initial});
  const unrelated={Fixture:[{...row,title:'new title',width:1280}]};
  const after=projectPhotoCuration({url,collections:unrelated,persisted:unrelated});
  assert.equal(after.expected.owners,before.expected.owners,'unrelated metadata is not an identity assertion');
  const dated={Fixture:[{...row,addedAt:'2026-01-01T00:00:00Z'}]};
  const datedOwner=projectPhotoCuration({url,collections:dated,persisted:dated}).expected.owners;
  assert.notEqual(datedOwner,before.expected.owners,'a new acquisition observation changes the owner token');
  const equivalent={Fixture:[{...row,addedAt:'2025-12-31T19:00:00-05:00'}]};
  assert.equal(projectPhotoCuration({url,collections:equivalent,persisted:equivalent}).expected.owners,datedOwner,
    'equivalent reliable instants have the same observation');
});

test('local curation observes added, removed and changed references before writes or no-op confirmation',()=>{
  const url='fixture:reference',row={url,rating:4,loved:false};
  const feeds=id=>({Fixture:[id===undefined ? {...row} : {...row,localReferenceId:id}]});
  for(const [first,second] of [[undefined,'source-a'],['source-a',undefined],['source-a','source-b']]) {
    const initial=feeds(first), next=feeds(second), before=projectPhotoCuration({url,collections:initial,persisted:initial});
    const current=projectPhotoCuration({url,collections:next,persisted:next});
    const request={url,expected:before.expected,patch:{rating:8}};
    assert.equal(before.editable,true);assert.equal(current.editable,true);
    assert.notEqual(current.expected.owners,before.expected.owners);
    assert.equal(decidePhotoCuration(current,next,request),'conflict');
    assert.equal(decidePhotoCuration(current,next,{...request,patch:{rating:4}}),'conflict');
    assert.equal(projectPhotoCuration({url,collections:initial,persisted:next}).editable,false);
    assert.equal(projectPhotoCuration({url,collections:next,persisted:initial}).editable,false);
  }
});

test('malformed local reference observations fail closed even for recovery projections',()=>{
  const url='fixture:invalid-reference',cyclic={};cyclic.self=cyclic;
  for(const invalid of [null,'',' padded ',Infinity,undefined,1n,cyclic]) {
    const feeds={Fixture:[{url,rating:4,loved:false,localReferenceId:invalid}]};
    for(const recovery of [false,true]) {
      const projection=projectPhotoCuration({url,collections:feeds,persisted:feeds,recovery,recoveryGeneration:'a'.repeat(64)});
      assert.equal(projection.editable,false, 'invalid reference cannot authorize curation');
    }
  }
});

test('a known Google alias vetoes local curation without granting external-only editing',()=>{
  const url='https://fixture.invalid/source',feeds={A:[{url,rating:7}]};
  const input={url,collections:feeds,persisted:feeds,externalCollections:{}};
  assert.equal(projectPhotoCuration(input).editable,true);
  const mixed=projectPhotoCuration({...input,possibleGoogleAlias:true});
  assert.equal(mixed.editable,false);assert.match(mixed.reason,/mixed/i);
  const empty=projectPhotoCuration({...input,collections:{A:[]},persisted:{A:[]},possibleGoogleAlias:true});
  assert.equal(empty.editable,false);assert.equal(empty.legacyEditable,false);
});
