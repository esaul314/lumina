// @ts-check

const { randomUUID } = require('node:crypto');
const { hasDurableDisplayPreference, hasDurableExclusions, hasDurableLayoutPreference, hasDurablePlaybackPreference } = require('./statePatch.js');
const { reduceDomainCommand } = require('./reducer.js');
const { applyDomainState, buildDomainState, buildSnapshot, syncLegacySnapshot } = require('./snapshot.js');
const { reduceAsyncSequentially } = require('../utils/asyncReduce.js');
const { createClosedInterpreter } = require('../utils/fn.js');

/** @typedef {import('./types').Command} Command */
/** @typedef {import('./types').Effect} Effect */
/** @typedef {import('./types').Event} Event */
/** @typedef {import('./types').ReducerResult} ReducerResult */
/** @typedef {import('./types').ReducerEnvironment} ReducerEnvironment */
/** @typedef {ReducerEnvironment & {protectPoolBatch?: boolean}} DispatchEnvironment */
/** @typedef {import('./snapshot').Snapshot} Snapshot */
/** @typedef {import('./snapshot').LegacyState} LegacyState */
/** @typedef {import('./snapshot').RuntimeOverrides} RuntimeOverrides */
/** @typedef {import('./types').CollectionsState} CollectionsState */
/** @typedef {import('./types').ExternalPhotoMetadataPayload} ExternalPhotoMetadataPayload */
/** @typedef {import('./types').CategoryEffectPayload} CategoryEffectPayload */

/**
 * Adapters may complete synchronously or return an awaited value/thenable.
 * Results remain opaque aliases; an unavailable adapter resolves undefined.
 * Payloads are forwarded by identity, not copied before adapter execution.
 *
 * @template P
 * @typedef {(payload: P) => unknown} PayloadAdapter
 */

/**
 * Mutable shell dependencies. State/collections, io.emit and concrete writers are required.
 * Runtime context is read afresh for reduction/refresh (not awaited); only an
 * omitted/undefined reader receives the default. Optional non-functions are
 * ignored by effect handlers. No adapter validation or rollback is performed.
 * Manual override runs synchronously before launch/kill; its result is ignored,
 * not awaited. Weather completion is discarded and ordinary Error failures are
 * warned/swallowed; nullish failures or warning failures can still reject.
 * runCrawler is suppressed only when NODE_ENV is exactly 'test'. Concrete writers
 * are required for their effects, awaited before flags/later effects/events, and
 * have no hidden module-owned fallback. Their opaque results remain ignored.
 *
 * @typedef {object} DispatcherDependencies
 * @property {LegacyState} state
 * @property {CollectionsState} collections
 * @property {(collections: CollectionsState, state: LegacyState) => unknown} persistCollections
 * @property {(collections: CollectionsState, state: LegacyState) => unknown} [persistPoolPolicy]
 * @property {(collections: CollectionsState, state: LegacyState) => unknown} [persistDisplayPreference]
 * @property {(collections: CollectionsState, state: LegacyState) => unknown} [persistPhotoMetadata]
 * @property {(entries: Record<string, unknown>) => unknown} persistEnvVars
 * @property {{emit: (event: 'photo-update' | 'state-sync', payload: import('./types').FeedPhoto | LegacyState) => unknown}} io
 * @property {((options?: {readOnly?:boolean}) => RuntimeOverrides)} [getRuntimeContext]
 * @property {(() => unknown)} [launchKioskBrowser]
 * @property {(() => unknown)} [killKioskBrowser]
 * @property {((active: boolean) => unknown)} [setManualOverride]
 * @property {PayloadAdapter<ExternalPhotoMetadataPayload>} [persistExternalPhotoMetadata]
 * @property {PayloadAdapter<CategoryEffectPayload>} [refreshActiveFeed]
 * @property {PayloadAdapter<CategoryEffectPayload>} [runCrawler]
 * @property {(payload: {url:string,patch:{rating?:number|null,loved?:boolean},expected:{revision:string,owners:string},capability:string}) => unknown} [commitPhotoCuration]
 * @property {PayloadAdapter<{url: string, comment: string, expected: string}>} [savePhotoComment]
 * @property {PayloadAdapter<CategoryEffectPayload>} [startRecrawlJob]
 * @property {PayloadAdapter<CategoryEffectPayload>} [startVisionAnalysisJob]
 * @property {(() => unknown)} [triggerWeatherUpdate]
 */

