// @ts-check

const { randomUUID } = require('node:crypto');
const { assertFallbackRevokeOnly, hasDurableDisplayPreference, hasDurableExclusions, hasDurableLayoutPreference, hasDurableLocation, hasDurablePlaybackPreference, hasDurableVision } = require('./statePatch.js');
const { reduceDomainCommand } = require('./reducer.js');
const { patchCuratedRows } = require('./photoCuration.js');
const { applyDomainState, buildDomainState, buildSnapshot, syncLegacySnapshot, publicPhoto, publicSnapshot } = require('./snapshot.js');
const { reduceAsyncSequentially } = require('../utils/asyncReduce.js');
const { createClosedInterpreter } = require('../utils/fn.js');

// ponytail: one command set owns the existing strict photo-edit paths.
const PHOTO_EDIT_COMMANDS = new Set(['rate-photo', 'set-photo-crop', 'set-photo-prevent-pairing', 'set-photo-loved']);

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
 * @property {(collections: CollectionsState, state: LegacyState, previousCollections?: CollectionsState, report?: {url:string,orientation?:unknown,width?:unknown,height?:unknown}) => unknown} [persistPhotoMetadata]
 * @property {boolean} [commitPhotoMetadataBeforeApply] Use the synchronous metadata writer before publishing its local projection.
 * @property {(collections: CollectionsState, state: LegacyState) => unknown} [persistPhotoEdit]
 * @property {(collections: CollectionsState, state: LegacyState) => unknown} [commitPoolCreation] Synchronous strict writer.
 * @property {(collections: CollectionsState, state: LegacyState, previousCollections: CollectionsState) => unknown} [commitPoolDeletion] Synchronous strict writer.
 * @property {(collections: CollectionsState, state: LegacyState, previousCollections: CollectionsState) => unknown} [commitLocalPhotoEdit] Synchronous single-owner writer.
 * @property {PayloadAdapter<ExternalPhotoMetadataPayload>} [commitExternalPhotoEdit] Synchronous strict single-owner writer.
 * @property {boolean} [persistPhotoEditNoops] Persist identical edit retries with the edit writer.
 * @property {PayloadAdapter<ExternalPhotoMetadataPayload>} [persistExternalPhotoEdit]
 * @property {(entries: Record<string, unknown>) => unknown} persistEnvVars
 * @property {{emit: (event: 'photo-update' | 'state-sync', payload: import('./types').FeedPhoto | LegacyState | null) => unknown}} io
 * @property {(snapshot: LegacyState) => unknown} [publishSnapshot]
 * @property {((options?: {readOnly?:boolean, requestedCategories?:unknown}) => RuntimeOverrides)} [getRuntimeContext]
 * @property {(() => unknown)} [launchKioskBrowser]
 * @property {(() => unknown)} [killKioskBrowser]
 * @property {((active: boolean) => unknown)} [setManualOverride]
 * @property {(() => void)} [onScreensaverIntent] Invalidate older idle observations, including on no-op commands.
 * @property {(() => {browserRunning?: boolean, manualOverride?: boolean})} [getDisplayContext] Read only the kiosk owner, not unrelated feed context.
 * @property {((url:string) => void)} [onBrokenPhotoReport] Invalidate outstanding recovery observations even for no-op reports.
 * @property {((payload:any) => void)} [onRecoveryCommitted] Bind an exact retry to the committed runtime occurrence.
 * @property {PayloadAdapter<ExternalPhotoMetadataPayload>} [persistExternalPhotoMetadata]
 * @property {PayloadAdapter<CategoryEffectPayload>} [refreshActiveFeed]
 * @property {PayloadAdapter<CategoryEffectPayload>} [runCrawler]
 * @property {(payload: {url:string,patch:{rating?:number|null,loved?:boolean,isBroken?:false},expected:{revision:string,owners:string,generation?:string},capability:string}) => unknown} [commitPhotoCuration]
 * @property {PayloadAdapter<{url: string, comment: string, expected: string, generation?: string}>} [savePhotoComment]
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
 * Ordinary commands capture a snapshot before effects; callbacks and state-sync may
 * subsequently change the shell. A display intent or private comment returns
 * only its effect result; neither rebuilds unrelated feed state for a snapshot.
 * Reducer, snapshot and emitted photos preserve raw active URL values; dispatch
 * does not validate or serialize them before handing them to the emitter.
 *
 * @typedef {{ reducerResult: ReducerResult, snapshot: Snapshot, effectResults: EffectResult[], curation?: {url?:unknown,capability?:unknown,conflict?:unknown,editable?:unknown} } | { displayIntent: true, effectResults: EffectResult[] } | { privateComment: true, effectResults: EffectResult[] }} DispatchResult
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
  return callIfFunction(handler, true);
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
    let firstFailure, failed = false;
    // ponytail: attempt each ordered announcement even if an earlier one fails.
    events.forEach((event) => {
      try { invokeHandler(event); }
      catch (error) {
        if (!failed) { firstFailure = error; failed = true; }
      }
    });
    if (failed) throw firstFailure;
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
    // A null hint still invalidates an old visible photo after the last removal.
    'photo-update': () => { io.emit('photo-update', publicPhoto(state.activePhoto ?? null)); },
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
  commitPhotoMetadataBeforeApply = false,
  persistPhotoEdit = persistCollections,
  commitPoolCreation,
  commitPoolDeletion,
  persistPhotoEditNoops = false,
  commitLocalPhotoEdit,
  commitExternalPhotoEdit,
  commitPhotoCuration,
  onRecoveryCommitted,
  onBrokenPhotoReport,
  onScreensaverIntent,
  getDisplayContext,
  persistEnvVars,
  io,
  publishSnapshot = snapshot => io.emit('state-sync', snapshot),
  getRuntimeContext = () => ({}),
  launchKioskBrowser,
  killKioskBrowser,
  setManualOverride,
  persistExternalPhotoMetadata,
  persistExternalPhotoEdit = persistExternalPhotoMetadata,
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
  let displayIntentSequence = 0;
  const advanceConsentRevision = () => {
    state.fallbackConsentRevision = `${consentEpoch}:${++consentSequence}`;
  };
  advanceConsentRevision();
  // Opaque boot-scoped token; every model intent consumes it, even a no-op.
  state.visionModelRevision = randomUUID();
  state.slideshowRevision = randomUUID();
  function refreshSnapshot(options) {
    return syncLegacySnapshot(state, collections, getRuntimeContext(options));
  }

  function broadcastStateSync(options) {
    refreshSnapshot(options);
    publishSnapshot(publicSnapshot(state));
  }

  /**
   * @param {Command} command
   * @param {ReducerEnvironment} [env={}]
   * @returns {ReducerResult}
   */
  const reduceCommand = (command, env = {}) => reduceDomainCommand(
    buildDomainState(state, collections, (command.type === 'set-photo-curation') ? getRuntimeContext({readOnly:true})
      : command.type === 'select-categories' ? getRuntimeContext({requestedCategories:command.payload?.categories}) : getRuntimeContext()),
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
  // ponytail: only the writer varies; retain the same ordered effect handlers.
  /** @param {(collections: CollectionsState, state: LegacyState) => unknown} persist */
  const withPersistence = persist => createEffectInterpreter({
    ...effectHandlers,
    persist: async () => { await persist(collections, state); }
  });
  const interpretPolicyEffects = withPersistence(persistPoolPolicy);
  const interpretDisplayEffects = withPersistence(persistDisplayPreference);
  // Capture the pre-update arrays for the same existing snapshot writer.
  /** @param {CollectionsState | undefined} previous @param {{url:string,orientation?:unknown,width?:unknown,height?:unknown} | undefined} report */
  const interpretMetadataEffects = (previous, report) => withPersistence((next, current) => persistPhotoMetadata(next, current, previous, report));
  const interpretPhotoEditEffects = createEffectInterpreter({
    ...effectHandlers,
    persist: async () => { await persistPhotoEdit(collections, state); },
    'persist-external-photo-metadata': callOptionalPayloadHandler(persistExternalPhotoEdit)
  });
  const emitEvents = createEventEmitter(eventHandlers);
  const emitCurationEvents = createEventEmitter(createEventHandlers({state,io,
    broadcastStateSync: () => { publishSnapshot(publicSnapshot(state)); }}));

  /**
   * Reduce -> apply snapshot -> await effects in order -> emit events, except
   * opted-in pool creation/deletion commits its candidate before applying the snapshot.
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

    if (command.type === 'set-photo-comment' && command.payload) {
      // ponytail: a private text effect does not need an unrelated playback snapshot.
      /** @type {Effect} */
      const effect = {type:'save-photo-comment', payload:command.payload};
      return {privateComment:true, effectResults:await interpretEffects([effect])};
    }

    if (command.type === 'mark-photo-broken') callIfFunction(onBrokenPhotoReport, command.payload?.url);
    if (command.type === 'patch-state') assertFallbackRevokeOnly(command.payload || {});
    if (command.type === 'add-pool' && commitPoolCreation) {
      const { name } = command.payload;
      if (name === 'Google Photos' || collections[name] || state.searchKeywords?.[name]) {
        throw new Error('Pool already exists.');
      }
    }
    if (command.type === 'patch-state' && Object.prototype.hasOwnProperty.call(command.payload || {}, 'allowOpenAiFallback')) {
      advanceConsentRevision();
    }

    if (command.type === 'set-screensaver-active' && typeof command.payload?.active === 'boolean') {
      // ponytail: display intent owns only kiosk flags, not an unrelated feed projection.
      const active = command.payload.active;
      const sequence = ++displayIntentSequence;
      /** @type {Effect} */
      const effect = active ? { type: 'launch-kiosk' } : { type: 'kill-kiosk' };
      if (typeof (active ? launchKioskBrowser : killKioskBrowser) !== 'function') throw new Error('Kiosk control unavailable.');
      callIfFunction(onScreensaverIntent);
      if (active) state.screensaverActive = true;
      const value = await effectHandlers[effect.type]();
      if (sequence === displayIntentSequence) {
        if (!active) state.screensaverActive = false;
        const { browserRunning, manualOverride } = callIfFunction(getDisplayContext) ?? {};
        const flags = { screensaverActive: state.screensaverActive,
          ...(typeof browserRunning === 'boolean' ? { browserRunning } : {}),
          ...(typeof manualOverride === 'boolean' ? { manualOverride } : {}) };
        Object.assign(state, flags);
        state.runtime = { ...normalizeRecord(state.runtime), ...flags };
        publishSnapshot(publicSnapshot(state));
      }
      return { displayIntent: true, effectResults: [{ effect, value }] };
    }

    /** @type {ReducerResult} */
    const reducerResult = reduceCommand(command, env);
    // A URL alone cannot identify one of several occurrences within an owner. Refuse
    // before applying any projection; an occurrence-aware API can replace this guard.
    if (persistPhotoEditNoops && PHOTO_EDIT_COMMANDS.has(command.type)) {
      const url = command.payload?.url;
      const { collections: local, externalCollections: external } = reducerResult.nextState.library;
      const countMatches = rows => Object.values(rows || {}).flat().filter(photo => photo?.url === url).length;
      const localMatches = countMatches(local), externalMatches = countMatches(external);
      if (localMatches > 1 || externalMatches > 1 || (localMatches && externalMatches)) throw new Error('Photo identity is ambiguous; edit was not applied.');
      if (!localMatches && !externalMatches) throw new Error('Photo persistence could not be confirmed.');
    }
    // ponytail: single-owner edits use the existing synchronous writer before memory;
    // ambiguous cross-owner edits are refused above until occurrence identity exists.
    if (persistPhotoEditNoops && commitLocalPhotoEdit && PHOTO_EDIT_COMMANDS.has(command.type)) {
      const url = command.payload?.url;
      const { collections: local, externalCollections: external } = reducerResult.nextState.library;
      const contains = rows => Object.values(rows || {}).some(photos => photos.some(photo => photo?.url === url));
      if (contains(local) && !contains(external)) {
        const candidateState = { ...state }, candidateCollections = { ...collections };
        applyDomainState(candidateState, candidateCollections, reducerResult.nextState);
        const written = commitLocalPhotoEdit(candidateCollections, candidateState, collections);
        if (written && typeof written === 'object' && 'then' in written) throw new Error('Photo commit must be synchronous.');
        const snapshot = applyReducerResult(reducerResult);
        const effectResults = [];
        for (const effect of reducerResult.effects) {
          if (effect.type === 'persist') effectResults.push({ effect, value: undefined });
          else effectResults.push(...await interpretPhotoEditEffects([effect]));
        }
        emitEvents(reducerResult.events);
        return { reducerResult, snapshot, effectResults };
      }
    }
    // ponytail: a single external owner can commit synchronously before publishing
    // the dispatcher snapshot; the writer atomically replaces the cache.
    if (persistPhotoEditNoops && typeof commitExternalPhotoEdit === 'function'
      && PHOTO_EDIT_COMMANDS.has(command.type)) {
      const { url } = command.payload;
      const { collections: local, externalCollections: external } = reducerResult.nextState.library;
      const contains = rows => Object.values(rows || {}).some(photos => photos.some(photo => photo?.url === url));
      if (!contains(local) && contains(external)) {
        const effect = reducerResult.effects.find(item => item.type === 'persist-external-photo-metadata');
        const metadata = effect?.payload.metadata ?? Object.fromEntries(Object.entries(command.payload).filter(([key]) => key !== 'url' && key !== 'preserveActive'));
        const written = commitExternalPhotoEdit({ url, metadata });
        if (written && typeof written === 'object' && 'then' in written) throw new Error('Photo commit must be synchronous.');
        const snapshot = applyReducerResult(reducerResult);
        const effectResults = [];
        for (const item of reducerResult.effects) {
          if (item.type === 'persist-external-photo-metadata') effectResults.push({ effect: item, value: written });
          else effectResults.push(...await interpretPhotoEditEffects([item]));
        }
        emitEvents(reducerResult.events);
        return { reducerResult, snapshot, effectResults };
      }
    }
    // The configured synchronous metadata writer can refuse a stale local view.
    // Do that before publishing memory, so an identical retry cannot look saved.
    if (commitPhotoMetadataBeforeApply
      && (command.type === 'report-photo-metadata' || command.type === 'mark-photo-broken')
      && reducerResult.effects.some(effect => effect.type === 'persist')) {
      if (reducerResult.effects[0]?.type !== 'persist') throw new Error('Metadata persistence order is invalid.');
      const previousCollections = { ...collections };
      const candidateState = { ...state }, candidateCollections = { ...collections };
      applyDomainState(candidateState, candidateCollections, reducerResult.nextState);
      const report = command.type === 'report-photo-metadata' ? command.payload : undefined;
      const written = persistPhotoMetadata(candidateCollections, candidateState, previousCollections, report);
      if (written && typeof written === 'object' && 'then' in written) throw new Error('Metadata commit must be synchronous.');
      // ponytail: keep playback effects, but do not publish an unconfirmed collection.
      const applied = written === false ? { ...reducerResult, nextState: { ...reducerResult.nextState,
        library: { ...reducerResult.nextState.library, collections: previousCollections } } } : reducerResult;
      const snapshot = applyReducerResult(applied);
      const effectResults = [
        { effect: reducerResult.effects[0], value: undefined },
        ...await interpretEffects(written === false ? [] : reducerResult.effects.slice(1))
      ];
      emitEvents(reducerResult.events);
      if (written === false && command.type === 'mark-photo-broken') throw new Error('The photo broken status could not be confirmed.');
      return { reducerResult: applied, snapshot, effectResults };
    }
    const poolCommit = command.type === 'add-pool' ? commitPoolCreation : command.type === 'delete-pool' ? commitPoolDeletion : undefined;
    if (poolCommit) {
      if (reducerResult.effects[0]?.type !== 'persist') throw new Error('Pool change could not be confirmed.');
      // The synchronous commit keeps a failed candidate out of live memory.
      // Later effects or broadcasts can still leave the response uncertain.
      const candidateState = { ...state }, candidateCollections = { ...collections };
      applyDomainState(candidateState, candidateCollections, reducerResult.nextState);
      const written = poolCommit(candidateCollections, candidateState, collections);
      if (written && typeof written === 'object' && 'then' in written) throw new Error('Pool commit must be synchronous.');
      const snapshot = applyReducerResult(reducerResult);
      const effectResults = [
        { effect: reducerResult.effects[0], value: undefined },
        ...await interpretEffects(reducerResult.effects.slice(1))
      ];
      emitEvents(reducerResult.events);
      return { reducerResult, snapshot, effectResults };
    }
    if (command.type === 'patch-state' && command.payload?.visionConfig
      && ['model', 'fallbackModel'].some(field => Object.hasOwn(command.payload.visionConfig, field))) {
      state.visionModelRevision = randomUUID();
    }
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
      // The domain projection adds compatibility defaults to every row. A
      // curation save owns only its explicit fields, so retain the raw runtime
      // rows for later writers instead of publishing those unrelated defaults.
      const snapshot = confirmation.conflict ? buildSnapshot(buildDomainState(state,collections,getRuntimeContext({readOnly:true}))) : (() => {
        const patched = patchCuratedRows(collections, command.payload.url, command.payload.patch);
        const result = applyDomainState(state, {}, reducerResult.nextState);
        Object.assign(collections, patched);
        return result;
      })();
      if (!confirmation.conflict) {
        callIfFunction(onRecoveryCommitted, command.payload);
        emitCurationEvents(reducerResult.events);
      }
      return {reducerResult, snapshot, effectResults:[], curation:confirmation};
    }
    // Only changed Vision settings invalidate in-flight fallback; snapshot clones do not.
    const beforeVision = state.visionConfig || {};
    const afterVision = reducerResult.nextState.config.visionConfig || {};
    if (['apiUrl', 'apiKey', 'model', 'fallbackUrl', 'fallbackApiKey', 'fallbackModel']
      .some(field => beforeVision[field] !== afterVision[field])) {
      state.visionSettingsRevision = (state.visionSettingsRevision || 0) + 1;
    }
    const previousMetadata = command.type === 'report-photo-metadata' || command.type === 'mark-photo-broken' ? {...collections} : undefined;
    const metadataReport = command.type === 'report-photo-metadata' ? command.payload : undefined;
    const snapshot = applyReducerResult(reducerResult);
    const interpret = (command.type === 'set-pool-policy' || command.type === 'set-pool-keywords' || command.type === 'merge-pool-feed-config' || env.protectPoolBatch === true) ? interpretPolicyEffects
      : (command.type === 'report-photo-metadata' || command.type === 'mark-photo-broken') ? interpretMetadataEffects(previousMetadata, metadataReport)
      : PHOTO_EDIT_COMMANDS.has(command.type) ? interpretPhotoEditEffects
      : (command.type === 'update-excluded-keywords' || command.type === 'patch-state' && (hasDurableDisplayPreference(command.payload) || hasDurableExclusions(command.payload) || hasDurableLayoutPreference(command.payload) || hasDurableLocation(command.payload) || hasDurablePlaybackPreference(command.payload) || hasDurableVision(command.payload))) ? interpretDisplayEffects
        : interpretEffects;
    const effectResults = await interpret(reducerResult.effects);
    // An identical legacy exclusion retry must confirm storage after a failed write.
    if (command.type === 'update-excluded-keywords' && Array.isArray(command.payload?.keywords)
      && !reducerResult.effects.some(effect => effect.type === 'persist')) {
      await persistDisplayPreference(collections, state);
    }
    // A previous failed write may already have applied this edit in memory.
    // An opted-in strict writer must also persist an identical retry.
    if (persistPhotoEditNoops && interpret === interpretPhotoEditEffects) {
      const { url } = command.payload;
      const metadata = Object.fromEntries(Object.entries(command.payload).filter(([key]) => key !== 'url' && key !== 'preserveActive'));
      const contains = rows => Object.values(rows || {}).some(photos => photos.some(photo => photo?.url === url));
      const { collections: local, externalCollections } = reducerResult.nextState.library;
      const hasLocal = contains(local), hasExternal = contains(externalCollections);
      if (!hasLocal && !hasExternal) throw new Error('Photo persistence could not be confirmed.');
      if (hasLocal && !reducerResult.effects.some(effect => effect.type === 'persist')) {
        await persistPhotoEdit(collections, state);
      }
      if (hasExternal && !reducerResult.effects.some(effect => effect.type === 'persist-external-photo-metadata')) {
        if (typeof persistExternalPhotoEdit !== 'function') throw new Error('Photo persistence could not be confirmed.');
        await persistExternalPhotoEdit({ url, metadata });
      }
    }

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
