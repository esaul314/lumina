import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyPhotoLinkDraft, updatePhotoLinkDraft } from './src/state/permanentGallery.js';

const capture = (draft, photo, scopeId, scope) => updatePhotoLinkDraft(draft, {type:'capture', photo, scopeId, scope});
const local = {url:'/same',title:'Local fixture',pool:'Google Photos',exclusions:[]};
const google = {url:'/same',title:'Google fixture',pool:'Google Photos',exclusions:[]};

test('link draft announcements identify the actual source without saving or replacing the other choice', () => {
  const empty = emptyPhotoLinkDraft();
  const first = capture(empty, local, 'local:Google Photos', 'Google Photos');
  assert.equal(first.notice, 'Local observation selected for review; no link saved.');
  const pair = capture(first, google, 'google-cache', 'Google Photos');
  assert.equal(pair.notice, 'Google observation selected for review; no link saved.');
  assert.equal(pair.local.title, 'Local fixture');
  assert.equal(pair.google.title, 'Google fixture');
  assert.equal(first.google, null);
  assert.deepEqual(empty, emptyPhotoLinkDraft());
});