/**
 * Public methods retain shell effects: refresh mutates legacy state and returns
 * its snapshot; broadcast refreshes before emitting and returns undefined.
 * Event emission is synchronous; returned emitter promises are not awaited.
 *
 * @typedef {{
 *   refreshSnapshot: () => Snapshot,
 *   broadcastStateSync: () => void,
 *   dispatchCommand: (command: Command | null | undefined, env?: DispatchEnvironment) => Promise<DispatchResult | null>
 * }} DomainDispatcher
 */

/**
 * Completed sequential handler result. Effect identity is retained and value is
 * the awaited, unvalidated adapter result (including undefined for no handler).
 *
 * @typedef {{ effect: Effect, value: unknown }} EffectResult
 */

/**
 * Snapshot captured before effects; callbacks and state-sync may subsequently
 * change the live shell. Results stay aligned with reducer effects, not cloned.
 * Reducer, snapshot and emitted photos preserve raw active URL values; dispatch
 * does not validate or serialize them before handing them to the emitter.
 *
 * @typedef {{ reducerResult: ReducerResult, snapshot: Snapshot, effectResults: EffectResult[], curation?: {url?:unknown,capability?:unknown,conflict?:unknown,editable?:unknown} }} DispatchResult
 */

const callIfFunction = (handler, ...args) => (
  typeof handler === 'function'
    ? handler(...args)
    : undefined
);

const callOptionalPayloadHandler = (handler) => (effect) => (
  callIfFunction(handler, effect.payload || {})
);

const skipInTest = (handler) => (effect) => (
  process.env.NODE_ENV !== 'test'
    ? handler(effect)
    : undefined
);

const normalizeRecord = (value) => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {}
);

const normalizeRuntimeFlags = (runtimeFlags) => Object.fromEntries(
  Object.entries(normalizeRecord(runtimeFlags)).map(([flag, enabled]) => [flag, Boolean(enabled)])
);

const applyRuntimeFlags = (state, runtimeFlags) => Object.assign(
  state,
  normalizeRuntimeFlags(runtimeFlags)
);

const normalizeEnvVarEffectPayload = (effect) => ({
  entries: normalizeRecord(effect.payload?.entries),
  runtimeFlags: normalizeRecord(effect.payload?.runtimeFlags)
});

const createManualOverrideEffect = (setManualOverride, value, handler) => async () => {
  callIfFunction(setManualOverride, value);
  return callIfFunction(handler);
};

const createWeatherRefreshEffect = (triggerWeatherUpdate) => async () => {
  if (typeof triggerWeatherUpdate !== 'function') {
    return undefined;
  }

  try {
    await triggerWeatherUpdate();
  } catch (error) {
    console.warn('[Domain Dispatch] Weather refresh failed after state update:', error.message);
  }

  return undefined;
};

/**
 * Capture own enumerable string-keyed handlers once and resolve by item type.
 *
 * The returned interpreter is data-last at the item boundary: callers keep
 * their own sequencing/result algebra while sharing closed type dispatch.
 * Unknown types and non-callable captured entries return undefined. Selected
 * handlers receive the original item and their result is returned unawaited;
 * accessor/handler failures propagate. This contract retains the union of
 * handler results, but does not validate or correlate item payloads with keys.
 *
 * @template {Record<string, (...args: any[]) => unknown>} H
 * @param {H} handlers
 * @returns {(item: { type?: string } | null | undefined) => ReturnType<H[keyof H]> | undefined}
 */
const createTypedHandlerInvoker = (handlers) => {
  const resolveHandler = createClosedInterpreter(handlers);

  return (item) => callIfFunction(resolveHandler(item?.type), item);
};

const createEffectInterpreter = (effectHandlers) => {
  const invokeHandler = createTypedHandlerInvoker(effectHandlers);
  const interpret = async (effectResults, effect) => [
    ...effectResults,
    {
      effect,
      value: await invokeHandler(effect)
    }
  ];

  return reduceAsyncSequentially(interpret, []);
};

const createEventEmitter = (eventHandlers) => {
  const invokeHandler = createTypedHandlerInvoker(eventHandlers);

  return (events = []) => {
    events.forEach((event) => {
      invokeHandler(event);
    });
  };
};

