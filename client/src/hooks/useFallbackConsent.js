import { useEffect, useRef, useState } from 'react';
import { requestJson } from '../api/jsonClient.js';
import { patchState } from '../api/luminaClient';
import { parseConsentRevision, compareConsentRevisions } from '../state/consentRevision.js';

export function useFallbackConsent(state, socket, fallbackAvailable, onFallbackRefresh) {
  // A request can outlive this component or a page reload; retain uncertainty
  // in this tab until an acknowledged response and matching snapshot arrive.
  const consentStorageKey = 'lumina.dashboard.fallback-consent.pending';
  const [consentChange, setConsentChange] = useState(() => {
    try {
      return { phase: sessionStorage.getItem(consentStorageKey) ? 'uncertain' : 'ready', expected: null };
    } catch {
      return { phase: 'uncertain', expected: null };
    }
  });
  const [consentNotice, setConsentNotice] = useState('');
  const consentLocked = useRef(consentChange.phase !== 'ready');
  const consentGeneration = useRef(0);

  useEffect(() => {
    const ordering = compareConsentRevisions(state?.fallbackConsentRevision, consentChange.acknowledgedRevision);
    if (consentChange.phase === 'confirmed' && state?.allowOpenAiFallback === consentChange.expected
        && ordering !== null && ordering >= 0) {
      try {
        sessionStorage.removeItem(consentStorageKey);
        consentLocked.current = false;
        setConsentChange({ phase: 'ready', expected: null });
      } catch {
        setConsentChange({ phase: 'uncertain', expected: null });
      }
    }
  }, [consentChange, state?.allowOpenAiFallback, state?.fallbackConsentRevision]);

  const changeFallbackConsent = async () => {
    if (!state || consentLocked.current || !fallbackAvailable || !socket.connected || !parseConsentRevision(state.fallbackConsentRevision)) return;
    const expected = !state.allowOpenAiFallback;
    const generation = ++consentGeneration.current;
    setConsentNotice('');
    consentLocked.current = true;
    try {
      sessionStorage.setItem(consentStorageKey, '1');
    } catch {
      setConsentChange({ phase: 'uncertain', expected });
      return;
    }
    setConsentChange({ phase: 'pending', expected });
    try {
      const result = await requestJson('/api/vision/fallback-consent', { method: 'PATCH', body: { enabled: expected, expectedRevision: state.fallbackConsentRevision } });
      if (generation !== consentGeneration.current) return;
      if (result.allowOpenAiFallback !== expected || compareConsentRevisions(result.fallbackConsentRevision, state.fallbackConsentRevision) !== 1) throw new Error('Unexpected consent state');
      setConsentChange({ phase: 'confirmed', expected, acknowledgedRevision: result.fallbackConsentRevision });
    } catch (error) {
      if (generation !== consentGeneration.current) return;
      const snapshot = error?.payload?.state;
      if (error?.status === 409 && error?.payload?.code === 'STALE_CONSENT_REVISION'
          && typeof snapshot?.allowOpenAiFallback === 'boolean' && compareConsentRevisions(snapshot?.fallbackConsentRevision, state.fallbackConsentRevision) === 1) {
        try {
          onFallbackRefresh(snapshot);
          sessionStorage.removeItem(consentStorageKey);
          consentLocked.current = false;
          setConsentNotice('Settings changed; review the current setting and try again.');
          setConsentChange({ phase: 'ready', expected: null });
          return;
        } catch {
          // Fail closed if the snapshot or local marker cannot be applied.
        }
      }
      setConsentChange({ phase: 'uncertain', expected });
    }
  };

  const recoveryPending = useRef(false);
  const revokeFallbackAndUnlock = async () => {
    if (!state || recoveryPending.current || !fallbackAvailable || !socket.connected) return;
    recoveryPending.current = true;
    // Ignore any late response from the original request after the revoke.
    consentGeneration.current++;
    setConsentChange(current => ({ ...current, phase: 'recovering' }));
    try {
      // An acknowledged revoke invalidates any earlier conditional Dashboard
      // request, even if that request has not reached the server yet.
      const snapshot = await patchState({ allowOpenAiFallback: false });
      if (snapshot.allowOpenAiFallback !== false || compareConsentRevisions(snapshot.fallbackConsentRevision, state.fallbackConsentRevision) !== 1) throw new Error('Revoke not confirmed');
      onFallbackRefresh(snapshot);
      sessionStorage.removeItem(consentStorageKey);
      consentLocked.current = false;
      setConsentChange({ phase: 'ready', expected: null });
    } catch {
      setConsentChange({ phase: 'uncertain', expected: null });
    } finally {
      recoveryPending.current = false;
    }
  };

  return { consentChange, consentNotice, changeFallbackConsent, revokeFallbackAndUnlock };
}
