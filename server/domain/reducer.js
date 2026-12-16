// @ts-check

/**
 * @typedef {import('./types').Command} Command
 * @typedef {import('./types').CommandPayloads} CommandPayloads
 * @typedef {import('./types').DomainState} DomainState
 * @typedef {import('./types').Effect} Effect
 * @typedef {import('./types').Event} Event
 * @typedef {import('./types').FeedPhoto} FeedPhoto
 * @typedef {import('./types').Photo} Photo
 * @typedef {import('./types').PhotoMetadataPatch} PhotoMetadataPatch
 * @typedef {import('./selectors').PhotoUpdater & ((photo: FeedPhoto) => FeedPhoto)} LibraryFeedUpdater
 * @typedef {import('./types').ReducerEnvironment} ReducerEnvironment
 * @typedef {import('./types').ReducerResult} ReducerResult
 */

const {
  buildBalancedFeed,
  filterVisiblePhotos,
  findPhotoInFeed,
  getActivePhoto,
  getPhotoByUrl,
  normalizeCategorySelection,
  selectSequentialPhoto,
  selectSmartPhoto,
  updatePhotoInLibraries
} = require('./selectors.js');
const {
  keywordEntriesEqual,
  normalizeKeywordEntries
} = require('../utils/keywordSpecs.js');
const { createIndexedInterpreter } = require('../utils/fn.js');
const {
  hasDurableExclusions,
  hasDurableLayoutPreference,
  hasDurableLocation,
  hasDurableDisplayPreference,
  hasDurablePlaybackPreference,
  hasDurableVision,
  assertVisionLocalOnly,
  normalizeManualLocation,
  normalizeVisionConfigPatch,
  STATE_PATCH_FIELDS
} = require('./statePatch.js');
const { normalizePoolPolicy } = require('./poolRetention.js');
const { isDisallowedPhotoSelection } = require('../utils/photoPolicy.js');

const GOOGLE_PHOTOS_CATEGORY = 'Google Photos';

/**
 * Clone the domain-owned containers before mutation, not arbitrary nested data.
 * Keyword entries are normalized; optional maps default to fresh empty objects,
 * missing vision config stays undefined and falsy weather becomes null. Nested
 * metadata, feed-config values, policies and weather subrecords retain aliases.
 * This intended input contract is not runtime validation; native reads, spreads,
 * normalization and malformed-input failures keep their existing order.
 * @param {DomainState} state
 * @returns {DomainState}
 */
function cloneState(state) {
  return {
    config: {
      ...state.config,
      widgets: { ...state.config.widgets },
      searchKeywords: Object.fromEntries(
        Object.entries(state.config.searchKeywords).map(([category, keywords]) => [
          category,
          normalizeKeywordEntries(keywords)
        ])
      ),
      feedConfigs: { ...state.config.feedConfigs },
      poolPolicies: { ...state.config.poolPolicies },
      excludedKeywords: [...state.config.excludedKeywords],
      manualLocation: { ...state.config.manualLocation },
      visionConfig: state.config.visionConfig ? { ...state.config.visionConfig } : undefined
    },
    runtime: {
      ...state.runtime,
      newsSentiment: { ...state.runtime.newsSentiment },
      physicalWeather: { ...state.runtime.physicalWeather },
      weather: state.runtime.weather ? { ...state.runtime.weather } : null
    },
    library: {
      collections: Object.fromEntries(
        Object.entries(state.library.collections).map(([category, photos]) => [
          category,
          photos.map((photo) => ({ ...photo }))
        ])
      ),
      externalCollections: Object.fromEntries(
        Object.entries(state.library.externalCollections || {}).map(([category, photos]) => [
          category,
          photos.map((photo) => ({ ...photo }))
        ])
      ),
      photosList: state.library.photosList.map((photo) => ({ ...photo }))
    },
    playback: {
      ...state.playback,
      selectedCategories: [...state.playback.selectedCategories],
      poolSequenceCursors: { ...(state.playback.poolSequenceCursors || {}) }
    }
  };
}

/**
 * Wrap the original state and ordered descriptions without inspecting or copying
 * them. Only undefined outputs default to fresh arrays; this is not validation.
 * @template S
 * @param {S} nextState
 * @param {Event[]} [events]
 * @param {Effect[]} [effects]
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
function createResult(nextState, events = [], effects = []) {
  return { nextState, events, effects };
}

/**
 * Retain the state alias with independent, fresh empty outputs on every call.
 * @template S
 * @param {S} state
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
function unchangedResult(state) {
  return createResult(state, [], []);
}

/**
 * Describe state sync before forwarding the original effects, without running
 * them. Event construction failures propagate; effects default only if undefined.
 * @template S
 * @param {S} nextState
 * @param {Effect[]} [effects]
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
function stateSyncResult(nextState, effects = []) {
  return createResult(nextState, emitStateSync(), effects);
}

/**
 * Describe a complete state sync followed by a photo hint, retaining state/effect aliases.
 * Event construction and undefined-only defaults follow stateSyncResult.
 * @template S
 * @param {S} nextState
 * @param {Effect[]} [effects]
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
function photoUpdateResult(nextState, effects = []) {
  return createResult(nextState, emitPhotoUpdate(), effects);
}

/**
 * Forward state/effect aliases with fresh empty events; do not execute effects.
 * @template S
 * @param {S} state
 * @param {Effect[]} [effects]
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
function effectOnlyResult(state, effects = []) {
  return createResult(state, [], effects);
}

/**
 * Resolve a value or call its factory with the original context. Arrays are
 * returned by identity; callable values are always invoked, not treated as data.
 * No validation, fallback, cloning, or exception handling occurs here.
 * @template T, C
 * @param {T | ((context: C) => T)} output
 * @param {C} nextState
 * @returns {T}
 */
function resolveMutationOutput(output, nextState) {
  if (Array.isArray(output)) {
    return output;
  }

  if (typeof output === 'function') {
    return /** @type {(context: C) => T} */ (output)(nextState);
  }

  return output;
}

/**
 * Assemble canonical event/effect descriptions without executing them. Context
 * defaults only when undefined; effects resolve before events, and persistence
 * is prepended afterwards. Falsy resolved outputs become fresh empty arrays.
 * These types describe intended callers, not runtime validation: truthy malformed
 * values pass through or may fail when persistence spreads effects.
 * @template C
 * @typedef {{events?: Event[] | null | false | 0 | '' | ((context: C) => Event[] | null | undefined | false | 0 | ''), effects?: Effect[] | null | false | 0 | '' | ((context: C) => Effect[] | null | undefined | false | 0 | ''), persist?: boolean, context?: C}} MutationResultOptions
 */

/**
 * @template S, C
 * @overload
 * @param {S} nextState
 * @param {MutationResultOptions<C> & {context: Exclude<C, undefined>}} options
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
/**
 * @template S
 * @overload
 * @param {S} nextState
 * @param {MutationResultOptions<S> & {context?: undefined}} options
 * @returns {{nextState: S, events: Event[], effects: Effect[]}}
 */
/**
 * @param {any} nextState
 * @param {MutationResultOptions<any>} options
 * @returns {{nextState: any, events: Event[], effects: Effect[]}}
 */
function buildMutationResult(nextState, {
  events = emitStateSync(),
  effects = [],
  persist = false,
  context = nextState
}) {
  const resolvedEffects = resolveMutationOutput(effects, context) || [];

  return createResult(
    nextState,
    resolveMutationOutput(events, context) || [],
    persist ? withPersist(resolvedEffects) : resolvedEffects
  );
}

/**
 * Clone before applying a mutation. A truthy apply result selects the continuation
 * with that same clone; otherwise return the original state and fresh empty outputs.
 * Callback results and failures are not normalized or caught.
 * @template R
 * @param {DomainState} state
 * @param {(nextState: DomainState) => unknown} apply
 * @param {(nextState: DomainState) => R} onChanged
 * @returns {R | ReducerResult}
 */
const reduceClonedMutation = (state, apply, onChanged) => {
  const nextState = cloneState(state);

  return apply(nextState)
    ? onChanged(nextState)
    : unchangedResult(state);
};

/**
 * Apply a state mutation and, only when changed, resolve result factories with
 * the clone as context. Defaults are evaluated before cloning, even on no-ops.
 * @param {DomainState} state
 * @param {Omit<MutationResultOptions<DomainState>, 'context'> & {apply: (nextState: DomainState) => unknown}} options
 * @returns {ReducerResult}
 */
function reduceStateMutation(state, {
  apply,
  events = emitStateSync(),
  effects = [],
  persist = false
}) {
  return reduceClonedMutation(state, apply, (nextState) => buildMutationResult(nextState, {
    events,
    effects,
    persist
  }));
}

/**
 * @template C
 * @typedef {Omit<MutationResultOptions<DomainState>, 'context' | 'events' | 'effects'> & {apply: (nextState: DomainState, command: C) => unknown, events?: Event[] | null | false | 0 | '' | ((nextState: DomainState, command: C) => Event[] | null | undefined | false | 0 | ''), effects?: Effect[] | null | false | 0 | '' | ((nextState: DomainState, command: C) => Effect[] | null | undefined | false | 0 | '')}} CommandMutationOptions
 */

/**
 * Adapt command-aware callbacks to the state mutation boundary. The same
 * command and cloned state reach apply and, on change, each output factory.
 * Undefined outputs use state-mutation defaults; other values pass through.
 * Option reads, callback failures, and malformed inputs retain native behavior.
 * @template C
 * @param {DomainState} state
 * @param {C} command
 * @param {CommandMutationOptions<C>} options
 * @returns {ReducerResult}
 */
function reduceCommandMutation(state, command, {
  apply,
  events,
  effects,
  ...options
}) {
  return reduceStateMutation(state, {
    ...options,
    ...(events === undefined
      ? {}
      : {
          events: typeof events === 'function'
            ? (nextState) => events(nextState, command)
            : events
        }),
    ...(effects === undefined
      ? {}
      : {
          effects: typeof effects === 'function'
            ? (nextState) => effects(nextState, command)
            : effects
        }),
    apply: (nextState) => apply(nextState, command)
  });
}