/** @param {Omit<DispatcherDependencies, 'io' | 'getRuntimeContext'>} dependencies */
function createEffectHandlers({
  state,
  collections,
  persistCollections,
  persistEnvVars,
  launchKioskBrowser,
  killKioskBrowser,
  setManualOverride,
  persistExternalPhotoMetadata,
  refreshActiveFeed,
  runCrawler,
  savePhotoComment,
  startRecrawlJob,
  startVisionAnalysisJob,
  triggerWeatherUpdate
}) {
  return {
    persist: async () => {
      await persistCollections(collections, state);
    },
    'persist-external-photo-metadata': callOptionalPayloadHandler(persistExternalPhotoMetadata),
    'refresh-active-feed': callOptionalPayloadHandler(refreshActiveFeed),
    'launch-kiosk': createManualOverrideEffect(setManualOverride, true, launchKioskBrowser),
    'kill-kiosk': createManualOverrideEffect(setManualOverride, false, killKioskBrowser),
    'run-crawler': skipInTest(callOptionalPayloadHandler(runCrawler)),
    'persist-env-vars': async (effect) => {
      const { entries, runtimeFlags } = normalizeEnvVarEffectPayload(effect);

      await persistEnvVars(entries);
      applyRuntimeFlags(state, runtimeFlags);

      return {
        entries: { ...entries },
        runtimeFlags: { ...runtimeFlags }
      };
    },
    'save-photo-comment': callOptionalPayloadHandler(savePhotoComment),
    'start-recrawl-job': callOptionalPayloadHandler(startRecrawlJob),
    'start-vision-analysis-job': callOptionalPayloadHandler(startVisionAnalysisJob),
    'refresh-weather': createWeatherRefreshEffect(triggerWeatherUpdate)
  };
}

function createEventHandlers({ state, io, broadcastStateSync }) {
  return {
    'photo-update': () => {
      if (state.activePhoto) {
        io.emit('photo-update', state.activePhoto);
      }
    },
    'state-sync': () => {
      broadcastStateSync();
    }
  };
}

/**
 * Capture adapters once; keep state/context reads and ordered effects in the shell.
 * @param {DispatcherDependencies} dependencies
 * @returns {DomainDispatcher}
 */
