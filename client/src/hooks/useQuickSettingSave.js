import { useEffect, useRef, useState } from 'react';
import { patchState } from '../api/luminaClient';
import { confirmQuickSetting, observeQuickSettings, quickSettingStart, quickSettingFinish } from '../state/quickSettingSave.js';

// Do not apply the response snapshot: a newer live observation may already exist.
export function useQuickSettingSave(live) {
  const inFlight = useRef(false);
  const [status, setStatus] = useState({ pending: false, retry: {}, confirmed: {} });
  useEffect(() => {
    setStatus(current => {
      const confirmed = observeQuickSettings(current.confirmed, live);
      return Object.keys(confirmed).length === Object.keys(current.confirmed).length
        ? current : { ...current, confirmed };
    });
  }, [live.theme, live.slideshowInterval, live.alignTimeOfDay, live.alignWeather, live.nightPercentage, status.confirmed]);
  const save = async patch => {
    if (inFlight.current) return;
    inFlight.current = true;
    setStatus(current => quickSettingStart(current, patch));
    try {
      await confirmQuickSetting(patchState, patch);
      setStatus(current => quickSettingFinish(current, patch, true));
    } catch {
      setStatus(current => quickSettingFinish(current, patch, false));
    } finally {
      inFlight.current = false;
    }
  };
  return { ...status, save };
}
