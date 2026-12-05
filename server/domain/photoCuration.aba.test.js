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
