import { useRef, useState } from 'react';
import { patchState } from '../api/luminaClient';

// One transient receipt per mounted control; retries are always explicit.
export function useBadgeSave(widget = 'qrcode') {
  const pending = useRef(false);
  const [status, setStatus] = useState({ pending: false, retry: null });

  const save = async enabled => {
    if (pending.current) return;
    pending.current = true;
    setStatus({ pending: true, retry: null });
    try {
      const response = await patchState({ widgets: { [widget]: enabled } }, { signal: AbortSignal.timeout(15_000) });
      if (response?.widgets?.[widget] !== enabled) throw new Error('Widget change not confirmed');
      setStatus({ pending: false, retry: null });
    } catch {
      setStatus({ pending: false, retry: enabled });
    } finally {
      pending.current = false;
    }
  };

  return { ...status, save };
}
