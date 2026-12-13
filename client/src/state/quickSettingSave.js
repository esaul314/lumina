// An acknowledgement confirms only this request, not the current live snapshot.
export async function confirmQuickSetting(patchState, patch) {
  const response = await patchState(patch, { signal: AbortSignal.timeout(15_000) });
  if (!Object.entries(patch).every(([key, value]) => response?.[key] === value)) {
    throw new Error('Setting change not confirmed');
  }
}

// Each field owns its failed attempt and last acknowledged value independently.
export const withoutPatchFields = (values, patch) => Object.fromEntries(
  Object.entries(values).filter(([key]) => !(key in patch))
);
export const quickSettingStart = (status, patch) => ({ ...status, pending: true, retry: withoutPatchFields(status.retry, patch) });
export const quickSettingFinish = (status, patch, confirmed) => confirmed
  ? { ...status, pending: false, confirmed: { ...status.confirmed, ...patch } }
  : { ...status, pending: false, retry: { ...status.retry, ...patch } };
export const unsynchronizedQuickSettings = (confirmed, live) => Object.keys(confirmed)
  .filter(key => confirmed[key] !== live[key]);

// Once a live observation confirms an acknowledgement, later legitimate changes
// should not revive an old synchronization warning.
export const observeQuickSettings = (confirmed, live) => Object.fromEntries(
  Object.entries(confirmed).filter(([key, value]) => live[key] !== value)
);
