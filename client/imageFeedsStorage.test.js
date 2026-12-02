import test from 'node:test';
import assert from 'node:assert/strict';
import { getImageFeedsPanelStorage, readImageFeedsPanelPreferences, writeImageFeedsPanelPreferences, createImageFeedsPanelState } from './src/state/imageFeedsPanels.js';

test('panel preferences tolerate blocked localStorage access and operations', () => {
  const denied = { get localStorage() { throw new Error('blocked'); } };
  assert.equal(getImageFeedsPanelStorage(denied), null);
  assert.equal(getImageFeedsPanelStorage(null), null);
  assert.deepEqual(readImageFeedsPanelPreferences(getImageFeedsPanelStorage(denied)), {});
  const failing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(getImageFeedsPanelStorage({ localStorage: failing }), failing);
  assert.deepEqual(readImageFeedsPanelPreferences(failing), {});
  assert.equal(writeImageFeedsPanelPreferences(failing, createImageFeedsPanelState({})), false);
});

test('available storage still round-trips panel preferences', () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const state = createImageFeedsPanelState({});
  assert.equal(writeImageFeedsPanelPreferences(getImageFeedsPanelStorage({ localStorage: storage }), state), true);
  assert.deepEqual(readImageFeedsPanelPreferences(storage), { open: state.open, order: state.order });
});
