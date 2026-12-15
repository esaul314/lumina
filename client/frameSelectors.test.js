import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPhotoByUrl } from './src/state/frameSelectors.js';

test('current-frame and active aliases are found without reading the playback list', () => {
  const primary = { url: 'synthetic:primary' };
  const secondary = { url: 'synthetic:secondary' };
  const active = { url: 'synthetic:active' };
  const activeSecond = { url: 'synthetic:active-second' };
  const state = {
    currentFrame: { primary, secondary }, activePhoto: active, activeSecondPhoto: activeSecond,
    get photosList() { throw new Error('Playback list should not be read for a current photo'); }
  };
  for (const photo of [primary, secondary, active, activeSecond]) {
    assert.strictEqual(findPhotoByUrl(state, photo.url), photo);
  }
});

test('photo lookup preserves frame and alias precedence, list order and fallback', () => {
  const primary = { url: 'synthetic:shared', source: 'frame-primary' };
  const secondary = { url: 'synthetic:shared', source: 'frame-secondary' };
  const active = { url: 'synthetic:shared', source: 'active' };
  const activeSecond = { url: 'synthetic:shared', source: 'active-second' };
  const first = { url: 'synthetic:shared', source: 'list-first' };
  const second = { url: 'synthetic:shared', source: 'list-second' };
  const state = { currentFrame: { primary, secondary }, activePhoto: active,
    activeSecondPhoto: activeSecond, photosList: [first, second] };
  assert.strictEqual(findPhotoByUrl(state, primary.url), primary);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary } }, primary.url), secondary);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary: null } }, primary.url), active);
  assert.strictEqual(findPhotoByUrl({ ...state, currentFrame: { primary: null, secondary: null }, activePhoto: null }, primary.url), activeSecond);
  const listOnly = { currentFrame: { primary: null, secondary: null }, photosList: [null, first, second] };
  assert.strictEqual(findPhotoByUrl(listOnly, primary.url), first);
  assert.strictEqual(findPhotoByUrl({ ...listOnly, photosList: new Set([first, second]) }, primary.url), first);
  const fallback = { url: 'synthetic:fallback' };
  assert.strictEqual(findPhotoByUrl(listOnly, 'synthetic:missing', fallback), fallback);
  assert.strictEqual(findPhotoByUrl(null, 'synthetic:missing', fallback), fallback);
  assert.strictEqual(findPhotoByUrl(listOnly, '', fallback), fallback);
});