/**
 * Partially apply a target selector and constant entries or a command-aware
 * entry reader. The reader receives the original command, clone and selected
 * target. Only a nonempty array is assigned; unchanged entries retain the
 * original state. Option spreading and native callback failures are unguarded.
 * @template C
 * @template {object} T
 * @param {(nextState: DomainState) => T} selectTarget
 * @param {ReadonlyArray<readonly [PropertyKey, unknown]> | null | undefined | false | ((command: C, nextState: DomainState, target: T) => unknown)} readEntries
 * @param {Omit<CommandMutationOptions<C>, 'apply'>} [options]
 * @returns {(state: DomainState, command: C) => ReducerResult}
 */
function buildEntriesCommandReducer(selectTarget, readEntries, options = {}) {
  return (state, command) => reduceCommandMutation(state, command, {
    ...options,
    apply: (nextState, currentCommand) => {
      const target = selectTarget(nextState);
      const entries = typeof readEntries === 'function'
        ? readEntries(currentCommand, nextState, target)
        : readEntries;

      return Array.isArray(entries) && entries.length > 0
        ? assignFields(target, entries)
        : false;
    }
  });
}

/**
 * Partially apply a single-field command update through the entries reducer.
 * The reader receives the original command and cloned state; its value is
 * assigned without validation. Field lookup/coercion, no-op identity, options
 * and failures follow the entries reducer's native behavior.
 * @template C, V
 * @template {object} T
 * @param {(nextState: DomainState) => T} selectTarget
 * @param {PropertyKey} field
 * @param {(command: C, nextState: DomainState) => V} readValue
 * @param {Omit<CommandMutationOptions<C>, 'apply'>} [options]
 * @returns {(state: DomainState, command: C) => ReducerResult}
 */
function buildFieldCommandReducer(selectTarget, field, readValue, options = {}) {
  return buildEntriesCommandReducer(
    selectTarget,
    (currentCommand, nextState) => [[field, readValue(currentCommand, nextState)]],
    options
  );
}

/**
 * @typedef {{state: DomainState, photoChanged: boolean}} FeedFinalization
 * @typedef {ReducerEnvironment & {direction?: 'next' | 'prev', forceReselect?: boolean, eventsFor?: Event[] | null | false | 0 | '' | ((finalized: FeedFinalization) => Event[] | null | undefined | false | 0 | ''), effects?: Effect[] | null | false | 0 | '' | ((finalized: FeedFinalization) => Effect[] | null | undefined | false | 0 | ''), persist?: boolean}} FeedMutationOptions
 */

/**
 * Recompute the feed and active photo, then describe events and effects using
 * the same finalization result. A custom event factory receives that result;
 * output resolution and persistence ordering belong to buildMutationResult.
 * The result retains the unvalidated active URL. Effects resolve before events;
 * persistence is described afterwards, not executed. Explicit falsy outputs
 * suppress defaults, and callback/accessor failures propagate unchanged.
 * @param {DomainState} nextState
 * @param {FeedMutationOptions} options
 * @returns {ReducerResult}
 */
function finalizeFeedMutation(nextState, {
  now,
  rng,
  direction = 'next',
  forceReselect = false,
  eventsFor = ({ photoChanged }) => stateSyncEventsFor(photoChanged),
  effects = [],
  persist = false
}) {
  const finalized = recomputeAndEnsureActivePhoto(nextState, {
    now,
    rng,
    direction,
    forceReselect
  });

  return buildMutationResult(finalized.state, {
    events: typeof eventsFor === 'function'
      ? () => eventsFor(finalized)
      : eventsFor,
    effects,
    context: finalized,
    persist
  });
}

/**
 * Clone and apply before finalizing. A falsy apply result returns the original
 * state without reading/spreading finalization options or environment. On a
 * change, environment fields override options in the existing spread order.
 * Both paths use the shared result envelope, whose playback state retains
 * unvalidated active URLs on unchanged and finalized paths alike.
 * @param {DomainState} state
 * @param {FeedMutationOptions & {apply: (nextState: DomainState) => unknown}} options
 * @param {FeedMutationOptions} env
 * @returns {ReducerResult}
 */
function reduceFeedMutation(state, options, env) {
  return reduceClonedMutation(state, options.apply, (nextState) => (
    finalizeFeedMutation(nextState, {
      ...options,
      ...env
    })
  ));
}

/**
 * Describe a complete sync then photo hint for a truthy change, otherwise sync alone.
 * Each call owns a fresh outer array and event records; no effects are executed.
 * @param {unknown} photoChanged Truthiness, not boolean validation.
 * @returns {Event[]}
 */
function stateSyncEventsFor(photoChanged) {
  return photoChanged ? emitPhotoUpdate() : emitStateSync();
}

/**
 * @typedef {{[E in Extract<Effect, {payload: unknown}> as E['type']]: E['payload']}} RequiredEffectPayloads
 * @typedef {Exclude<Effect['type'], keyof RequiredEffectPayloads>} EmptyEffectType
 * @typedef {RequiredEffectPayloads & Record<EmptyEffectType, Record<string, never>>} EffectPayloads
 */

/**
 * @template {Effect['type']} K
 * @typedef {{[P in K]: {type: P, payload: EffectPayloads[P]}}[K]} BuiltEffect
 */

/**
 * Payload-bearing effects require a builder; only payload-free effects may use
 * the fresh empty-record default. The mapped union retains effect/payload
 * correlation even when a caller has a union of effect keys.
 * @template {Effect['type']} K
 * @template C
 * @typedef {{[P in K]: {effectType: P, buildPayload: (command: C) => EffectPayloads[P] | null | undefined | false | 0 | ''}}[K] | {effectType: K & EmptyEffectType, buildPayload?: undefined}} EffectReducerOptions
 */

/**
 * @template {Effect['type']} K
 * @template C
 * @overload
 * @param {EffectReducerOptions<K, C> & {result?: (state: DomainState, effects: BuiltEffect<NoInfer<K>>[]) => ReducerResult}} options
 * @returns {(state: DomainState, command: C) => ReducerResult}
 */
/**
 * @template {Effect['type']} K
 * @template C, R
 * @overload
 * @param {EffectReducerOptions<K, C> & {result: (state: DomainState, effects: BuiltEffect<NoInfer<K>>[]) => R}} options
 * @returns {(state: DomainState, command: C) => R | ReducerResult}
 */
/**
 * Partially apply an effect description, then build its payload from the original
 * command before invoking the result callback with the original state. Falsy
 * payloads skip that callback and return the unchanged envelope; custom results
 * pass through verbatim. Options are captured in named order, defaults apply
 * only to undefined, and accessor/callback/native failures propagate unchanged.
 *
 * These contracts describe safe callers, not validation of malformed runtime
 * data. The two default assertions bridge generic implementation limits: the
 * options union permits the empty payload only for payload-free effects, and
 * every keyed BuiltEffect is a canonical Effect. Neither assertion widens the
 * callable overloads or promises that a custom callback runs on the skip path.
 * @template {Effect['type']} K
 * @template C, R
 * @param {EffectReducerOptions<K, C> & {result?: (state: DomainState, effects: BuiltEffect<K>[]) => R | ReducerResult}} options
 * @returns {(state: DomainState, command: C) => R | ReducerResult}
 */
function buildEffectResultReducer({
  effectType,
  result = /** @type {(state: DomainState, effects: BuiltEffect<K>[]) => ReducerResult} */ (effectOnlyResult),
  buildPayload = () => /** @type {EffectPayloads[K]} */ ({})
}) {
  return (state, command) => {
    const payload = buildPayload(command);

    if (!payload) {
      return unchangedResult(state);
    }

    return result(state, [{
      type: effectType,
      payload
    }]);
  };
}

/**
 * Prepend a fresh persistence description to a copied outer array, retaining
 * original effect entries/order. Only undefined defaults; native iteration and
 * its failures are unguarded. This describes work without performing it.
 * @param {readonly Effect[]} [effects]
 * @returns {Effect[]}
 */
function withPersist(effects = []) {
  return [{ type: 'persist' }, ...effects];
}

/**
 * Append a fresh sync description after the original event entries. Copy only
 * the outer array; default only undefined and propagate native iterator failures.
 * @param {readonly Event[]} [events]
 * @returns {Event[]}
 */
function emitStateSync(events = []) {
  return [...events, { type: 'state-sync' }];
}

/**
 * Append a complete sync before the photo hint, retaining original entries
 * in order. Outer copying, undefined-only defaults and failures follow sync.
 * @param {readonly Event[]} [events]
 * @returns {Event[]}
 */
function emitPhotoUpdate(events = []) {
  return [...events, { type: 'state-sync' }, { type: 'photo-update' }];
}

/**
 * Replace only the feed in shallow state/library copies. Feed inputs and RNG
 * are forwarded verbatim; the selector owns defaults, shuffling and failures.
 * The local options assertion permits a nullable RNG without validating it.
 * @param {DomainState} state
 * @param {ReducerEnvironment['rng']} rng
 * @returns {Omit<DomainState, 'library'> & {library: Omit<DomainState['library'], 'photosList'> & {photosList: Photo[]}}}
 */
function recomputeFeed(state, rng) {
  return {
    ...state,
    library: {
      ...state.library,
      photosList: buildBalancedFeed(/** @type {import('./selectors').BalancedFeedOptions} */ ({
        selectedCategories: state.playback.selectedCategories,
        collections: state.library.collections,
        externalCollections: state.library.externalCollections,
        excludedKeywords: state.config.excludedKeywords,
        rng
      }))
    }
  };
}

/**
 * Rebuild before looking up the active photo; selection receives the rebuilt
 * state and the same execution inputs. Defaults apply only to undefined.
 * @param {DomainState} state
 * @param {ReducerEnvironment & {direction?: 'next' | 'prev', forceReselect?: unknown}} options
 * @returns {{state: DomainState, photoChanged: boolean}}
 */
function recomputeAndEnsureActivePhoto(state, {
  now,
  rng,
  direction = 'next',
  forceReselect = false
}) {
  return ensureActivePhoto(
    recomputeFeed(state, rng),
    { now, rng, direction, forceReselect }
  );
}

