// @ts-check

const { performance } = require('node:perf_hooks');

/**
 * @typedef {object} KioskRuntimeState
 * @property {boolean} browserRunning Whether the kiosk process is running.
 * @property {boolean} manualOverride Whether activation was explicitly requested.
 *
 * @typedef {KioskRuntimeState & {launchBlocked: boolean}} KioskRuntimeContext
 */

/**
 * Project the observable kiosk flags without exposing the mutable runtime record.
 *
 * @param {KioskRuntimeContext} runtimeState
 * @returns {KioskRuntimeContext}
 */
function projectKioskRuntimeContext({ browserRunning, manualOverride, launchBlocked }) {
  return { browserRunning, manualOverride, launchBlocked };
}

function createKioskControlRuntime({
  state,
  emitStateSync = () => {},
  getPort,
  isServerListening = () => false,
  // Caller supplies a synchronous, nonthrowing, terminal lifetime predicate.
  isActive = () => true,
  now = () => performance.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  retryDelayMs = 1000,
  stopTimeoutMs = 3000,
  cpuDrainTimeoutMs = 5000,
  notifyActivity = () => {},
  setCpuGovernor,
  launchChromiumKiosk,
  log = console
}) {
  const runtimeState = {
    browserRunning: false,
    manualOverride: false
  };
  const MAX_CONSECUTIVE_FAILURES = 3;
  const FAILURE_COOLDOWN_MS = 60000; // 1 minute pause on crash loop
  let consecutiveFailures = 0;
  let cooldownUntil = 0;
  let pendingLaunchRetry = null;
  let kioskProcess = null;
  let dismissalRequested = false;
  let pendingStop = null;
  let launchGeneration = 0;

  // ponytail: one real writer plus the latest desired policy; never queue stale work.
  /** @type {Promise<void> | null} */
  let cpuWork = null;
  let desiredCpuPolicy = null;
  const requestCpuPolicy = profile => {
    desiredCpuPolicy = profile;
    if (cpuWork) return;
    cpuWork = Promise.resolve().then(async () => {
      while (desiredCpuPolicy !== null) {
        const desired = desiredCpuPolicy;
        desiredCpuPolicy = null;
        try { await setCpuGovernor?.(desired); }
        catch (error) { log.warn(`CPU policy ${desired} failed:`, error instanceof Error ? error.message : String(error)); }
      }
    }).finally(() => {
      cpuWork = null;
      if (desiredCpuPolicy !== null) requestCpuPolicy(desiredCpuPolicy);
    });
  };
  const restoreCpuPolicy = () => { void requestCpuPolicy('schedutil'); };
  // ponytail: terminal shutdown may wait for the existing writer, never for ordinary display changes.
  const waitForCpuPolicy = async () => {
    if (!cpuWork) return;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      await Promise.race([
        (async () => { while (cpuWork) await cpuWork; })(),
        new Promise((_, reject) => {
          timer = setTimeoutImpl(() => reject(new Error('CPU policy drain timed out; work may still be running.')), cpuDrainTimeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeoutImpl(timer);
    }
  };
  // Publication must not prevent child cleanup or escape a child event callback.
  const emitStateSafely = () => {
    try { emitStateSync(); }
    catch (error) { log.warn('Kiosk state sync failed:', error instanceof Error ? error.message : String(error)); }
  };

  const readPort = () => typeof getPort === 'function' ? getPort() : getPort;
  // ponytail: the deadline itself is the single source of cooldown truth.
  const getRuntimeContext = () => projectKioskRuntimeContext({
    ...runtimeState, launchBlocked: now() < cooldownUntil
  });
  const setManualOverride = (value) => {
    runtimeState.manualOverride = Boolean(value) && isActive();
    return runtimeState.manualOverride;
  };
  const setBrowserRunning = (value) => {
    runtimeState.browserRunning = Boolean(value);
    return runtimeState.browserRunning;
  };
  const clearLaunchRetry = () => {
    if (pendingLaunchRetry === null) {
      return false;
    }

    clearTimeoutImpl(pendingLaunchRetry);
    pendingLaunchRetry = null;
    return true;
  };
  const resetManualOverrideOnUnexpectedExit = () => {
    if (!runtimeState.manualOverride) {
      return false;
    }

    runtimeState.manualOverride = false;
    state.screensaverActive = false;
    emitStateSafely();
    return true;
  };
  const handleUnexpectedExit = () => {
    kioskProcess = null;
    setBrowserRunning(false);
    consecutiveFailures += 1;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      cooldownUntil = now() + FAILURE_COOLDOWN_MS;
      log.error(`System Service: Kiosk browser crashed ${consecutiveFailures} times consecutively. Cooling down launch retries for ${FAILURE_COOLDOWN_MS / 1000}s to prevent CPU thrashing.`);
    }
    if (!resetManualOverrideOnUnexpectedExit() && state.screensaverActive) {
      // ponytail: report the failed display; the existing idle policy owns any retry.
      state.screensaverActive = false;
      emitStateSafely();
    }
    restoreCpuPolicy();
    return true;
  };
  const publishActivity = (active, force = false) => {
    if (state.screensaverActive === active && !force) return;
    state.screensaverActive = active;
    emitStateSafely();
  };
  const settleStop = (attempt, error) => {
    if (pendingStop !== attempt) return;
    pendingStop = null;
    clearTimeoutImpl(attempt.timer);
    if (error) attempt.reject(error);
    else attempt.resolve(true);
  };
  const scheduleDeferredLaunch = () => {
    if (pendingLaunchRetry !== null) {
      return pendingLaunchRetry;
    }

    log.warn(`System Service: Deferring kiosk browser launch because server is not listening on port ${readPort()} yet.`);
    const generation = launchGeneration;
    pendingLaunchRetry = setTimeoutImpl(() => {
      if (generation !== launchGeneration) return;
      pendingLaunchRetry = null;
      launchKioskBrowser(true);
    }, retryDelayMs);
    return pendingLaunchRetry;
  };
  const relaunchChromiumKiosk = () => {
    const generation = launchGeneration;
    void requestCpuPolicy('performance');
    return Promise.resolve().then(() => {
      if (!isActive() || generation !== launchGeneration || !runtimeState.browserRunning) {
        // Disposal or a newer stop invalidates this not-yet-spawned child.
        return null;
      }
      let child;
      const onExit = () => {
        // A callback from an older child cannot release a newer handle.
        if (!child || kioskProcess !== child) return;
        if (!dismissalRequested) {
          handleUnexpectedExit();
          return;
        }
        kioskProcess = null;
        setBrowserRunning(false);
        dismissalRequested = false;
        // Restore only after close: an unsuccessful stop still owns an active child.
        restoreCpuPolicy();
        if (pendingStop) settleStop(pendingStop);
        // A newer manual-on wins, but only after the old child really closed.
        if (runtimeState.manualOverride && isActive()) {
          launchKioskBrowser(true);
          publishActivity(true);
        } else {
          setManualOverride(false);
          publishActivity(false);
        }
      };
      child = launchChromiumKiosk?.(readPort(), 'tv', onExit) ?? null;
      kioskProcess = child;
      return kioskProcess;
    }).catch(error => {
      log.warn('Kiosk launch failed:', error instanceof Error ? error.message : String(error));
      if (generation === launchGeneration && runtimeState.browserRunning) handleUnexpectedExit();
      return null;
    });
  };

  function launchKioskBrowser(forceManual = false) {
    if (!isActive()) return false;
    if (forceManual) {
      setManualOverride(true);
      consecutiveFailures = 0;
      cooldownUntil = 0;
    }

    if (runtimeState.browserRunning || kioskProcess) {
      return false;
    }

    const remainingCooldownMs = cooldownUntil - now();
    if (remainingCooldownMs > 0) {
      log.warn(`System Service: Kiosk browser launch suppressed due to crash-loop cooldown (${Math.ceil(remainingCooldownMs / 1000)}s remaining).`);
      return false;
    }
    if (!isServerListening()) {
      // ponytail: a fresh idle poll, not a stale timer, owns automatic retries.
      if (forceManual) scheduleDeferredLaunch();
      return false;
    }

    if (cooldownUntil) {
      cooldownUntil = 0;
      consecutiveFailures = 0;
    }
    clearLaunchRetry();
    log.log('Lumina System Idle: Spawning Fullscreen Kiosk Screensaver...');
    setBrowserRunning(true);
    dismissalRequested = false;
    void relaunchChromiumKiosk();
    return true;
  }

  function beginKioskStop(forceManual = false) {
    notifyActivity();
    if (forceManual) setManualOverride(false);

    clearLaunchRetry();
    launchGeneration += 1;
    consecutiveFailures = 0;
    cooldownUntil = 0;
    if (!kioskProcess) {
      const wasRunning = runtimeState.browserRunning;
      setBrowserRunning(false); // Also cancels a not-yet-spawned kiosk continuation.
      if (wasRunning) restoreCpuPolicy();
      publishActivity(false);
      return wasRunning;
    }

    // Signalling is not exit. Keep ownership and observable activity until close.
    state.screensaverActive = true;
    if (pendingStop) return pendingStop.promise;
    log.log('Lumina System Active: Dismissing Kiosk Browser...');
    dismissalRequested = true;
    // ponytail: CPU policy must never delay or precede confirmed child teardown.
    const attempt = {};
    attempt.promise = new Promise((resolve, reject) => { attempt.resolve = resolve; attempt.reject = reject; });
    pendingStop = attempt;
    attempt.timer = setTimeoutImpl(() => settleStop(attempt, new Error('Kiosk close timed out; process remains owned.')), stopTimeoutMs);
    try {
      if (kioskProcess.kill('SIGTERM') === false) throw new Error('Kiosk termination was not confirmed.');
    } catch (error) {
      settleStop(attempt, error);
    }
    // Never let publication delay the termination signal; a synchronous close
    // has already published the final state instead.
    if (kioskProcess) publishActivity(true, true);
    return attempt.promise;
  }

  function killKioskBrowser(forceManual = false, { awaitCpuPolicy = false } = {}) {
    const result = beginKioskStop(forceManual);
    return awaitCpuPolicy
      ? Promise.resolve(result).then(async value => { await waitForCpuPolicy(); return value; })
      : result;
  }

  return {
    clearLaunchRetry,
    getRuntimeContext,
    handleUnexpectedExit,
    isBrowserRunning: () => runtimeState.browserRunning,
    isManualOverride: () => runtimeState.manualOverride,
    killKioskBrowser,
    launchKioskBrowser,
    setManualOverride
  };
}

module.exports = {
  createKioskControlRuntime,
  projectKioskRuntimeContext
};
