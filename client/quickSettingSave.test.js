import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmQuickSetting } from './src/state/quickSettingSave.js';

test('confirms only requested fields without adopting a potentially stale snapshot', async () => {
  const patch = { theme: 'Cosmic Night' };
  const result = await confirmQuickSetting(async (body, { signal }) => {
    assert.deepEqual(body, patch);
    assert.ok(signal instanceof AbortSignal);
    return { ...patch, slideshowInterval: 1 };
  }, patch);
  assert.equal(result, undefined);
});
test('rejects unconfirmed and failed saves', async () => {
  const patch = { slideshowInterval: 60000 };
  await assert.rejects(confirmQuickSetting(async () => ({ slideshowInterval: 15000 }), patch));
  await assert.rejects(confirmQuickSetting(async () => { throw new Error('offline'); }, patch));
});

test('independent failures survive other saves and only their own retry resolves them', async () => {
  const { quickSettingStart, quickSettingFinish } = await import('./src/state/quickSettingSave.js');
  let status = { pending: false, retry: {}, confirmed: {} };
  const theme = { theme: 'Cosmic Night' }, speed = { slideshowInterval: 60000 };
  status = quickSettingFinish(quickSettingStart(status, theme), theme, false);
  status = quickSettingFinish(quickSettingStart(status, speed), speed, true);
  assert.deepEqual(status.retry, theme);
  status = quickSettingFinish(quickSettingStart(status, theme), theme, false);
  assert.deepEqual(status.retry, theme);
  status = quickSettingFinish(quickSettingStart(status, theme), theme, true);
  assert.deepEqual(status.retry, {});
  assert.deepEqual(status.confirmed, { ...speed, ...theme });
});

test('acknowledged values differing from live state require a truthful sync warning', async () => {
  const { unsynchronizedQuickSettings } = await import('./src/state/quickSettingSave.js');
  const saved = { theme: 'Cosmic Night', slideshowInterval: 60000 };
  assert.deepEqual(unsynchronizedQuickSettings(saved, { theme: 'Old', slideshowInterval: 60000 }), ['theme']);
  assert.deepEqual(unsynchronizedQuickSettings(saved, saved), []);
  assert.deepEqual(unsynchronizedQuickSettings(saved, { ...saved, theme: 'Newer' }), ['theme']);
});

test('an observed acknowledgement is retired without losing unmatched fields', async () => {
  const { observeQuickSettings } = await import('./src/state/quickSettingSave.js');
  const confirmed = { theme: 'Cosmic Night', slideshowInterval: 60000 };
  assert.deepEqual(observeQuickSettings(confirmed, { theme: 'Cosmic Night', slideshowInterval: 120000 }), { slideshowInterval: 60000 });
  assert.deepEqual(observeQuickSettings(confirmed, confirmed), {});
});