/**
 * Shallow-copy the state and playback even when the URL is unchanged. Falsy
 * URLs become null; truthy URLs retain their unvalidated value and identity.
 * Strict inequality controls seed increment; a falsy direction keeps the old one.
 * Accessors, native addition and their failures are not intercepted.
 * @param {DomainState} state
 * @param {FeedPhoto | null | undefined} photo
 * @param {'next' | 'prev' | null | undefined} direction
 * @returns {{state: DomainState, changed: boolean}}
 */
function updateActivePhotoUrl(state, photo, direction) {
  const nextActivePhotoUrl = photo?.url || null;
  const changed = state.playback.activePhotoUrl !== nextActivePhotoUrl;

  return {
    state: {
      ...state,
      playback: {
        ...state.playback,
        activePhotoUrl: nextActivePhotoUrl,
        splitSeed: changed ? state.playback.splitSeed + 1 : state.playback.splitSeed,
        lastDirection: direction || state.playback.lastDirection
      }
    },
    changed
  };
}

function advancePoolSequenceCursor(state, selectedPhoto, direction) {
  const category = selectedPhoto.category ?? '';
  const visiblePhotos = filterVisiblePhotos(state.library.photosList, state.config.excludedKeywords);
  const pools = new Set(visiblePhotos.map((photo) => photo.category ?? ''));
  if (pools.size < 2) {
    return state;
  }

  const poolPhotos = visiblePhotos.filter((photo) => (photo.category ?? '') === category);
  const selectedIndex = poolPhotos.findIndex((photo) => photo.url === selectedPhoto.url);

  if (selectedIndex === -1 || poolPhotos.length === 0) {
    return state;
  }

  const cursors = { ...(state.playback.poolSequenceCursors || {}) };
  const currentPhoto = visiblePhotos.find((photo) => photo.url === state.playback.activePhotoUrl);
  if (currentPhoto && (currentPhoto.category ?? '') !== category) {
    const currentCategory = currentPhoto.category ?? '';
    const currentPoolPhotos = visiblePhotos.filter((photo) => (photo.category ?? '') === currentCategory);
    const currentIndex = currentPoolPhotos.findIndex((photo) => photo.url === currentPhoto.url);
    if (currentIndex !== -1) {
      cursors[currentCategory] = direction === 'prev'
        ? currentIndex
        : (currentIndex + 1) % currentPoolPhotos.length;
    }
  }

  const nextCursor = direction === 'prev'
    ? selectedIndex
    : (selectedIndex + 1) % poolPhotos.length;

  cursors[category] = nextCursor;
  state.playback.poolSequenceCursors = cursors;
  return state;
}

/**
 * Retain the original state when the active lookup is still in the feed unless
 * forced; lookup still occurs before the force check. Otherwise select and
 * project a new playback state, preserving the selected row's raw URL.
 * Defaults apply only to undefined; selector and accessor failures propagate.
 * @param {DomainState} state
 * @param {ReducerEnvironment & {direction?: 'next' | 'prev', forceReselect?: unknown}} options
 * @returns {{state: DomainState, photoChanged: boolean}}
 */
function ensureActivePhoto(state, { now, rng, direction = 'next', forceReselect = false }) {
  const currentPhoto = getActivePhoto(state);
  const visibleCurrentPhoto = currentPhoto && findPhotoInFeed(state.library.photosList, currentPhoto.url);

  if (!forceReselect && visibleCurrentPhoto) {
    return { state, photoChanged: false };
  }

  const nextPhoto = selectSmartPhoto({ state, direction, now, rng });
  const nextState = updateActivePhotoUrl(state, nextPhoto, direction);
  return {
    state: nextState.state,
    photoChanged: nextState.changed
  };
}

/**
 * Curated then external update; only a library change enables feed callbacks.
 * Miss/no-op retains the original state and false flags, discarding library copies.
 * Changed paths copy every feed row, updating exact matches without category fill;
 * nested/extra metadata stays aliased. Native callback/read/filter failures escape.
 * The updater must handle normalized library rows and unvalidated feed rows.
 * @param {DomainState} state
 * @param {string} url
 * @param {LibraryFeedUpdater} updater
 * @returns {{state: DomainState, changed: boolean, changedInCollections: boolean, changedInExternalCollections: boolean}}
 */
function withUpdatedPhoto(state, url, updater) {
  const {
    collections,
    externalCollections,
    changed,
    changedInCollections,
    changedInExternalCollections
  } = updatePhotoInLibraries(state.library.collections, state.library.externalCollections, url, updater);

  if (!changed) {
    return {
      state,
      changed: false,
      changedInCollections: false,
      changedInExternalCollections: false
    };
  }

  return {
    state: {
      ...state,
      library: {
        collections,
        externalCollections,
        photosList: state.library.photosList
          .map((photo) => (photo.url === url ? updater({ ...photo }) : { ...photo }))
          .filter(Boolean)
      }
    },
    changed: true,
    changedInCollections,
    changedInExternalCollections
  };
}

/**
 * Fresh raw own-string record; omit only undefined values. Entries/getters are
 * read before filtering, symbols/inherited fields are omitted, aliases retained.
 * No normalization or validation of compatibility metadata; native failures escape.
 * @param {object} entries
 * @returns {Record<string, unknown>}
 */
function buildDefinedMetadataPatch(entries) {
  return Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined)
  );
}

/**
 * @overload
 * @param {{url: string, metadata: PhotoMetadataPatch, updateResult: Pick<ReturnType<typeof withUpdatedPhoto>, 'changedInCollections' | 'changedInExternalCollections'>}} options
 * @returns {Array<{type: 'persist'} | Extract<Effect, {type: 'persist-external-photo-metadata'}>>}
 */
/**
 * Filter metadata before checking flags; curated persist precedes nonempty
 * external metadata persistence. These canonical inputs describe intended
 * producers, not runtime validation or an atomic write. Original values stay aliased.
 * @param {{url: string, metadata: PhotoMetadataPatch, updateResult: Pick<ReturnType<typeof withUpdatedPhoto>, 'changedInCollections' | 'changedInExternalCollections'>}} options
 */
function buildPhotoPersistenceEffects({ url, metadata, updateResult }) {
  const metadataPatch = buildDefinedMetadataPatch(metadata);

  return [
    ...(updateResult.changedInCollections ? [{ type: 'persist' }] : []),
    ...(updateResult.changedInExternalCollections && Object.keys(metadataPatch).length > 0
      ? [{ type: 'persist-external-photo-metadata', payload: { url, metadata: metadataPatch } }]
      : [])
  ];
}

/** @param {DomainState} state @returns {{state: DomainState, photoChanged: boolean}} */
function keepUpdatedPhotoState(state) {
  return { state, photoChanged: false };
}

/**
 * Feed-first then library lookup; miss retains state. A found raw URL is projected
 * with lastDirection, without visibility filtering or metadata normalization.
 * @param {DomainState} state
 * @param {{url: string}} options
 * @returns {ReturnType<typeof keepUpdatedPhotoState>}
 */
function preserveUpdatedPhotoState(state, { url }) {
  const focusedPhoto = findPhotoInFeed(state.library.photosList, url)
    || getPhotoByUrl(state.library.collections, url, state.library.externalCollections);

  if (!focusedPhoto) {
    return keepUpdatedPhotoState(state);
  }

  const preserved = updateActivePhotoUrl(state, focusedPhoto, state.playback.lastDirection);
  return {
    state: preserved.state,
    photoChanged: preserved.changed
  };
}

/**
 * Clone before all updates; no-op returns the original state without finalization
 * or metadata/event reads. Changed paths finalize, build persistence descriptions,
 * then resolve events, preserving callback/state/metadata aliases and native failures.
 * @param {DomainState} state
 * @param {{url: string, updater: LibraryFeedUpdater, metadata: PhotoMetadataPatch,
 *   afterUpdate?: (state: DomainState, context: ReducerEnvironment & {url: string, updateResult: ReturnType<typeof withUpdatedPhoto>}) => ReturnType<typeof keepUpdatedPhotoState>,
 *   eventsFor?: (finalized: ReturnType<typeof keepUpdatedPhotoState>) => Event[], env?: ReducerEnvironment}} options
 * @returns {ReducerResult}
 */
function reducePhotoLibraryCommand(state, {
  url,
  updater,
  metadata,
  afterUpdate = keepUpdatedPhotoState,
  eventsFor = ({ photoChanged }) => stateSyncEventsFor(photoChanged),
  env = {}
}) {
  const updated = withUpdatedPhoto(cloneState(state), url, updater);

  if (!updated.changed) {
    return unchangedResult(state);
  }

  const finalized = afterUpdate(updated.state, {
    ...env,
    url,
    updateResult: updated
  });

  return buildMutationResult(finalized.state, {
    events: () => eventsFor(finalized),
    effects: buildPhotoPersistenceEffects({
      url,
      metadata,
      updateResult: updated
    }),
    context: finalized
  });
}

/** Native truthy URL String coercion; missing/falsy URL becomes ''.
 * @param {{payload?: {url?: unknown} | null}} command
 * @returns {string}
 */
const readPhotoCommandUrl = (command) => String(command.payload?.url || '');

/**
 * Patch, URL coercion, finalizer resolution, then clone/update/finalize. Falsy
 * payloads use {}; defaults apply only to undefined callbacks. Patch objects are
 * shared with persistence and shallow-spread into each row; failures propagate.
 * @param {{buildPatch?: (payload: Partial<Photo> & {preserveActive?: boolean, patch?: import('./photoCuration.js').CurationPatch}) => PhotoMetadataPatch & Partial<Photo>,
 *   resolveAfterUpdate?: (payload: Partial<Photo> & {preserveActive?: boolean, patch?: import('./photoCuration.js').CurationPatch}) => NonNullable<Parameters<typeof reducePhotoLibraryCommand>[1]['afterUpdate']>,
 *   eventsFor?: NonNullable<Parameters<typeof reducePhotoLibraryCommand>[1]['eventsFor']>}} spec
 * @returns {(state: DomainState, command: {payload?: Partial<Photo> & {preserveActive?: boolean, patch?: import('./photoCuration.js').CurationPatch} | null}, env?: ReducerEnvironment) => ReducerResult}
 */
