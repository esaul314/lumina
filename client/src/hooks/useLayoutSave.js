import { useRef, useState } from 'react';

// One in-flight save per mounted control; retry is always explicit.
export function useLayoutSave(actions, observedState) {
  const pending = useRef(false);
  const [status, setStatus] = useState({ pending: false, retry: null });
  const save = async (field, value) => {
    if (pending.current) return;
    pending.current = true;
    setStatus({ pending: true, retry: null });
    try {
      if (field === 'scaleMode') await actions.changeScaleMode(value, observedState);
      else await actions.toggleSplitPortrait(value, observedState);
      setStatus({ pending: false, retry: null });
    } catch {
      setStatus({ pending: false, retry: { field, value } });
    } finally {
      pending.current = false;
    }
  };
  return { ...status, save };
}