function createDomainDispatcher({
  state,
  collections,
  persistCollections,
  persistPoolPolicy = persistCollections,
  persistDisplayPreference = persistCollections,
  persistPhotoMetadata = persistCollections,
  commitPhotoCuration,
  persistEnvVars,
  io,
  getRuntimeContext = () => ({}),
  launchKioskBrowser,
  killKioskBrowser,
  setManualOverride,
  persistExternalPhotoMetadata,
  refreshActiveFeed,
  runCrawler,
  savePhotoComment,
  startRecrawlJob,
  startVisionAnalysisJob,
  triggerWeatherUpdate
}) {
  // The boot epoch rejects requests from older processes; the monotonic
  // sequence lets clients order snapshots across HTTP and socket transports.
  const consentEpoch = randomUUID();
  let consentSequence = 0n;
  const advanceConsentRevision = () => {
    state.fallbackConsentRevision = `${consentEpoch}:${++consentSequence}`;
  };
  advanceConsentRevision();
  function refreshSnapshot() {
    return syncLegacySnapshot(state, collections, getRuntimeContext());
  }

  function broadcastStateSync() {
    refreshSnapshot();
    io.emit('state-sync', state);
  }

  /**
   * @param {Command} command
   * @param {ReducerEnvironment} [env={}]
   * @returns {ReducerResult}
   */
  const reduceCommand = (command, env = {}) => reduceDomainCommand(
    buildDomainState(state, collections, command.type === 'set-photo-curation' ? getRuntimeContext({readOnly:true}) : getRuntimeContext()),
    command,
    env
  );

  const applyReducerResult = (reducerResult) => applyDomainState(
    state,
    collections,
    reducerResult.nextState
  );

  const effectHandlers = createEffectHandlers({
    state,
    collections,
    persistCollections,
    persistEnvVars,
    launchKioskBrowser,
    killKioskBrowser,
    setManualOverride,
    persistExternalPhotoMetadata,
    refreshActiveFeed,
    runCrawler,
    savePhotoComment,
    startRecrawlJob,
    startVisionAnalysisJob,
    triggerWeatherUpdate
  });
  const eventHandlers = createEventHandlers({ state, io, broadcastStateSync });
  const interpretEffects = createEffectInterpreter(effectHandlers);
  // ponytail: strict persistence covers pool policy/keywords/sources and explicit display/playback preference saves.
  const interpretPolicyEffects = createEffectInterpreter({
    ...effectHandlers,
    persist: async () => { await persistPoolPolicy(collections, state); }
  });
  const interpretDisplayEffects = createEffectInterpreter({
    ...effectHandlers,
    persist: async () => { await persistDisplayPreference(collections, state); }
  });
  // ponytail: share one guarded writer for automatic slideshow observations.
  const interpretMetadataEffects = createEffectInterpreter({
    ...effectHandlers,
    persist: async () => { await persistPhotoMetadata(collections, state); }
  });
  const emitEvents = createEventEmitter(eventHandlers);
  const emitCurationEvents = createEventEmitter(createEventHandlers({state,io,
    broadcastStateSync: () => { io.emit('state-sync',state); }}));

  /**
   * Reduce -> apply snapshot -> await effects in order -> emit events.
   * A missing command resolves null before reading runtime/environment inputs.
   * Rejections propagate; applied state and completed effects are not rolled back,
   * and pending events are not emitted after an effect failure.
   *
   * @param {Command | null | undefined} command
   * @param {DispatchEnvironment} [env={}]
   * @returns {Promise<DispatchResult | null>}
   * @throws {unknown} Reduction, snapshot, effect, or event failures reject the promise.
   */
  async function dispatchCommand(command, env = {}) {
    if (!command) {
      return null;
    }

    if (command.type === 'patch-state' && Object.prototype.hasOwnProperty.call(command.payload || {}, 'allowOpenAiFallback')) {
      advanceConsentRevision();
    }

    /** @type {ReducerResult} */
    const reducerResult = reduceCommand(command, env);
    // ponytail: this single-file contract commits synchronously BEFORE applying memory.
    // Legacy writers/effects retain their original ordering and failure semantics.
    if (command.type === 'set-photo-curation') {
      if (!command.payload) throw new Error('Curation payload required.');
      if (typeof commitPhotoCuration !== 'function') throw new Error('Curation writer unavailable.');
      const value = commitPhotoCuration(command.payload);
      if (!value || typeof value !== 'object' || 'then' in value) throw new Error('Curation commit must finish synchronously.');
      const confirmation = /** @type {{url?:unknown,capability?:unknown,conflict?:unknown,editable?:unknown}} */ (value);
      if (confirmation.url !== command.payload?.url || confirmation.capability !== 'curated-fields-v1'
        || (!confirmation.conflict && confirmation.editable !== true)) throw new Error('Invalid durable curation confirmation.');
      const snapshot = confirmation.conflict ? buildSnapshot(buildDomainState(state,collections,getRuntimeContext({readOnly:true}))) : applyReducerResult(reducerResult);
      if (!confirmation.conflict) emitCurationEvents(reducerResult.events);
      return {reducerResult, snapshot, effectResults:[], curation:confirmation};
    }
    const snapshot = applyReducerResult(reducerResult);
    const interpret = (command.type === 'set-pool-policy' || command.type === 'set-pool-keywords' || command.type === 'merge-pool-feed-config' || env.protectPoolBatch === true) ? interpretPolicyEffects
      : (command.type === 'report-photo-metadata' || command.type === 'mark-photo-broken') ? interpretMetadataEffects
      : command.type === 'patch-state' && (hasDurableDisplayPreference(command.payload) || hasDurableExclusions(command.payload) || hasDurableLayoutPreference(command.payload) || hasDurablePlaybackPreference(command.payload)) ? interpretDisplayEffects
        : interpretEffects;
    const effectResults = await interpret(reducerResult.effects);

    emitEvents(reducerResult.events);

    return { reducerResult, snapshot, effectResults };
  }

  return {
    broadcastStateSync,
    dispatchCommand,
    refreshSnapshot
  };
}

module.exports = {
  createDomainDispatcher,
  createEffectInterpreter,
  createEventEmitter,
  createTypedHandlerInvoker,
  normalizeRuntimeFlags
};