function buildPhotoCommandReducer({
  buildPatch = () => ({}),
  resolveAfterUpdate = () => keepUpdatedPhotoState,
  eventsFor
}) {
  return (state, command, env = {}) => {
    const payload = command.payload || {};
    const patch = buildPatch(payload);

    return reducePhotoLibraryCommand(state, {
      url: readPhotoCommandUrl(command),
      updater: /** @overload @param {Photo} photo @returns {Photo} */
        /** @overload @param {FeedPhoto} photo @returns {FeedPhoto} */
        /** @param {FeedPhoto} photo @returns {FeedPhoto} */
        (photo) => ({ ...photo, ...patch }),
      metadata: patch,
      afterUpdate: resolveAfterUpdate(payload),
      ...(eventsFor ? { eventsFor } : {}),
      env
    });
  };
}

/**
 * Resolve function-valued options with the supplied arguments, passing other
 * values through unchanged. Callable values are always invoked, not validated.
 * @template V
 * @param {V} value
 * @param {...unknown} args
 * @returns {ResolvedReducerOption<V>}
 */
function resolveReducerValue(value, ...args) {
  return /** @type {any} */ (typeof value === 'function' ? value(...args) : value);
}

/**
 * @template V
 * @typedef {V extends (...args: any[]) => infer R ? R : V} ResolvedReducerOption
 */

/**
 * Resolve own enumerable string-keyed options in entry order. All entries
 * are read before any callback runs; symbols and inherited keys are omitted.
 * @template {Record<string, unknown>} O
 * @param {O} options
 * @param {unknown} payload
 * @param {unknown} command
 * @param {DomainState} state
 * @returns {Partial<{[K in keyof O as K extends string | number ? `${K}` : never]: ResolvedReducerOption<O[K]>}>}
 */
const resolveReducerOptions = (options, payload, command, state) => /** @type {any} */ (Object.fromEntries(
  Object.entries(options).map(([key, value]) => [
    key,
    resolveReducerValue(value, payload, command, state)
  ])
));

/**
 * Partially apply a command payload reader and continuation. Only null skips
 * the continuation; undefined and all other values are passed through. The
 * original command and state are shared, and failures propagate unchanged.
 * @template C, P, R
 * @param {(command: C, state: DomainState) => P | null} readPayload
 * @param {(state: DomainState, command: C, payload: P, env: ReducerEnvironment) => R} reduce
 * @returns {(state: DomainState, command: C, env?: ReducerEnvironment) => R | ReducerResult}
 */
const withCommandPayload = (readPayload, reduce) => (state, command, env = {}) => {
  const payload = readPayload(command, state);

  return payload === null
    ? unchangedResult(state)
    : reduce(state, command, payload, env);
};

/**
 * @template P, C, V
 * @typedef {V | ((payload: P, command: C, state: DomainState) => V)} ReducerOption
 */

/**
 * Build a feed reducer from a payload reader, mutation and resolved options.
 * Option functions run in declaration order before cloning, even for a later
 * no-op. A function-valued eventsFor is a resolver, not the finalizer itself;
 * it may return a finalizer. Environment options override resolved values only
 * after an actual mutation. Callback aliases and native failures are retained.
 * Null-payload and apply-no-op paths retain the original state; changed paths
 * expose the same raw active URL as finalization, without normalization.
 * @template C, P
 * @param {{readPayload: (command: C, state: DomainState) => P | null, apply: (nextState: DomainState, payload: P, command: C, state: DomainState) => unknown, direction?: ReducerOption<P, C, 'next' | 'prev'>, forceReselect?: ReducerOption<P, C, boolean>, eventsFor?: Event[] | null | false | 0 | '' | ((payload: P, command: C, state: DomainState) => FeedMutationOptions['eventsFor']), persist?: ReducerOption<P, C, boolean>}} spec
 * @returns {(state: DomainState, command: C, env?: FeedMutationOptions) => ReducerResult}
 */
function buildFeedCommandReducer({
  readPayload,
  apply,
  direction = 'next',
  forceReselect = false,
  eventsFor,
  persist = false
}) {
  return withCommandPayload(readPayload, (state, command, payload, env) => (
    reduceFeedMutation(state, {
      ...resolveReducerOptions(
        { direction, forceReselect, eventsFor, persist },
        payload,
        command,
        state
      ),
      apply: (nextState) => apply(nextState, payload, command, state)
    }, env)
  ));
}

/**
 * Build a pool reducer from a payload reader and mutation. Option resolvers run
 * before the existence guard, including for missing pools. The guarded path
 * passes apply a shallow own-enumerable copy with the guarded name overwritten;
 * the unguarded path passes the original payload. Native reads and failures,
 * callback aliases and no-op identity are retained without validation.
 * @template C
 * @template {{name: string}} P
 * @param {{readPayload: (command: C, state: DomainState) => P | null, apply: (nextState: DomainState, payload: Partial<P> & Pick<P, 'name'>, command: C, state: DomainState) => unknown, effects?: Effect[] | null | false | 0 | '' | ((payload: P, command: C, state: DomainState) => MutationResultOptions<DomainState>['effects']), persist?: ReducerOption<P, C, boolean>, requireExistingPool?: boolean, poolExists?: (state: DomainState, name: P['name']) => unknown}} spec
 * @returns {(state: DomainState, command: C, env?: ReducerEnvironment) => ReducerResult}
 */
function buildPoolCommandReducer({
  readPayload,
  apply,
  effects,
  persist = false,
  requireExistingPool = true,
  poolExists = hasPool
}) {
  return withCommandPayload(readPayload, (state, command, payload) => {
    const options = {
      ...resolveReducerOptions({ effects, persist }, payload, command, state),
      apply: requireExistingPool
        ? (nextState, poolName) => apply(nextState, { ...payload, name: poolName }, command, state)
        : (nextState) => apply(nextState, payload, command, state)
    };

    return requireExistingPool
      ? reducePoolMutation(state, payload.name, { ...options, poolExists })
      : reduceStateMutation(state, options);
  });
}

/**
 * Keep the original list when the photo has no truthy URL. Otherwise prepend a
 * shallow own-enumerable copy and retain nonmatching row aliases in order.
 * URL reads are repeated during filtering; no values are normalized, and native
 * getter/filter failures propagate. Nested values remain shared.
 * @template {{url?: unknown}} T
 * @template {{url?: unknown}} P
 * @param {T[]} photosList
 * @param {P | null | undefined} photo
 * @returns {Array<T | Partial<P>>}
 */
function prependVisiblePhoto(photosList, photo) {
  if (!photo?.url) {
    return photosList;
  }

  return [
    /** @type {Partial<P>} */ ({ ...photo }),
    ...photosList.filter((currentPhoto) => currentPhoto.url !== photo.url)
  ];
}

/**
 * Resolve the first truthy result from the feed, curated then external pools,
 * and finally the fallback; return the original row/fallback alias or null.
 * URL matching is strict and does not validate metadata or visibility. Pool
 * lookup eagerly reads both collection maps; native errors are not caught.
 * @template T
 * @param {DomainState} state
 * @param {unknown} url
 * @param {T | null} [fallbackPhoto=null]
 * @returns {FeedPhoto | Exclude<T, null | undefined | false | 0 | ''> | null}
 */
function findSelectablePhoto(state, url, fallbackPhoto = null) {
  return findPhotoInFeed(state.library.photosList, url)
    || getPhotoByUrl(state.library.collections, url, state.library.externalCollections)
    || fallbackPhoto
    || null;
}

/**
 * Clone before preparation, passing the original selected row to the callback.
 * Use its returned state for the photo update even when the URL is unchanged;
 * neither callback output nor row fields are validated, and failures propagate.
 * @template {FeedPhoto} T
 * @param {DomainState} state
 * @param {T} selectedPhoto
 * @param {{direction?: 'next' | 'prev', prepareState?: (nextState: DomainState, photo: T) => DomainState}} options
 * @returns {ReducerResult}
 */
function applyPlaybackSelection(state, selectedPhoto, {
  direction,
  prepareState = (nextState) => nextState
}) {
  const nextState = prepareState(cloneState(state), selectedPhoto);
  const updatedState = updateActivePhotoUrl(nextState, selectedPhoto, direction);
  return photoUpdateResult(updatedState.state);
}

/**
 * Compose decoding, selection and preparation. Only a null payload skips
 * selection; any falsy selection returns the original state. Direction resolves
 * before cloning; preparation receives the clone and original callback aliases.
 * The environment defaults only when undefined and is forwarded unchanged.
 * @template C, P
 * @template {FeedPhoto} T
 * @param {{readPayload: (command: C, state: DomainState) => P | null, selectPhoto: (state: DomainState, payload: P, env: ReducerEnvironment) => T | null | undefined | false | 0 | '', resolveDirection: (payload: P, command: C, state: DomainState, env: ReducerEnvironment) => 'next' | 'prev' | undefined, prepareState?: (nextState: DomainState, payload: P, photo: T, command: C, state: DomainState, env: ReducerEnvironment) => DomainState}} spec
 * @returns {(state: DomainState, command: C, env?: ReducerEnvironment) => ReducerResult}
 */
function buildPlaybackCommandReducer({
  readPayload,
  selectPhoto,
  resolveDirection,
  prepareState
}) {
  return withCommandPayload(readPayload, (state, command, payload, env) => {
    const selectedPhoto = selectPhoto(state, payload, env);
    if (!selectedPhoto) {
      return unchangedResult(state);
    }

    return applyPlaybackSelection(state, selectedPhoto, {
      direction: resolveDirection(payload, command, state, env),
      prepareState: (nextState) => (
        prepareState
          ? prepareState(nextState, payload, selectedPhoto, command, state, env)
          : nextState
      )
    });
  });
}

