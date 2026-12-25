const test = require('node:test');
const assert = require('node:assert/strict');
const { serializeWithOpaqueExtensions } = require('./collectionsCodec.js');

test('ordinary collection writers cannot introduce the private link owner', () => {
  const raw = Buffer.from('{"feeds":{"A":[]}}'), current = JSON.parse(raw);
  const next = {...current,privateObservationLinks:{version:1,revision:null,links:[]}};
  const result = JSON.parse(serializeWithOpaqueExtensions(raw,current,next));
  assert.equal(Object.hasOwn(result,'privateObservationLinks'),false);
  assert.deepEqual(result.feeds,current.feeds);
});
