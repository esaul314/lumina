const test = require('node:test');
const assert = require('node:assert/strict');
const { screensaverState: state } = require('./state');
const { publicSnapshot } = require('../domain/snapshot');

test('direct selection changes invalidate revision, metadata updates do not', () => {
  state.activePhoto = { url: 'photo-a' };
  const first = state.slideshowRevision;
  state.activePhoto = { url: 'photo-a', rating: 4 };
  assert.equal(state.slideshowRevision, first);
  state.activePhoto = { url: 'photo-b' };
  const second = state.slideshowRevision;
  assert.equal(publicSnapshot(state).slideshowRevision, second);
  assert.notEqual(second, first);
  state.activePhoto = { url: 'photo-a' };
  assert.notEqual(state.slideshowRevision, first);
  assert.notEqual(state.slideshowRevision, second);
});

test('collection metadata updates keep the active selection revision stable', t => {
  const previousMode = process.env.NODE_ENV;
  t.after(() => { if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode; });
  // ponytail: this in-memory test must never persist its fixture as the collection.
  process.env.NODE_ENV = 'test';
  const { markPhotoBroken } = require('./collections');
  const photo = { url: 'collection-photo' };
  const collections = { A: [photo] };
  state.photosList = [photo];
  state.activePhoto = photo;
  const revision = state.slideshowRevision;
  assert.equal(markPhotoBroken(collections, state, photo.url), true);
  assert.equal(state.activePhoto.url, photo.url);
  assert.equal(state.slideshowRevision, revision);
  assert.equal(state.photosList.length, 0);
  state.activePhoto = { url: 'replacement-photo' };
  assert.notEqual(state.slideshowRevision, revision);
});