const reducePhotoCommand = {
  'set-photo-curation': buildPhotoCommandReducer({
    buildPatch: ({patch}) => ({...patch}),
    resolveAfterUpdate: ({patch}) => patch?.rating === 1 || patch?.isBroken === false ? recomputeAndEnsureActivePhoto : keepUpdatedPhotoState
  }),
  'rate-photo': buildPhotoCommandReducer({
    buildPatch: ({ rating }) => ({
      rating: rating === null ? null : Number(rating)
    }),
    resolveAfterUpdate: ({ rating }) => (
      Number(rating) === 1
        ? recomputeAndEnsureActivePhoto
        : keepUpdatedPhotoState
    )
  }),
  'mark-photo-broken': buildPhotoCommandReducer({
    buildPatch: () => ({ isBroken: true }),
    resolveAfterUpdate: () => recomputeAndEnsureActivePhoto
  }),
  'set-photo-crop': buildPhotoCommandReducer({
    buildPatch: ({ cropPercent, cropPositionY }) => ({
      ...(cropPercent !== undefined ? { cropPercent: Number(cropPercent) } : {}),
      ...(cropPositionY !== undefined ? { cropPositionY: Number(cropPositionY) } : {})
    }),
  }),
  'set-photo-prevent-pairing': buildPhotoCommandReducer({
    buildPatch: ({ preventPairing }) => ({
      preventPairing: Boolean(preventPairing)
    }),
    resolveAfterUpdate: ({ preventPairing, preserveActive }) => (
      Boolean(preventPairing) && Boolean(preserveActive)
        ? preserveUpdatedPhotoState
        : keepUpdatedPhotoState
    )
  }),
  'set-photo-loved': buildPhotoCommandReducer({
    buildPatch: ({ loved }) => ({
      loved: Boolean(loved)
    }),
  }),
  'report-photo-metadata': buildPhotoCommandReducer({
    buildPatch: ({ orientation, width, height }) => ({
      orientation,
      ...(width !== undefined ? { width: Number(width) } : {}),
      ...(height !== undefined ? { height: Number(height) } : {})
    }),
  })
};

/**
 * Four independently spread keyword lists in source order; entries stay aliased.
 * No normalization. Each spread calls the iterable anew; native failures propagate.
 * @template T
 * @param {Iterable<T>} keywords
 * @returns {Record<'unsplash' | 'wallhaven' | 'metmuseum' | 'artic', {enabled: boolean, keywords: T[]}>}
 */
function normalizeFeedConfigKeywords(keywords) {
  return {
    unsplash: { enabled: true, keywords: [...keywords] },
    wallhaven: { enabled: true, keywords: [...keywords] },
    metmuseum: { enabled: true, keywords: [...keywords] },
    artic: { enabled: false, keywords: [...keywords] }
  };
}

/**
 * Truthy name and truthy curated lookup, not own-key membership; external pools
 * are ignored. The string-index assertion permits native keys (including symbols), not
 * normalization; native ToPropertyKey/getter failures propagate.
 * @param {DomainState} state
 * @param {unknown} name
 * @returns {boolean}
 */
function hasPool(state, name) {
  return Boolean(name && state.library.collections[/** @type {string} */ (name)]);
}

/** Falsy values become ''; otherwise native String/trim coercion may throw.
 * @param {unknown} value
 * @returns {string}
 */
function normalizePoolName(value) {
  return String(value || '').trim();
}

/**
 * Recognize truthy non-array objects, including those with custom prototypes.
 * Properties remain unvalidated; native Array.isArray failures propagate.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Shallow own-enumerable copies; patch wins within only the selected source.
 * Other fields/nested metadata stay aliased. Existing compatibility values are
 * not validated: local assertions express native boxing/spread/property reads,
 * including their repeated reads, coercion and failure order.
 * @param {unknown} existingConfig
 * @param {unknown} source Native ToPropertyKey, including undefined/symbols.
 * @param {CommandPayloads['merge-pool-feed-config']['config'] | undefined} patch Undefined contributes no spread fields.
 * @returns {Record<string, unknown>}
 */
function mergePoolFeedConfig(existingConfig, source, patch) {
  return {
    .../** @type {object} */ (existingConfig),
    [/** @type {PropertyKey} */ (source)]: {
      ...(/** @type {Record<string, unknown>} */ (existingConfig)[/** @type {string} */ (source)] || {}),
      ...patch
    }
  };
}

/**
 * A keyed entry keeps each string/number/symbol key paired with its value type.
 * Undefined is always accepted as a skip, including for required fields.
 * @template {object} T
 * @typedef {{[K in keyof T]-?: readonly [K, T[K] | undefined]}[keyof T]} FieldEntry
 */

/**
 * @template {object} T
 * @overload
 * @param {T} target
 * @param {...FieldEntry<NoInfer<T>>} entry Correlated key/value arguments.
 * @returns {boolean}
 */
/**
 * Skip undefined before reading the target; otherwise use strict equality and
 * write the original value only on change. NaN changes; signed zeros do not.
 * No cloning or validation occurs; native reads/writes and failures propagate.
 * The keyed overload preserves union correlations; this implementation's
 * generic indexed access is the same write for each member of that union.
 * @template {object} Target
 * @template {keyof Target} Key
 * @param {Target} target
 * @param {Key} key
 * @param {Target[Key] | undefined} value
 * @returns {boolean}
 */
function assignIfChanged(target, key, value) {
  if (value === undefined || target[key] === value) {
    return false;
  }

  target[key] = value;
  return true;
}

/**
 * Reduce present entries in native array order, calling assignment for every
 * visited entry even after a change. Holes are skipped; duplicate keys observe
 * earlier writes. Undefined skips and native callback/iterator failures remain
 * those of reduce, tuple destructuring and assignIfChanged, without rollback.
 * @template {object} T
 * @param {T} target
 * @param {ReadonlyArray<FieldEntry<NoInfer<T>>>} entries
 * @returns {boolean}
 */
function assignFields(target, entries) {
  return entries.reduce((changed, [key, value]) => (
    assignIfChanged(target, key, value) || changed
  ), false);
}

/**
 * Only a truthy curated lookup blocks creation. Write collection, raw keyword
 * copy, then feed defaults; iterator failures can leave earlier writes in place.
 * Undefined keywords fail at the first spread unless the existing-pool guard
 * returns early. Assertions model these native iterations, not defaults.
 * @param {DomainState} nextState
 * @param {string} name
 * @param {Readonly<CommandPayloads['add-pool']['keywords']> | undefined} keywords
 * @returns {boolean}
 */
function addPoolState(nextState, name, keywords) {
  if (hasPool(nextState, name)) {
    return false;
  }

  nextState.library.collections[name] = [];
  nextState.config.searchKeywords[name] = [.../** @type {Readonly<CommandPayloads['add-pool']['keywords']>} */ (keywords)];
  nextState.config.feedConfigs[name] = normalizeFeedConfigKeywords(/** @type {Readonly<CommandPayloads['add-pool']['keywords']>} */ (keywords));
  return true;
}

/**
 * Compare normalized keywords first; an equal input retains the original raw
 * value. Otherwise normalize again and assign. No pool membership guard here.
 * @param {DomainState} nextState
 * @param {string} name
 * @param {unknown} keywords Same unvalidated input accepted by the normalizer.
 * @returns {boolean}
 */
function assignPoolKeywords(nextState, name, keywords) {
  if (keywordEntriesEqual(nextState.config.searchKeywords[name] || [], keywords)) {
    return false;
  }

  nextState.config.searchKeywords[name] = normalizeKeywordEntries(keywords);
  return true;
}

function assignExcludedKeywords(nextState, keywords) {
  if (arraysEqual(nextState.config.excludedKeywords, keywords)) {
    return false;
  }

  nextState.config.excludedKeywords = [...keywords];
  return true;
}

/**
 * Merge without a membership guard; shallow equality decides whether to assign.
 * Falsy stored values default to {}; truthy compatibility values remain raw.
 * @param {DomainState} nextState
 * @param {string} name
 * @param {unknown} source Native key coercion, not a validated source name.
 * @param {CommandPayloads['merge-pool-feed-config']['config'] | undefined} configPatch
 * @returns {boolean}
 */
function mergePoolSourceConfig(nextState, name, source, configPatch) {
  const existingPoolConfig = nextState.config.feedConfigs[name] || {};
  const existingSourceConfig = /** @type {Record<string, unknown>} */ (existingPoolConfig)[/** @type {string} */ (source)] || {};
  const mergedPoolConfig = mergePoolFeedConfig(existingPoolConfig, source, configPatch);
  const mergedSourceConfig = mergedPoolConfig[/** @type {string} */ (source)] || {};

  if (shallowEqualObjects(mergedSourceConfig, existingSourceConfig)) {
    return false;
  }

  nextState.config.feedConfigs[name] = mergedPoolConfig;
  return true;
}

/**
 * Initialize only a nullish map, normalize, then shallow-compare/assign. Fresh
 * schedule objects affect equality. This stores prospective settings only: no
 * pruning/capping, membership check or data migration. Native failures propagate.
 * @param {DomainState} nextState
 * @param {string} name
 * @param {CommandPayloads['set-pool-policy']['policy']} [policy]
 * @returns {boolean}
 */
function assignPoolPolicy(nextState, name, policy) {
  nextState.config.poolPolicies ??= {};
  const normalizedPolicy = normalizePoolPolicy(policy);
  const current = nextState.config.poolPolicies[name] || {};
  if (shallowEqualObjects(current, normalizedPolicy)) return false;
  nextState.config.poolPolicies[name] = normalizedPolicy;
  return true;
}

/**
 * Guard using curated truthiness, then delete curated/config/policy/cursor keys
 * in order and normalize selection from remaining own keys. External libraries,
 * feed rows and other metadata remain untouched; native failures do not roll back.
 * @param {DomainState} nextState
 * @param {string} name
 * @returns {boolean}
 */
function removePoolState(nextState, name) {
  if (!hasPool(nextState, name)) {
    return false;
  }

  delete nextState.library.collections[name];
  delete nextState.config.searchKeywords[name];
  delete nextState.config.feedConfigs[name];
  if (nextState.config.poolPolicies) {
    delete nextState.config.poolPolicies[name];
  }
  if (nextState.playback.poolSequenceCursors) {
    delete nextState.playback.poolSequenceCursors[name];
  }
  nextState.playback.selectedCategories = normalizeCategorySelection(
    nextState.playback.selectedCategories.filter((category) => category !== name),
    Object.keys(nextState.library.collections),
    Object.keys(nextState.library.collections)[0] || 'Scenic Nature'
  );
  return true;
}

