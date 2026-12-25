const test = require('node:test');
const assert = require('node:assert/strict');
const { serializePhotoLinks, readPrivatePhotoLinkSnapshot } = require('./collectionsCodec.js');

const oldRevision = '00000000-0000-4000-8000-000000000101';
const newRevision = '00000000-0000-4000-8000-000000000102';
const feeds = '"feeds":{"A":[{"url":"one","rating":3.0,"opaque":{"n":9007199254740993}}]}';
const notes = '"privatePhotoComments":{"version":1,"entries":{"url:one":"first","url:one":"second"}}';
const vendor1 = '"vendor":{"dup":1,"dup":2}', vendor2 = '"vendor":{"large":9007199254740993}';
const raw = Buffer.from('{' + [feeds,notes,vendor1,vendor2,
  '"privateObservationLinks":{"version":1,"revision":"' + oldRevision + '","links":[]}'].join(',') + '}');

test('link writes preserve all other root members verbatim, even noncanonical owned data', () => {
  const current = readPrivatePhotoLinkSnapshot(raw);
  const next = {...current, privateObservationLinks:{version:1,revision:newRevision,links:[]}};
  const saved = serializePhotoLinks(raw,current,next);
  for (const member of [feeds,notes,vendor1,vendor2]) assert.ok(saved.includes(member),member);
  assert.equal(JSON.parse(saved).privateObservationLinks.revision,newRevision);
});

test('a link write cannot change or introduce unrelated root members', () => {
  const current = readPrivatePhotoLinkSnapshot(raw);
  const next = {...current, feeds:{A:[]}, privatePhotoComments:{erased:true}, injected:'unwanted',
    privateObservationLinks:{version:1,revision:newRevision,links:[]}};
  const saved = serializePhotoLinks(raw,current,next);
  for (const member of [feeds,notes,vendor1,vendor2]) assert.ok(saved.includes(member),member);
  assert.equal(Object.hasOwn(JSON.parse(saved),'injected'),false);
});
