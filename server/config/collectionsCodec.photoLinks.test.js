const test = require('node:test');
const assert = require('node:assert/strict');
const {
  serializeWithOpaqueExtensions, serializePhotoLinks, readPrivatePhotoLinkSnapshot
} = require('./collectionsCodec.js');

const revision = '00000000-0000-4000-8000-000000000001';
const links = { version: 1, revision, links: [] };
const bytes = text => Buffer.from(text, 'utf8');

test('link edits preserve opaque extension bytes and existing notes', () => {
  const raw = bytes('{"feeds":{},"opaque":{"x":1,"x":2},"privatePhotoComments":{"version":1,"entries":{"url:one":"kept"}}}');
  const current = readPrivatePhotoLinkSnapshot(raw);
  const result = serializePhotoLinks(raw, current, { ...current, privateObservationLinks: links });
  assert.match(result, /"opaque":\{"x":1,"x":2\}/);
  const parsed = JSON.parse(result);
  assert.deepEqual(parsed.privateObservationLinks, links);
  assert.deepEqual(parsed.privatePhotoComments, current.privatePhotoComments);
});

test('ordinary writers preserve the private link owner rather than replacing it', () => {
  const raw = bytes('{"feeds":{},"privateObservationLinks": { "version":1, "revision":"' + revision + '", "links":[] }}');
  const current = JSON.parse(raw);
  const result = serializeWithOpaqueExtensions(raw, current, {
    ...current, privateObservationLinks: { version: 2, ignored: true }, feeds: { pool: [] }
  });
  assert.ok(result.includes('"privateObservationLinks": { "version":1, "revision":"' + revision + '", "links":[] }'));
  assert.deepEqual(JSON.parse(result).feeds, { pool: [] });
});

test('private link reads and rewrites refuse duplicate escaped owner keys', () => {
  const raw = bytes(String.raw`{"feeds":{},"privateObservationLinks":{},"private\u004fbservationLinks":{}}`);
  assert.throws(() => readPrivatePhotoLinkSnapshot(raw), /link/i);
  assert.throws(() => serializePhotoLinks(raw, JSON.parse(raw), JSON.parse(raw)), /preserve/i);
});

test('private link reads refuse duplicate nested keys but ignore unrelated extensions', () => {
  const ambiguous = bytes(String.raw`{"feeds":{},"privateObservationLinks":{"links":[{"id":"a","\u0069d":"b"}]}}`);
  assert.throws(() => readPrivatePhotoLinkSnapshot(ambiguous), /link/i);
  const unrelated = bytes('{"feeds":{},"opaque":{"x":1,"x":2},"privateObservationLinks":{}}');
  assert.deepEqual(readPrivatePhotoLinkSnapshot(unrelated).privateObservationLinks, {});
});

test('private link reads refuse invalid UTF-8 and tolerate deep unrelated data', () => {
  assert.throws(() => readPrivatePhotoLinkSnapshot(Buffer.from([123, 34, 255, 34, 58, 49, 125])), /link/i);
  const depth = 3000;
  const raw = bytes('{"opaque":' + '['.repeat(depth) + '0' + ']'.repeat(depth) + ',"privateObservationLinks":{}}');
  assert.deepEqual(readPrivatePhotoLinkSnapshot(raw).privateObservationLinks, {});
});