/**
 * Guard a pool mutation before copying options or cloning state. A falsy
 * poolExists option selects the default guard; a falsy guard result returns the
 * original state. For existing pools the apply property is read again when the
 * clone is mutated. Missing/non-callable callbacks and thrown failures retain
 * their native behavior rather than being validated here.
 * @template N
 * @param {DomainState} state
 * @param {N} name
 * @param {Omit<MutationResultOptions<DomainState>, 'context'> & {apply?: (nextState: DomainState, name: N) => unknown, poolExists?: ((state: DomainState, name: N) => unknown) | null | false | 0 | ''}} [options]
 * @returns {ReducerResult}
 */
function reducePoolMutation(state, name, options = {}) {
  if (!(options.poolExists || hasPool)(state, name)) {
    return unchangedResult(state);
  }

  return reduceStateMutation(state, {
    ...options,
    apply: (nextState) => (/** @type {any} */ (options).apply)(nextState, name)
  });
}

/**
 * Compare length then present left entries with strict equality. Native every
 * skips left holes (asymmetrically); nested arrays/objects compare by identity,
 * NaN differs and signed zeros match. Only undefined defaults to an empty array;
 * reads/callbacks and their failures retain native order, without validation.
 * @param {readonly unknown[]} [left]
 * @param {readonly unknown[]} [right]
 * @returns {boolean}
 */
function arraysEqual(left = [], right = []) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Compare two arrays via arraysEqual, reject an array/non-array pair, otherwise
 * use strict equality. This is shallow comparison, not structural validation;
 * native array checks, callbacks and failures are not intercepted.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function valuesEqual(left, right) {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && arraysEqual(left, right);
  }

  return left === right;
}

/**
 * Enumerate own string keys on both sides, compare counts, then compare values
 * at left keys only. Symbols/non-enumerables are ignored; right values may be
 * inherited or absent, so equal counts do not imply equal key sets. Only
 * undefined defaults. Getters, key enumeration and comparison failures propagate.
 * Indexed assertions expose native property reads, not validated own-key maps.
 * @param {object} [left]
 * @param {object} [right]
 * @returns {boolean}
 */
function shallowEqualObjects(left = {}, right = {}) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);

  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => valuesEqual(/** @type {Record<string, unknown>} */ (left)[key], /** @type {Record<string, unknown>} */ (right)[key]));
}

const PATCH_SKIP = Symbol('patch-skip');

/**
 * @param {PatchContext} context
 * @param {unknown} [flags]
 * @returns {PatchContext}
 */
const markPatchChange = (context, flags = {}) => ({
  ...context,
  changed: true,
  recomputePhotos: context.recomputePhotos || Boolean(/** @type {any} */ (flags).recomputePhotos),
  refreshWeather: context.refreshWeather || Boolean(/** @type {any} */ (flags).refreshWeather)
});

/**
 * Native optional lookup, including ToPropertyKey and its possible failures.
 * @param {unknown} patch
 * @param {unknown} field
 * @returns {boolean}
 */
const hasPatchField = (patch, field) => /** @type {any} */ (patch)?.[/** @type {any} */ (field)] !== undefined;

/**
 * Partially apply a field and optional normalizer to a patch reader. A present
 * field is read a second time and passed with the original state and patch;
 * missing fields yield PATCH_SKIP. Native lookups and callback failures escape.
 * Omitted normalizers preserve the raw second-read value, including undefined.
 */
/** @overload
 * @param {unknown} field
 * @param {undefined} [normalize]
 * @returns {(patch: unknown, nextState: DomainState) => unknown}
 */
/** @template T
 * @overload
 * @param {unknown} field
 * @param {(value: unknown, nextState: DomainState, patch: unknown) => T} normalize
 * @returns {(patch: unknown, nextState: DomainState) => T | typeof PATCH_SKIP}
 */
/**
 * @param {unknown} field
 * @param {(value: unknown, nextState: DomainState, patch: unknown) => unknown} [normalize]
 * @returns {(patch: unknown, nextState: DomainState) => unknown}
 */
const readPatchField = (field, normalize = (value) => value) => (patch, nextState) => (
  hasPatchField(patch, field)
    ? normalize(/** @type {any} */ (patch)[/** @type {any} */ (field)], nextState, patch)
    : PATCH_SKIP
);

// Patch writers stay pure: each spec returns the next state and leaves the
// context reducer responsible for accumulating change flags.
/**
 * Assemble a fresh specification, preserving callback and supplied flag aliases.
 * Only undefined flags produce a fresh empty default; no validation is performed.
 * @template T
 * @param {Omit<ConfigPatchSpec<T>, 'flags'> & {flags?: unknown}} options
 * @returns {ConfigPatchSpec<T>}
 */
const createPatchSpec = ({
  readValue,
  hasChanged,
  applyValue,
  flags = {}
}) => ({
  readValue,
  hasChanged,
  applyValue,
  flags
});

/**
 * Interpret one specification, reading once and returning the original context
 * on skip or a falsy comparison. Otherwise write before accumulating flags.
 * Native property access and callback failures propagate without rollback.
 * @typedef {{patch: unknown, nextState: DomainState, changed: boolean,
 *   recomputePhotos: boolean, refreshWeather: boolean}} PatchContext
 */
/**
 * @template T
 * @param {PatchContext} context
 * @param {ConfigPatchSpec<T>} spec
 * @returns {PatchContext}
 */
function applyPatchSpec(context, spec) {
  const value = spec.readValue(context.patch, context.nextState);

  if (value === PATCH_SKIP || !spec.hasChanged(context.nextState, value)) {
    return context;
  }

  return markPatchChange({
    ...context,
    nextState: spec.applyValue(context.nextState, value)
  }, spec.flags);
}

/**
 * A config spec reads a patch, compares with the current state, and produces
 * a new state. Undefined options and option fields select defaults; undefined
 * flags become a fresh empty object. Other flags pass through without validation.
 * Native key coercion and callback failures remain observable.
 * @template T
 * @typedef {{readValue: (patch: unknown, state: DomainState) => T | typeof PATCH_SKIP,
 *   hasChanged: (state: DomainState, value: T) => boolean,
 *   applyValue: (state: DomainState, value: T) => DomainState,
 *   flags: unknown}} ConfigPatchSpec
 */
/** @template T
 * @overload
 * @param {unknown} field
 * @param {{readValue: (patch: unknown, state: DomainState) => T | typeof PATCH_SKIP,
 *   hasChanged?: (state: DomainState, value: T) => boolean,
 *   applyValue?: (state: DomainState, value: T) => DomainState, flags?: unknown}} options
 * @returns {ConfigPatchSpec<T>}
 */
/** @overload
 * @param {unknown} field
 * @param {{readValue?: undefined, hasChanged?: (state: DomainState, value: unknown) => boolean,
 *   applyValue?: (state: DomainState, value: unknown) => DomainState, flags?: unknown}} [options]
 * @returns {ConfigPatchSpec<unknown>}
 */
/**
 * @param {any} field Native property-key coercion is intentional.
 * @param {any} [options] Overloads describe the correlated callbacks.
 * @returns {ConfigPatchSpec<any>}
 */
const createConfigPatchSpec = (field, {
  readValue = readPatchField(field),
  hasChanged = (/** @type {DomainState} */ nextState, /** @type {unknown} */ value) => nextState.config[field] !== value,
  applyValue = (/** @type {DomainState} */ nextState, /** @type {unknown} */ value) => ({
    ...nextState,
    config: {
      ...nextState.config,
      [field]: value
    }
  }),
  flags
} = {}) => createPatchSpec({
  readValue,
  hasChanged,
  applyValue,
  flags
});

const readExcludedKeywordsPatch = readPatchField('excludedKeywords', (keywords) => (
  Array.isArray(keywords)
    ? normalizeKeywordEntries(keywords).filter((keyword) => typeof keyword === 'string')
    : PATCH_SKIP
));

/**
 * Read the widgets field twice when present, then normalize only enumerable own
 * string keys already owned by the current widget configuration. Values use
 * native truthiness; symbols, unknown keys, and invalid widget objects are
 * skipped. Lookup, enumeration and accessor failures propagate unchanged.
 * A successful record is fresh and arbitrary keys may be absent.
 * @typedef {(widgets: unknown, nextState: DomainState) => Partial<Record<string, boolean>> | typeof PATCH_SKIP} WidgetPatchNormalizer
 * @type {(patch: unknown, nextState: DomainState) => Partial<Record<string, boolean>> | typeof PATCH_SKIP}
 */
const readWidgetPatch = readPatchField('widgets', /** @type {WidgetPatchNormalizer} */ ((widgets, nextState) => {
  if (!isPlainObject(widgets)) {
    return PATCH_SKIP;
  }

  const normalizedEntries = Object.keys(/** @type {Record<string, unknown>} */ (widgets))
    .filter((widgetName) => Object.prototype.hasOwnProperty.call(nextState.config.widgets, widgetName)
      && (widgetName !== 'blueLightFilter' || typeof /** @type {Record<string, unknown>} */ (widgets)[widgetName] === 'boolean'))
    .map((widgetName) => [widgetName, Boolean(/** @type {Record<string, unknown>} */ (widgets)[widgetName])]);

  return normalizedEntries.length > 0 ? Object.fromEntries(normalizedEntries) : PATCH_SKIP;
}));

const readVisionConfigPatch = readPatchField('visionConfig', (visionConfig, nextState) => {
  if (!isPlainObject(visionConfig)) return PATCH_SKIP;
  const patch = normalizeVisionConfigPatch(visionConfig);
  assertVisionLocalOnly(patch);
  return { ...nextState.config.visionConfig, ...patch };
});

const readAutoLocationPatch = readPatchField('autoLocation', Boolean);

const readManualLocationPatch = readPatchField('manualLocation', (manualLocation) => (
  isPlainObject(manualLocation) ? normalizeManualLocation(manualLocation) : PATCH_SKIP
));

