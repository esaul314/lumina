const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhotoLinksStore } = require('./photoLinks.js');
const { createPhotoCommentStore } = require('./photoComments.js');
const { saveCollectionsSnapshot } = require('../config/collectionsCodec.js');

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const link = n => ({
  id: id(n),
  local: { source: 'local', id: id(n + 100) },
  google: { source: 'google', id: `google-${n}` },
  sourcePairFingerprint: 'a'.repeat(64)
});
const photo = { url: 'https://images.example.test/one', rating: 6, localReferenceId: id(102) };
const confirmSource = () => true;
const initial = '{"feeds":{"A":[{"url":"https://images.example.test/one","rating":6,"localReferenceId":"' + id(102)
  + '"}]},"privatePhotoComments":{"version":1,"entries":{"url:https://images.example.test/one":"kept"}},"opaque":{"x":1,"x":2}}';

function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-photo-links-'));
  const jsonPath = path.join(dir, 'collections.json');
  fs.writeFileSync(jsonPath, initial);
  try { return run({ jsonPath, store: createPhotoLinksStore({ jsonPath }) }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('explicit links survive a fresh owner without changing source rows or notes', () => fixture(({ jsonPath, store }) => {
  const before = fs.readFileSync(jsonPath);
  assert.deepEqual(store.read(), { version: 1, revision: null, links: [] });
  assert.deepEqual(fs.readFileSync(jsonPath), before, 'reading an absent owner must not create it');
  const created = store.link(link(2), null, confirmSource);
  assert.equal(created.status, 'created');
  assert.match(created.document.revision, /^[0-9a-f-]{36}$/);
  const reloaded = createPhotoLinksStore({ jsonPath });
  assert.deepEqual(reloaded.read(), created.document);
  assert.deepEqual([...reloaded.localIds()], [id(102)]);
  const saved = fs.readFileSync(jsonPath, 'utf8');
  assert.ok(saved.includes('"opaque":{"x":1,"x":2}'));
  assert.deepEqual(JSON.parse(saved).feeds.A, [photo]);
  assert.equal(createPhotoCommentStore({ jsonPath }).read(photo).comment, 'kept');
  assert.equal(fs.statSync(jsonPath).mode & 0o777, 0o600);
}));

test('stale edits and duplicate pairs are refused without rewriting the file', () => fixture(({ jsonPath, store }) => {
  const first = store.link(link(2), null, confirmSource);
  const current = first.document.revision;
  const bytes = fs.readFileSync(jsonPath);
  assert.equal(store.link(link(3), null).status, 'conflict');
  assert.equal(store.unlink(link(2).id, null).status, 'conflict');
  assert.equal(store.link({ ...link(2), id: id(8) }, current).status, 'duplicate');
  assert.equal(store.link({ ...link(3), id: link(2).id }, current).status, 'conflict');
  assert.deepEqual(fs.readFileSync(jsonPath), bytes);
  const removed = store.unlink(link(2).id, current);
  assert.equal(removed.status, 'removed');
  assert.deepEqual(removed.document.links, []);
  assert.notEqual(removed.document.revision, null);
  assert.equal(store.link(link(3), null).status, 'conflict');
  assert.equal(store.unlink(link(2).id, current).status, 'missing');
}));

test('a lost acknowledgement is reconciled by exact retry without another write', () => fixture(({ jsonPath }) => {
  let renames = 0;
  const uncertainFs = { ...fs, renameSync(from, to) {
    fs.renameSync(from, to);
    renames++;
    throw new Error('Synthetic lost acknowledgement');
  } };
  const uncertain = createPhotoLinksStore({ jsonPath, fsImpl: uncertainFs });
  assert.throws(() => uncertain.link(link(2), null, confirmSource), /lost acknowledgement/);
  assert.equal(renames, 1);
  const noWriteFs = { ...fs, writeFileSync() { throw new Error('Unexpected retry write'); } };
  const reopened = createPhotoLinksStore({ jsonPath, fsImpl: noWriteFs });
  assert.equal(reopened.link(link(2), null).status, 'existing');
  assert.equal(reopened.link({ ...link(2), sourcePairFingerprint: 'b'.repeat(64) }, null).status, 'conflict');
  assert.equal(renames, 1);
}));

test('ordinary collection and comment saves preserve links and unrelated source data', () => fixture(({ jsonPath, store }) => {
  const created = store.link(link(2), null, confirmSource);
  const notes = createPhotoCommentStore({ jsonPath });
  notes.write(photo, 'edited', 'kept');
  assert.deepEqual(createPhotoLinksStore({ jsonPath }).read(), created.document);
  saveCollectionsSnapshot({ jsonPath, collections: { A: [photo] }, state: {} });
  assert.deepEqual(createPhotoLinksStore({ jsonPath }).read(), created.document);
  assert.equal(createPhotoCommentStore({ jsonPath }).read(photo).comment, 'edited');
  const saved = fs.readFileSync(jsonPath, 'utf8');
  assert.deepEqual(JSON.parse(saved).feeds.A, [{ ...photo, category: 'A' }]);
  assert.ok(saved.includes('"opaque":{"x":1,"x":2}'), 'ordinary saves preserve opaque data');
}));

test('corrupt or unsupported link owners cannot be read, rewritten or silently replaced', () => fixture(({ jsonPath, store }) => {
  const corrupt = [
    '{"feeds":{},"privateObservationLinks":{"version":2,"revision":null,"links":[]}}',
    '{"feeds":{},"privateObservationLinks":{"version":1,"revision":null,"links":[]}}',
    String.raw`{"feeds":{},"privateObservationLinks":{},"private\u004fbservationLinks":{}}`,
    String.raw`{"feeds":{},"privateObservationLinks":{"version":1,"revision":"${id(1)}","links":[{"id":"a","\u0069d":"b"}]}}`
  ];
  for (const value of corrupt) {
    fs.writeFileSync(jsonPath, value);
    const before = fs.readFileSync(jsonPath);
    assert.throws(() => store.read(), /link/i);
    assert.throws(() => store.link(link(2), null, confirmSource), /link/i);
    assert.throws(() => store.unlink(id(2), null), /link/i);
    assert.deepEqual(fs.readFileSync(jsonPath), before);
  }
  fs.writeFileSync(jsonPath, Buffer.from([123, 34, 255, 34, 58, 49, 125]));
  const invalidUtf8 = fs.readFileSync(jsonPath);
  assert.throws(() => store.link(link(2), null, confirmSource), /link/i);
  assert.deepEqual(fs.readFileSync(jsonPath), invalidUtf8);
}));

test('failed publication leaves the original file intact', () => fixture(({ jsonPath }) => {
  const before = fs.readFileSync(jsonPath);
  for (const method of ['writeFileSync', 'renameSync']) {
    const fsImpl = { ...fs, [method]() { throw new Error('Synthetic publication failure'); } };
    assert.throws(() => createPhotoLinksStore({ jsonPath, fsImpl }).link(link(2), null, confirmSource), /publication failure/);
    assert.deepEqual(fs.readFileSync(jsonPath), before);
  }
}));
