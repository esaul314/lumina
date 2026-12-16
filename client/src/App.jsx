import { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import Dashboard from './components/Dashboard';
import RemoteControl from './components/RemoteControl';
import { useFallbackConsent } from './hooks/useFallbackConsent';
import { getStateSnapshot } from './api/luminaClient';
import {
  applyPhotoUpdate,
  decodeCompactSnapshot,
  getFramePhoto,
  hasCompletePhotoSnapshot,
  hasRequiredViewSnapshot,
  normalizeSnapshotResponse,
  patchPhotoInSnapshot,
  snapshotHasPhotoPatch
} from './state/frameSelectors';

import { parseConsentRevision, compareConsentRevisions } from './state/consentRevision.js';

const mergeSocketConsent = (previous, next, firstSnapshot) => {
  if (!previous || !next) return next;
  const before = parseConsentRevision(previous.fallbackConsentRevision);
  const incoming = parseConsentRevision(next.fallbackConsentRevision);
  if (!before || (firstSnapshot && incoming && before.epoch !== incoming.epoch)) return next;
  if (incoming && incoming.epoch === before.epoch && incoming.sequence >= before.sequence) return next;
  return {
    ...next,
    allowOpenAiFallback: previous.allowOpenAiFallback,
    fallbackConsentRevision: previous.fallbackConsentRevision,
    config: next.config ? { ...next.config, allowOpenAiFallback: previous.allowOpenAiFallback } : next.config
  };
};

// ponytail: crop and other same-photo metadata do not interrupt a preload.
const photoHintChangesAuthority = (state, photo) => {
  const current = getFramePhoto(state);
  return current?.url !== photo?.url
    || Boolean(current?.isBroken) !== Boolean(photo?.isBroken)
    || (current?.rating === 1) !== (photo?.rating === 1);
};

// Create a single socket connection to the server
const socketUrl = window.location.port === '5173'
  ? `${window.location.protocol}//${window.location.hostname}:5000`
  : window.location.origin;

const socket = io(socketUrl, { autoConnect: false, auth: { compactPhotoList: 1 } });
window.__socket = socket;

function App() {
  const [deviceMode, setDeviceMode] = useState(null); // 'tv' or 'remote'
  // Keep snapshot and consent freshness in one React update so a late socket
  // observation cannot make a retained newer consent value appear freshly read.
  const [snapshot, setSnapshot] = useState({ value: null, fresh: false, epoch: null, conflict: false, photoPending: false, photoRequest: null, compactRecovery: false, httpBootstrap: false });
  const { value: state, fresh: freshSnapshot, photoPending, photoRequest, compactRecovery } = snapshot;
  const nextPhotoRequest = useRef(0);
  const setState = update => setSnapshot(previous => ({
    ...previous,
    value: typeof update === 'function' ? update(previous.value) : update
  }));
  const setFreshSnapshot = fresh => setSnapshot(previous => ({ ...previous, fresh }));
  const markPhotoPending = () => {
    const request = ++nextPhotoRequest.current;
    setSnapshot(previous => ({ ...previous, photoPending: true, photoRequest: request }));
    return request;
  };
  const setClientState = update => setState(previous => {
    const next = typeof update === 'function' ? update(previous) : update;
    return mergeSocketConsent(previous, next, false);
  });
  // A delayed offline photo read cannot replace a newer view or release another pending request.
  const applyOfflinePhotoSnapshot = (expected, next) => {
    const request = ++nextPhotoRequest.current;
    setSnapshot(previous => {
      if (previous.photoPending) return previous;
      if (previous.value !== expected) return { ...previous, photoPending: true, photoRequest: request };
      return { ...previous, value: mergeSocketConsent(previous.value, next, false) };
    });
  };
  // ponytail: conflicting receipts reuse the existing pending snapshot owner.
  const applyConfirmedPhotoPatch = (expected, url, patch) => {
    const request = ++nextPhotoRequest.current;
    setSnapshot(previous => {
      if (!previous.value) return previous;
      // An already-pending read may have started before this write completed.
      if (previous.photoPending) return { ...previous, photoRequest: request };
      if (previous.value === expected) {
        return { ...previous, value: patchPhotoInSnapshot(previous.value, url, patch) };
      }
      if (snapshotHasPhotoPatch(previous.value, url, patch)) return previous;
      return { ...previous, photoPending: true, photoRequest: request };
    });
  };
  const [connectionInfo, setConnectionInfo] = useState({ localIps: [], port: 5000 });
  const [connected, setConnected] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [httpStartup, setHttpStartup] = useState({ pending: false, error: false });
  const httpStartupRequest = useRef(null), httpRetryButton = useRef(null);
  const [isKioskSession] = useState(() => new URLSearchParams(window.location.search).get('mode') === 'tv');

  // A live snapshot wins over the optional startup read, even if the read ignores abort.
  useEffect(() => { if (state) httpStartupRequest.current?.abort(); }, [state]);
  useEffect(() => () => httpStartupRequest.current?.abort(), []);
  useEffect(() => { if (snapshot.httpBootstrap) httpRetryButton.current?.focus(); }, [snapshot.httpBootstrap, snapshot.conflict]);
  // ponytail: waiting for a first snapshot continues across socket reconnects.
  useEffect(() => {
    if (state) { setConnectionFailed(false); return undefined; }
    if (deviceMode !== 'remote') return undefined;
    const timer = setTimeout(() => setConnectionFailed(true), 15_000);
    return () => clearTimeout(timer);
  }, [deviceMode, state]);

  const retryConnection = () => {
    socket.disconnect();
    socket.connect();
  };
  const openWithoutLiveUpdates = async () => {
    if (httpStartupRequest.current) return;
    const controller = new AbortController();
    httpStartupRequest.current = controller;
    setHttpStartup({ pending: true, error: false });
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const observed = await getStateSnapshot({ signal });
      if (signal.aborted || typeof observed?.allowOpenAiFallback !== 'boolean'
        || !hasCompletePhotoSnapshot(observed) || !hasRequiredViewSnapshot(observed)) throw new Error('Snapshot unavailable');
      const next = normalizeSnapshotResponse(observed);
      setSnapshot(previous => previous.value ? previous : {
        ...previous, value: next, fresh: false,
        epoch: parseConsentRevision(observed.fallbackConsentRevision).epoch, httpBootstrap: true
      });
      setHttpStartup({ pending: false, error: false });
    } catch {
      if (!controller.signal.aborted) setHttpStartup({ pending: false, error: true });
    } finally {
      if (httpStartupRequest.current === controller) httpStartupRequest.current = null;
    }
  };

  useEffect(() => {
    let wireCache = null;
    // 1. Determine Device Mode
    const params = new URLSearchParams(window.location.search);
    const modeParam = params.get('mode');
    
    if (modeParam === 'remote' || modeParam === 'tv') {
      setDeviceMode(modeParam);
    } else {
      // Auto-detect based on screen width & User Agent
      const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
      const isSmallScreen = window.innerWidth < 768;
      
      if (isMobile || isSmallScreen) {
        setDeviceMode('remote');
      } else {
        setDeviceMode('tv');
      }
    }

    // 2. Setup Socket Connection Listeners
    socket.on('connect', () => {
      setSnapshot(previous => ({
        ...previous, fresh: false, epoch: previous.httpBootstrap ? previous.epoch : null,
        conflict: previous.httpBootstrap && previous.conflict
      }));
      setConnected(true);
      console.log('Connected to Lumina Sync Server');
    });

    const handleConnectError = () => setConnectionFailed(true);
    socket.on('connect_error', handleConnectError);

    socket.on('disconnect', () => {
      wireCache = null;
      setFreshSnapshot(false);
      setConnected(false);
      console.log('Disconnected from Lumina Sync Server');
    });

    socket.on('state-sync', (syncedState, request) => {
      const decoded = decodeCompactSnapshot(wireCache, syncedState);
      const versioned = syncedState && typeof syncedState === 'object'
        && (Object.hasOwn(syncedState, 'photoListRevision') || Object.hasOwn(syncedState, 'photoListUnchanged'));
      if (decoded.needsRefresh || (versioned && (typeof decoded.snapshot?.allowOpenAiFallback !== 'boolean'
        || !hasCompletePhotoSnapshot(decoded.snapshot) || !hasRequiredViewSnapshot(decoded.snapshot)))) {
        wireCache = null;
        const recoveryRequest = ++nextPhotoRequest.current;
        setSnapshot(previous => previous.compactRecovery
          ? (previous.fresh ? { ...previous, fresh: false } : previous)
          : { ...previous, fresh: false, photoPending: true, photoRequest: recoveryRequest, compactRecovery: true });
        return;
      }
      wireCache = decoded.cache;
      const next = normalizeSnapshotResponse(decoded.snapshot);
      setSnapshot(previous => {
        if (!next || typeof next !== 'object' || typeof next.allowOpenAiFallback !== 'boolean' || previous.conflict) {
          return { ...previous, fresh: false };
        }
        const parsed = parseConsentRevision(next.fallbackConsentRevision);
        // A partial photo hint cannot be confirmed by an incomplete snapshot.
        if (previous.photoPending && !hasCompletePhotoSnapshot(decoded.snapshot)) {
          return { ...previous, fresh: false };
        }
        if (!parsed) {
          // Other controls remain usable, but unversioned consent is never fresh.
          return { ...previous, value: mergeSocketConsent(previous.value, next, false), fresh: false };
        }
        const before = parseConsentRevision(previous.value?.fallbackConsentRevision);
        const stale = before && before.epoch === parsed.epoch && parsed.sequence < before.sequence;
        if (stale && previous.photoPending) return { ...previous, fresh: false };
        if (stale) return { ...previous, value: mergeSocketConsent(previous.value, next, false) };
        if (previous.epoch && parsed.epoch !== previous.epoch) {
          return { ...previous, fresh: false, conflict: true };
        }
        // ponytail: only the requested post-action snapshot releases that pause.
        const awaitingRequest = previous.photoRequest != null && request !== previous.photoRequest;
        return {
          ...previous,
          value: mergeSocketConsent(previous.value, next, !previous.epoch),
          fresh: true,
          epoch: parsed.epoch,
          photoPending: awaitingRequest,
          photoRequest: awaitingRequest ? previous.photoRequest : null,
          compactRecovery: awaitingRequest && previous.compactRecovery,
          httpBootstrap: false
        };
      });
    });

    // ponytail: split-frame changes arrive together in the canonical state sync.
    const handlePhotoUpdate = photo => setSnapshot(previous => previous.compactRecovery ? previous : ({
      ...previous, value: applyPhotoUpdate(previous.value, photo),
      photoPending: previous.photoPending || photoHintChangesAuthority(previous.value, photo)
    }));
    socket.on('photo-update', handlePhotoUpdate);

    socket.on('ip-info', (info) => {
      setConnectionInfo(info);
    });

    // Safe manual connection trigger after all event listeners are registered
    if (!socket.connected) {
      socket.connect();
    }

    return () => {
      socket.off('connect');
      socket.off('connect_error', handleConnectError);
      socket.off('disconnect');
      socket.off('state-sync');
      socket.off('photo-update', handlePhotoUpdate);
      socket.off('ip-info');
    };
  }, []);

  // ponytail: request the existing socket snapshot without interrupting a Picker session.
  useEffect(() => {
    if (!photoPending || !connected || (deviceMode !== 'remote' && photoRequest == null)) return undefined;
    // ponytail: a rate-limited read keeps an unattended TV recoverable without replaying actions.
    const request = () => { if (socket.connected) socket.emit('request-state-sync', photoRequest); };
    const first = setTimeout(request, 1000);
    const retry = compactRecovery || deviceMode === 'tv' ? setInterval(request, 30000) : null;
    return () => { clearTimeout(first); if (retry !== null) clearInterval(retry); };
  }, [deviceMode, photoPending, photoRequest, connected, compactRecovery]);

  // Expose state for testing
  useEffect(() => {
    window.__state = state;
  }, [state]);

  // Sync body class dynamically for CSS scroll rules
  useEffect(() => {
    if (deviceMode) {
      document.body.classList.remove('mode-tv', 'mode-remote');
      document.body.classList.add(`mode-${deviceMode}`);
    }
  }, [deviceMode]);

  const toggleDeviceMode = () => {
    setDeviceMode(prev => prev === 'tv' ? 'remote' : 'tv');
  };

  const fallbackAvailable = connected && freshSnapshot;
  const onFallbackRefresh = snapshot => setState(previous => {
    if (!previous) return previous;
    const ordering = compareConsentRevisions(snapshot.fallbackConsentRevision, previous.fallbackConsentRevision);
    if (ordering === null || ordering < 0) return previous;
    return { ...previous, allowOpenAiFallback: snapshot.allowOpenAiFallback,
      fallbackConsentRevision: snapshot.fallbackConsentRevision,
      config: previous.config ? { ...previous.config, allowOpenAiFallback: snapshot.allowOpenAiFallback } : previous.config };
  });
  const fallbackConsent = useFallbackConsent(state, socket, fallbackAvailable, onFallbackRefresh);

  // Show a premium glassmorphic loader while initial state syncing happens
  if (!state) {
    const canRetry = deviceMode === 'remote' && (connectionFailed || httpStartup.pending || httpStartup.error);
    return (
      <div style={{
        height: '100vh',
        width: '100vw',
        background: '#06050b',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '20px',
        color: '#fff'
      }}>
        <div style={{
          width: '50px',
          height: '50px',
          borderRadius: '50%',
          border: '3px solid rgba(255,255,255,0.05)',
          borderTopColor: '#8b5cf6',
          animation: 'spin 1s linear infinite'
        }} />
        <p role={canRetry ? 'alert' : undefined} style={{ fontFamily: 'Outfit', fontWeight: 300, letterSpacing: '0.05em', color: 'rgba(255,255,255,0.6)', textAlign: 'center', padding: '0 24px' }}>
          {canRetry ? 'Live connection unavailable. Lumina will keep trying; check the network or try again.' : 'Connecting to Lumina Ambient Network...'}
        </p>
        {canRetry && <>
          <button type="button" className="remote-btn" style={{flex:'none',minHeight:44}} onClick={retryConnection}>Retry connection</button>
          <button type="button" className="remote-btn" style={{flex:'none',minHeight:44}} aria-label="Open without live updates"
            aria-disabled={httpStartup.pending} onClick={openWithoutLiveUpdates}>
            {httpStartup.pending ? 'Opening…' : 'Open without live updates'}
          </button>
          {httpStartup.error && <p role="alert">Could not load a current snapshot. Check the connection and try again.</p>}
        </>}
        <style>{`
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
        `}</style>
      </div>
    );
  }

  const modeSwitcher = (
    <button className="device-mode-switch" onClick={toggleDeviceMode}
      disabled={deviceMode === 'remote' && snapshot.httpBootstrap}
      title={snapshot.httpBootstrap ? 'TV View requires live synchronization' : undefined}>
      🖥️ Switch to {deviceMode === 'tv' ? 'Remote' : 'TV View'}
    </button>
  );

  return (
    <div className={`lumina-app lumina-app--${deviceMode} ${deviceMode === 'remote' ? `theme-${state.theme.toLowerCase().replace(' ', '-')}` : ''}`} style={{
      position: 'relative', 
      width: '100vw', 
      height: deviceMode === 'tv' ? '100vh' : 'auto', 
      minHeight: '100vh',
      overflow: deviceMode === 'tv' ? 'hidden' : 'visible'
    }}>
      <header className={deviceMode === 'remote' ? 'remote-header' : 'tv-mode-header'}>
        {deviceMode === 'remote' && (
          <div className="remote-brand">
            <h1>LUMINA LINK</h1>
            <div className="remote-status">
              <div className={`status-dot ${connected && !snapshot.httpBootstrap ? 'connected' : 'disconnected'}`} />
              <span>{snapshot.httpBootstrap ? 'WAITING FOR LIVE UPDATES...' : connected ? 'CONNECTED TO TV DASHBOARD' : 'SEARCHING FOR TV CLIENT...'}</span>
            </div>
          </div>
        )}
        {modeSwitcher}
      </header>
      {deviceMode === 'remote' && snapshot.httpBootstrap && <div role="status" className="remote-status">
        <p>{snapshot.conflict
          ? 'Server identity changed. Reload Remote; unsaved edits may be lost.'
          : 'Live updates unavailable. The HTTP snapshot may become stale. TV View requires live synchronization.'}</p>
        <button ref={httpRetryButton} type="button" className="remote-btn"
          onClick={snapshot.conflict ? () => window.location.reload() : retryConnection}>
          {snapshot.conflict ? 'Reload Remote' : 'Retry live connection'}
        </button>
      </div>}
      {deviceMode === 'remote' ? (
        <RemoteControl
          state={state}
          socket={socket}
          setClientState={setClientState}
          applyOfflinePhotoSnapshot={applyOfflinePhotoSnapshot}
          applyConfirmedPhotoPatch={applyConfirmedPhotoPatch}
          photoPending={photoPending}
          photoRequest={photoRequest}
          connected={connected}
          markPhotoPending={markPhotoPending}
          fallbackAvailable={fallbackAvailable}
          fallbackConsent={fallbackConsent}
          connectionInfo={connectionInfo}
        />
      ) : (
        <Dashboard 
          state={state}
          photoPending={photoPending}
          photoRequestPending={photoRequest != null}
          socket={socket}
          setClientState={setClientState}
          fallbackAvailable={fallbackAvailable}
          fallbackConsent={fallbackConsent}
          connectionInfo={connectionInfo}
          allowScreensaverDismissal={isKioskSession}
        />
      )}
    </div>
  );
}


export default App;