// This interpreter list contains specs with different reader result types.
/** @type {ConfigPatchSpec<any>[]} */
const PATCH_STATE_SPECS = [
  ...STATE_PATCH_FIELDS.map((field) => createConfigPatchSpec(field)),
  createConfigPatchSpec('unratedPlaybackWeight', {
    readValue: patch => hasDurablePlaybackPreference(patch)
      ? /** @type {{unratedPlaybackWeight: number}} */ (patch).unratedPlaybackWeight : PATCH_SKIP
  }),
  createConfigPatchSpec('excludedKeywords', {
    readValue: readExcludedKeywordsPatch,
    hasChanged: (nextState, keywords) => !arraysEqual(nextState.config.excludedKeywords, keywords),
    applyValue: (nextState, keywords) => ({
      ...nextState,
      config: {
        ...nextState.config,
        excludedKeywords: [...keywords]
      }
    }),
    flags: { recomputePhotos: true }
  }),
  createPatchSpec({
    readValue: readWidgetPatch,
    hasChanged: (nextState, widgets) => Object.entries(widgets)
      .some(([widgetName, visible]) => nextState.config.widgets[widgetName] !== visible),
    applyValue: (nextState, widgets) => ({
      ...nextState,
      config: {
        ...nextState.config,
        widgets: {
          ...nextState.config.widgets,
          // The reader creates only boolean-valued own entries; the assertion
          // applies to spreading those entries, not to arbitrary key presence.
          .../** @type {Record<string, boolean>} */ (widgets)
        }
      }
    })
  }),
  createConfigPatchSpec('visionConfig', {
    readValue: readVisionConfigPatch,
    hasChanged: (nextState, visionConfig) => !shallowEqualObjects(
      visionConfig,
      nextState.config.visionConfig || {}
    ),
    applyValue: (nextState, visionConfig) => ({
      ...nextState,
      config: {
        ...nextState.config,
        visionConfig: { ...visionConfig }
      }
    })
  }),
  createConfigPatchSpec('autoLocation', {
    readValue: readAutoLocationPatch,
    flags: { refreshWeather: true }
  }),
  createConfigPatchSpec('manualLocation', {
    readValue: readManualLocationPatch,
    hasChanged: (nextState, manualLocation) => !shallowEqualObjects(
      manualLocation,
      nextState.config.manualLocation || {}
    ),
    applyValue: (nextState, manualLocation) => ({
      ...nextState,
      config: {
        ...nextState.config,
        manualLocation: { ...manualLocation }
      }
    }),
    flags: { refreshWeather: true }
  })
];

/**
 * Clone before interpreting the ordered patch specs, but return the original
 * state on a no-op. Changed exclusions trigger photo recomputation; changed
 * location settings request weather refresh after persistence. Effects and
 * events are descriptions only. Native access and callback failures propagate.
 * @param {DomainState} state
 * @param {unknown} patch
 * @param {ReducerEnvironment} env
 * @returns {ReducerResult}
 */
function reduceStatePatchCommand(state, patch, env) {
  const context = PATCH_STATE_SPECS.reduce((current, spec) => applyPatchSpec(current, spec), /** @type {PatchContext} */ ({
    patch,
    nextState: cloneState(state),
    changed: false,
    refreshWeather: false,
    recomputePhotos: false
  }));

  if (!context.changed) {
    // ponytail: retry the same explicit preference after a failed write already applied memory.
    const locationRequested = hasDurableLocation(patch);
    return locationRequested || hasDurableVision(patch) || hasDurablePlaybackPreference(patch) || hasDurableExclusions(patch) || hasDurableLayoutPreference(patch) || (hasDurableDisplayPreference(patch) && readWidgetPatch(patch, state) !== PATCH_SKIP)
      ? buildMutationResult(state, { persist: true, events: [{ type: 'state-sync' }],
          effects: locationRequested ? [{ type: 'refresh-weather' }] : [] })
      : unchangedResult(state);
  }

  const ensured = context.recomputePhotos
    ? recomputeAndEnsureActivePhoto(context.nextState, {
        now: env.now,
        rng: env.rng,
        direction: 'next'
      })
    : { state: context.nextState, photoChanged: false };

  // ponytail: only a plain, exact consent patch avoids the collection snapshot.
  // Exotic patches keep the previous persistence behavior, including hidden fields.
  let consentOnly = false;
  try {
    if (state.config.allowOpenAiFallback !== context.nextState.config.allowOpenAiFallback
      && patch !== null && typeof patch === 'object' && Object.getPrototypeOf(patch) === Object.prototype) {
      const keys = Reflect.ownKeys(patch);
      consentOnly = keys.length === 1 && keys[0] === 'allowOpenAiFallback';
    }
  } catch { /* Uninspectable input keeps the existing persistence path. */ }
  // Runtime-only settings are not in the collections codec. Avoid rewriting
  // the library (and risking duplicate membership loss) for those controls.
  const runtimeOnlyKeys = ['theme', 'inactivityTimeout', 'slideshowInterval',
    'alignTimeOfDay', 'alignWeather', 'nightPercentage'];
  // ponytail: these widgets are session-only; their controls need no library write.
  const runtimeOnlyWidgets = ['clock', 'weather', 'indoorEnvironment', 'particles', 'auraglow', 'animations'];
  let runtimeOnly = false;
  try {
    if (patch !== null && typeof patch === 'object' && Object.getPrototypeOf(patch) === Object.prototype) {
      const keys = Reflect.ownKeys(patch);
      let runtimeWidgets = false;
      if (keys.includes('widgets')) {
        const descriptor = Object.getOwnPropertyDescriptor(patch, 'widgets');
        const widgets = descriptor && descriptor.enumerable && 'value' in descriptor ? descriptor.value : null;
        if (widgets !== null && typeof widgets === 'object' && Object.getPrototypeOf(widgets) === Object.prototype) {
          const widgetKeys = Object.keys(widgets);
          runtimeWidgets = widgetKeys.every(key => {
            const field = Object.getOwnPropertyDescriptor(widgets, key);
            if (!field?.enumerable || !('value' in field)) return false;
            const ignored = !Object.prototype.hasOwnProperty.call(state.config.widgets, key)
              || (key === 'blueLightFilter' && typeof field.value !== 'boolean');
            return runtimeOnlyWidgets.includes(key) || ignored;
          });
        }
      }
      runtimeOnly = keys.length > 0 && keys.every(key => typeof key === 'string'
        && (runtimeOnlyKeys.includes(key) || (key === 'widgets' && runtimeWidgets)));
    }
  } catch { /* Uninspectable input keeps the existing persistence path. */ }
  return buildMutationResult(ensured.state, {
    events: stateSyncEventsFor(ensured.photoChanged),
    effects: context.refreshWeather || hasDurableLocation(patch) ? [{ type: 'refresh-weather' }] : [],
    persist: !consentOnly && !runtimeOnly
  });
}

/**
 * @param {Extract<Command, {type: 'trigger-recrawl' | 'trigger-vision-analysis'}>} command
 * @returns {RequiredEffectPayloads['start-recrawl-job']}
 */
function buildCategoryJobPayload(command) {
  return {
    categories: Array.isArray(command.payload?.categories) ? [...command.payload.categories] : []
  };
}

/**
 * @param {Extract<Command, {type: 'save-env-secret'}>} command
 * @returns {RequiredEffectPayloads['persist-env-vars'] | null}
 */
function buildEnvSecretEffectPayload(command) {
  const envKey = String(command.payload?.envKey || '').trim();
  const runtimeFlag = String(command.payload?.runtimeFlag || '').trim();
  const value = String(command.payload?.value || '');

  return envKey && runtimeFlag
    ? {
        entries: { [envKey]: value },
        runtimeFlags: { [runtimeFlag]: Boolean(value) }
      }
    : null;
}

const readSelectedCategoriesPayload = (command, state) => ({
  categories: normalizeCategorySelection(
    command.payload?.categories,
    [...Object.keys(state.library.collections), ...Object.keys(state.library.externalCollections || {})],
    state.playback.selectedCategories[0] || Object.keys(state.library.collections)[0] || 'Scenic Nature'
  )
});

const readExcludedKeywordsPayload = (command) => ({
  keywords: normalizeKeywordEntries(command.payload?.keywords)
    .filter((keyword) => typeof keyword === 'string')
});

const readAddPoolPayload = (command) => {
  const name = normalizePoolName(command.payload?.name);
  const keywords = normalizeKeywordEntries(command.payload?.keywords)
    .filter((keyword) => typeof keyword === 'string');

  return name && keywords.length > 0 ? { name, keywords } : null;
};

const readDeletePoolPayload = (command) => {
  const name = normalizePoolName(command.payload?.name);
  return name ? { name } : null;
};

const readPoolKeywordsPayload = (command) => {
  const name = normalizePoolName(command.payload?.name);
  const keywords = normalizeKeywordEntries(command.payload?.keywords);

  return name && keywords.length > 0 ? { name, keywords } : null;
};

const readPoolFeedConfigPayload = (command) => {
  const name = normalizePoolName(command.payload?.name);
  const source = normalizePoolName(command.payload?.source);
  const config = command.payload?.config;

  return name && source && isPlainObject(config)
    ? { name, source, config }
    : null;
};

const readPoolPolicyPayload = (command) => {
  const name = normalizePoolName(command.payload?.name);
  const policy = command.payload?.policy;
  return name && isPlainObject(policy) ? { name, policy } : null;
};

const readActivePhotoSelectionPayload = (command) => {
  const url = String(command.payload?.url || '');
  const photo = command.payload?.photo && typeof command.payload.photo === 'object'
    ? /** @type {Photo} */ ({ ...command.payload.photo })
    : null;

  return url ? { url, photo } : null;
};

const readAdvancePlaybackPayload = (command) => ({
  direction: /** @type {'next' | 'prev'} */ (command.payload?.direction || 'next'),
  strategy: command.payload?.strategy === 'sequence' ? 'sequence' : 'smart'
});

const selectConfig = (nextState) => nextState.config;
const selectRuntime = (nextState) => nextState.runtime;

const reduceSimpleCommand = {
  'set-photo-comment': buildEffectResultReducer({
    effectType: 'save-photo-comment',
    buildPayload: (command) => command.payload
  }),
  'set-split-portrait': buildFieldCommandReducer(
    selectConfig,
    'splitPortrait',
    (command) => Boolean(command.payload?.enabled),
    { persist: true }
  ),
  'set-split-crop': buildFieldCommandReducer(
    selectConfig,
    'splitCropPercent',
    (command) => Number(command.payload?.percent),
    { persist: true }
  ),
  'set-scale-mode': buildFieldCommandReducer(
    selectConfig,
    'scaleMode',
    (command) => /** @type {'cover' | 'contain'} */ (command.payload?.mode),
    { persist: true }
  ),
  'set-screensaver-active': buildEntriesCommandReducer(
    selectRuntime,
    (currentCommand) => {
      const active = Boolean(currentCommand.payload?.active);

      return [
        ['screensaverActive', active],
        ['manualOverride', active],
        ['browserRunning', active]
      ];
    },
    {
      effects: (_nextState, currentCommand) => [{
        type: currentCommand.payload?.active ? 'launch-kiosk' : 'kill-kiosk'
      }]
    }
  ),
  'save-env-secret': buildEffectResultReducer({
    effectType: 'persist-env-vars',
    result: stateSyncResult,
    buildPayload: buildEnvSecretEffectPayload
  }),
  'trigger-recrawl': buildEffectResultReducer({
    effectType: 'start-recrawl-job',
    buildPayload: buildCategoryJobPayload
  }),
  'trigger-vision-analysis': buildEffectResultReducer({
    effectType: 'start-vision-analysis-job',
    buildPayload: buildCategoryJobPayload
  })
};

const reduceFeedCommand = {
  'select-categories': buildFeedCommandReducer({
    readPayload: readSelectedCategoriesPayload,
    apply: (nextState, { categories }) => {
      nextState.playback.selectedCategories = [...categories];
      nextState.playback.poolSequenceCursors = {};
      return true;
    },
    forceReselect: true,
    eventsFor: emitPhotoUpdate()
  }),
  'update-excluded-keywords': buildFeedCommandReducer({
    readPayload: readExcludedKeywordsPayload,
    apply: (nextState, { keywords }) => assignExcludedKeywords(nextState, keywords),
    persist: true
  }),
  'delete-pool': buildFeedCommandReducer({
    readPayload: readDeletePoolPayload,
    apply: (nextState, { name }) => removePoolState(nextState, name),
    forceReselect: true,
    eventsFor: emitPhotoUpdate(),
    persist: true
  })
};

/**
 * @template C
 * @template {{name: string}} P
 * @param {(command: C, state: DomainState) => P | null} readPayload
 * @param {(nextState: DomainState, payload: P) => unknown} apply
 */
const buildRetryablePoolReducer = (readPayload, apply) => withCommandPayload(readPayload, (state, _command, payload) => {
  if (!hasPool(state, payload.name)) return unchangedResult(state);
  const result = reduceStateMutation(state, { apply: nextState => apply(nextState, payload), persist: true });
  // ponytail: retry a valid identical save without manufacturing a state change.
  return result.nextState === state
    ? buildMutationResult(state, { events: [], persist: true }) : result;
});

const reducePoolCommand = {
  'add-pool': buildPoolCommandReducer({
    readPayload: readAddPoolPayload,
    requireExistingPool: false,
    persist: true,
    effects: ({ name }) => [{
      type: 'run-crawler',
      payload: { categories: [name] }
    }],
    apply: (nextState, { name, keywords }) => addPoolState(nextState, name, keywords)
  }),
  'set-pool-keywords': buildRetryablePoolReducer(readPoolKeywordsPayload,
    (state, { name, keywords }) => assignPoolKeywords(state, name, keywords)),
  'merge-pool-feed-config': buildRetryablePoolReducer(readPoolFeedConfigPayload,
    (state, { name, source, config }) => mergePoolSourceConfig(state, name, source, config)),
  'set-pool-policy': buildPoolCommandReducer({
    readPayload: readPoolPolicyPayload,
    persist: true,
    effects: ({ name }) => [{
      type: 'refresh-active-feed',
      payload: { categories: [name] }
    }],
    poolExists: (state, name) => hasPool(state, name) || name === GOOGLE_PHOTOS_CATEGORY,
    apply: (nextState, { name, policy }) => assignPoolPolicy(nextState, name, policy)
  })
};

const reducePlaybackCommand = {
  'set-active-photo': buildPlaybackCommandReducer({
    readPayload: readActivePhotoSelectionPayload,
    selectPhoto: (state, { url, photo }) => {
      const selected = findSelectablePhoto(state, url, photo);
      const aliases = [
        ...state.library.photosList,
        ...Object.values(state.library.collections).flat(),
        ...Object.values(state.library.externalCollections).flat(),
        photo
      ];
      return isDisallowedPhotoSelection(url, photo, aliases) ? null : selected;
    },
    resolveDirection: (_payload, _command, state) => state.playback.lastDirection,
    prepareState: (nextState, { url, photo }, selectedPhoto) => {
      if (findPhotoInFeed(nextState.library.photosList, url)) {
        return nextState;
      }

      nextState.library.photosList = prependVisiblePhoto(
        nextState.library.photosList,
        selectedPhoto
      );

      return nextState;
    }
  }),
  'advance-photo': buildPlaybackCommandReducer({
    readPayload: readAdvancePlaybackPayload,
    selectPhoto: (state, { direction, strategy }, { now, rng }) => (
      strategy === 'sequence'
        ? selectSequentialPhoto({ state, direction })
        : selectSmartPhoto({ state, direction, now, rng })
    ),
    resolveDirection: ({ direction }) => direction,
    prepareState: (nextState, { direction, strategy }, selectedPhoto) => (
      strategy === 'sequence'
        ? advancePoolSequenceCursor(nextState, selectedPhoto, direction)
        : nextState
    )
  })
};

/**
 * Lumina's closed command families pair each handler with its environment.
 * Keep this private boundary specific to the actual domain, rather than infer
 * an arbitrary heterogeneous registry and lose hidden keys to structural widening.
 * Each optional own key accepts only its canonical command. Adapted handlers
 * receive the resolved environment; bare handlers receive undefined.
 * @typedef {(
 *   {reducers: {[K in Command['type']]?: (state: DomainState, command: Command & {type: K}, env: ResolvedReducerEnvironment) => ReducerResult}, buildEnv: (env: ResolvedReducerEnvironment) => ResolvedReducerEnvironment} |
 *   {reducers: {[K in Command['type']]?: (state: DomainState, command: Command & {type: K}, env: undefined) => ReducerResult}, buildEnv?: undefined}
 * )} ReducerFamily
 */

/** @typedef {{now: Date, rng: () => number}} ResolvedReducerEnvironment */

/** @type {ReducerFamily[]} */
const REDUCER_FAMILY_SPECS = [
  { reducers: reduceSimpleCommand },
  { reducers: reducePhotoCommand, buildEnv: ({ now, rng }) => ({ now, rng }) },
  { reducers: reduceFeedCommand, buildEnv: ({ now, rng }) => ({ now, rng }) },
  { reducers: reducePoolCommand },
  { reducers: reducePlaybackCommand, buildEnv: ({ now, rng }) => ({ now, rng }) },
  {
    reducers: {
      'patch-state': (/** @type {DomainState} */ state, /** @type {Extract<Command, {type: 'patch-state'}>} */ command, /** @type {ResolvedReducerEnvironment} */ { now, rng }) => reduceStatePatchCommand(
        state,
        command.payload && typeof command.payload === 'object' ? command.payload : {},
        { now, rng }
      )
    },
    buildEnv: ({ now, rng }) => ({ now, rng })
  }
];

/**
 * Partially apply a closed command vocabulary. Own enumerable string entries
 * are captured eagerly; non-callables are ignored and the last callable key
 * wins. Only a selected family adapts the environment. Misses retain state
 * identity with fresh outputs; native access/adapter/reducer failures propagate.
 * @param {ReadonlyArray<ReducerFamily>} families
 * @returns {(state: DomainState, command: Command | null | undefined, env: ResolvedReducerEnvironment) => ReducerResult}
 */
const createReducerFamilyInterpreter = (families) => {
  const reducerEntries = families.flatMap(({ reducers, buildEnv }) => (
    Object.entries(reducers)
      .filter(([, reducer]) => typeof reducer === 'function')
      .map(/** @returns {[unknown, {reducer: ReducerFamily['reducers'][Command['type']], buildEnv: typeof buildEnv}]} */
        ([type, reducer]) => [type, { reducer, buildEnv }])
  ));
  const interpret = createIndexedInterpreter(
    reducerEntries,
    // Own-entry indexing selects command.type and keeps its adapter beside the
    // handler. Rejoin only these correlations here; registration checks them.
    /** @returns {ReducerResult} */
    ({ reducer, buildEnv }, /** @type {DomainState} */ state, /** @type {Command} */ command, /** @type {ResolvedReducerEnvironment} */ env) => /** @type {(state: DomainState, command: Command, env: ResolvedReducerEnvironment | undefined) => ReducerResult} */ (reducer)(
      state,
      command,
      buildEnv ? buildEnv(env) : undefined
    ),
    /** @returns {ReducerResult} */
    (/** @type {DomainState} */ state) => unchangedResult(state)
  );

  return (state, /** @type {{type?: unknown} | null | undefined} */ command, env) => interpret(command?.type, state, command, env);
};

const interpretCommandFamilies = createReducerFamilyInterpreter(REDUCER_FAMILY_SPECS);

/**
 * Data-first state projection with ordered event/effect descriptions only.
 * Reads `now` then `rng` before command lookup, using truthy fallbacks even for
 * unknown/null commands. No-op state identity is preserved; inputs are not mutated.
 * Clock/random defaults and injected callback failures remain observable here;
 * supplying stable execution inputs makes the domain transition replayable.
 *
 * @param {DomainState} state
 * @param {Command | null | undefined} command
 * @param {ReducerEnvironment} [env={}]
 * @returns {ReducerResult}
 * @throws {unknown} Input access or selection failures propagate without interception.
 */
function reduceDomainCommand(state, command, env = {}) {
  const now = env.now || new Date();
  const rng = env.rng || Math.random;

  return interpretCommandFamilies(state, command, { now, rng });
}

module.exports = {
  reduceDomainCommand
};
