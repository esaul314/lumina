// @ts-check

const fs = require('fs');
const { randomUUID } = require('node:crypto');
const { normalizeKeywordEntries } = require('../utils/keywordSpecs.js');
const { normalizeUnratedPlaybackWeight } = require('../utils/photoPolicy.js');
const { normalizePhotoTimestamp } = require('../domain/photoTimestamps.js');
const { normalizePoolPolicy } = require('../domain/poolRetention.js');

/** Persisted photo metadata stays open to source-specific fields. */
/** @typedef {Record<string, unknown>} PersistedPhoto */

/** @typedef {Record<string, unknown>} CollectionEntries */
/** @typedef {Record<string, PersistedPhoto[]>} CollectionSnapshot */
/** @typedef {Record<string, unknown>} KeywordMap */
/** @typedef {Record<string, unknown>} FeedConfigMap */

/**
 * Defaults are supplied by the running application; persisted metadata remains
 * open because older snapshots may carry fields newer versions do not know.
 *
 * @typedef {object} PersistedStateDefaults
 * @property {Record<string, boolean>} [widgets]
 * @property {KeywordMap} [searchKeywords]
 * @property {Record<string, Record<string, unknown>>} [poolPolicies]
 * @property {unknown} [autoLocation]
 * @property {Record<string, unknown>} [manualLocation]
 * @property {Record<string, unknown>} [visionConfig]
 * @property {unknown} [unratedPlaybackWeight]
 * @property {unknown} [scaleMode]
 * @property {unknown} [splitPortrait]
 * @property {unknown} [splitCropPercent]
 * @property {unknown[]} [excludedKeywords]
 */

/**
 * @typedef {PersistedStateDefaults & {
 *   feedConfigs?: FeedConfigMap,
 *   lastFeedUpdated?: number
 * }} PersistedStateInput
 */

/**
 * Open compatibility shape decoded from the persisted JSON document.
 *
 * @typedef {Record<string, unknown> & {
 *   widgets?: Record<string, unknown>,
 *   feeds?: CollectionEntries,
 *   searchKeywords?: KeywordMap,
 *   feedConfigs?: FeedConfigMap,
 *   poolPolicies?: Record<string, Record<string, unknown>>,
 *   locationSettings?: Record<string, unknown> & {
 *     autoLocation?: unknown,
 *     manualLocation?: Record<string, unknown>
 *   },
 *   visionConfig?: Record<string, unknown>,
 *   unratedPlaybackWeight?: unknown,
 *   scaleMode?: unknown,
 *   splitPortrait?: unknown,
 *   splitCropPercent?: unknown,
 *   excludedKeywords?: unknown[]
 * }} PersistedSnapshotInput
 */

/**
 * @typedef {object} PersistedState
 * @property {Record<string, boolean>} widgets
 * @property {KeywordMap} searchKeywords
 * @property {FeedConfigMap} feedConfigs
 * @property {Record<string, Record<string, unknown>>} poolPolicies
 * @property {unknown} autoLocation
 * @property {Record<string, unknown>} manualLocation
 * @property {Record<string, unknown> | undefined} visionConfig
 * @property {number} unratedPlaybackWeight
 * @property {unknown} scaleMode
 * @property {unknown} splitPortrait
 * @property {unknown} splitCropPercent
 * @property {unknown[]} excludedKeywords
 */

/** @typedef {{collections: CollectionSnapshot, persistedState: PersistedState, duplicatesRemoved: boolean, duplicatesDetected: boolean}} NormalizedPersistedSnapshot */

/**
 * @typedef {object} PersistedSnapshot
 * @property {number} lastUpdated
 * @property {number} lastFeedUpdated
 * @property {{weatherLocation: boolean, qrcode: boolean, blueLightFilter: boolean}} [widgets]
 * @property {CollectionSnapshot} feeds
 * @property {KeywordMap} [searchKeywords]
 * @property {FeedConfigMap} [feedConfigs]
 * @property {Record<string, Record<string, unknown>>} [poolPolicies]
 * @property {{autoLocation: boolean, manualLocation: Record<string, unknown> | undefined}} locationSettings
 * @property {Record<string, unknown>} [visionConfig]
 * @property {unknown} [unratedPlaybackWeight]
 * @property {unknown} [scaleMode]
 * @property {unknown} [splitPortrait]
 * @property {unknown} [splitCropPercent]
 * @property {unknown[]} [excludedKeywords]
 */

/** @typedef {(searchKeywords: KeywordMap) => FeedConfigMap} FeedConfigBuilder */

/**
 * Clone and normalize persisted collection rows without mutating their source.
 *
 * @param {CollectionEntries} [collections={}]
 * @returns {CollectionSnapshot}
 */
function cloneCollectionEntries(collections = {}) {
  return Object.fromEntries(
    Object.entries(collections).map(([category, photos]) => [
      category,
      Array.isArray(photos)
        ? photos
            .filter((photo) => photo?.url)
            .map((photo) => normalizePhotoTimestamp({
              ...photo,
              rating: photo.rating === undefined ? null : photo.rating,
              category: photo.category ?? category
            }))
        : []
    ])
  );
}

/**
 * @param {string} category
 * @param {unknown} photos
 * @returns {PersistedPhoto[]}
 */
function cloneCategoryEntries(category, photos) {
  return cloneCollectionEntries({ [category]: photos })[category];
}

/**
 * Overlay normalized persisted keywords on normalized defaults.
 *
 * @param {KeywordMap} [rawKeywords={}]
 * @param {KeywordMap} [fallbackKeywords={}]
 * @returns {KeywordMap}
 */
function normalizeKeywordsMap(rawKeywords = {}, fallbackKeywords = {}) {
  return {
    ...Object.fromEntries(
      Object.entries(fallbackKeywords).map(([category, keywords]) => [category, normalizeKeywordEntries(keywords)])
    ),
    ...Object.fromEntries(
      Object.entries(rawKeywords).map(([category, keywords]) => [category, normalizeKeywordEntries(keywords)])
    )
  };
}

/**
 * Restore defaults only for missing or empty categories; unavailable rows remain data.
 *
 * @param {string} category
 * @param {unknown} photos
 * @param {CollectionSnapshot} fallbackCollections
 * @returns {PersistedPhoto[]}
 */
function ensureUsableCategory(category, photos, fallbackCollections) {
  const fallbackPhotos = fallbackCollections[category] ?? [];

  if (!Array.isArray(photos) || photos.length === 0) {
    return cloneCategoryEntries(category, fallbackPhotos);
  }

  return cloneCategoryEntries(category, photos);
}

/**
 * Keep the first exact URL occurrence across pools in collection order.
 *
 * @param {CollectionEntries} collections
 * @returns {{collections: CollectionSnapshot, duplicatesRemoved: boolean}}
 */
function dedupeCollections(collections) {
  const seenUrls = new Set();
  let duplicatesRemoved = false;

  return {
    collections: Object.fromEntries(
      Object.entries(collections).map(([category, photos]) => {
        const uniquePhotos = (Array.isArray(photos) ? photos : []).filter((photo) => {
          if (!photo?.url) {
            return false;
          }
          if (seenUrls.has(photo.url)) {
            duplicatesRemoved = true;
            return false;
          }
          seenUrls.add(photo.url);
          return true;
        });
        return [category, uniquePhotos];
      })
    ),
    duplicatesRemoved
  };
}

/**
 * Project an open persisted document and application defaults into the stable
 * in-memory collections/configuration snapshot without mutating either input.
 *
 * @param {PersistedSnapshotInput | null | undefined} rawData
 * @param {{
 *   defaultCollections: CollectionEntries,
 *   defaultState: PersistedStateDefaults,
 *   buildFeedConfigsFromKeywords: FeedConfigBuilder
 * }} dependencies
 * @returns {NormalizedPersistedSnapshot}
 */
function normalizePersistedSnapshot(rawData, { defaultCollections, defaultState, buildFeedConfigsFromKeywords }) {
  const rawFeeds = cloneCollectionEntries(rawData?.feeds);
  const mergedCollections = Object.fromEntries(
    [...new Set([...Object.keys(defaultCollections), ...Object.keys(rawFeeds)])].map((category) => [
      category,
      ensureUsableCategory(category, rawFeeds[category], defaultCollections)
    ])
  );

  // ponytail: keep every persisted occurrence; writes remain guarded until
  // mutation paths can address duplicate URLs without ambiguity.
  const collections = mergedCollections;
  const duplicatesDetected = dedupeCollections(collections).duplicatesRemoved;
  const searchKeywords = normalizeKeywordsMap(rawData?.searchKeywords, defaultState.searchKeywords ?? {});
  const rawFeedConfigs = rawData?.feedConfigs ?? {};
  const feedConfigs = Object.keys(rawFeedConfigs).length > 0
    ? { ...rawFeedConfigs }
    : buildFeedConfigsFromKeywords(searchKeywords);
  const manualLocation = rawData?.locationSettings?.manualLocation ?? defaultState.manualLocation ?? {};
  const poolPolicies = Object.fromEntries(
    Object.entries(rawData?.poolPolicies ?? defaultState.poolPolicies ?? {})
      .map(([category, policy]) => [category, normalizePoolPolicy(policy)])
  );

  return {
    collections,
    persistedState: {
      // ponytail: persist only supported preferences, leaving other widget defaults unchanged.
      widgets: {
        ...(defaultState.widgets ?? {}),
        blueLightFilter: rawData?.widgets?.blueLightFilter === true,
        qrcode: typeof rawData?.widgets?.qrcode === 'boolean' ? rawData.widgets.qrcode : false,
        weatherLocation: typeof rawData?.widgets?.weatherLocation === 'boolean'
          ? rawData.widgets.weatherLocation
          : (defaultState.widgets?.weatherLocation ?? true)
      },
      searchKeywords,
      feedConfigs,
      poolPolicies,
      autoLocation: rawData?.locationSettings?.autoLocation ?? defaultState.autoLocation,
      manualLocation: { ...manualLocation },
      visionConfig: rawData?.visionConfig ? { ...rawData.visionConfig } : defaultState.visionConfig,
      unratedPlaybackWeight: normalizeUnratedPlaybackWeight(rawData?.unratedPlaybackWeight),
      scaleMode: rawData?.scaleMode || defaultState.scaleMode,
      splitPortrait: rawData?.splitPortrait ?? defaultState.splitPortrait,
      splitCropPercent: rawData?.splitCropPercent ?? defaultState.splitCropPercent,
      excludedKeywords: Array.isArray(rawData?.excludedKeywords)
        ? rawData.excludedKeywords.map((keyword) => String(keyword).trim()).filter(Boolean)
        : [...(defaultState.excludedKeywords ?? [])]
    },
    duplicatesRemoved: false,
    duplicatesDetected
  };
}

/**
 * Serialize the stable persisted fields from collections and application state.
 *
 * @param {CollectionEntries} collections
 * @param {PersistedStateInput} [state={}]
 * @param {number} [timestamp=Date.now()]
 * @returns {PersistedSnapshot}
 */
function buildPersistedSnapshot(collections, state = {}, timestamp = Date.now()) {
  const {
    widgets,
    searchKeywords,
    feedConfigs,
    poolPolicies,
    lastFeedUpdated = 0,
    autoLocation,
    manualLocation,
    visionConfig,
    scaleMode,
    unratedPlaybackWeight,
    splitPortrait,
    splitCropPercent,
    excludedKeywords
  } = state;
  // ponytail: serialization preserves occurrences; save guards still reject ambiguous mutations.
  const snapshotCollections = cloneCollectionEntries(collections);
  /** @type {PersistedSnapshot} */
  const payload = {
    unratedPlaybackWeight: normalizeUnratedPlaybackWeight(unratedPlaybackWeight),
    lastUpdated: timestamp,
    lastFeedUpdated,
    feeds: snapshotCollections
  };

  if (widgets) {
    payload.widgets = { weatherLocation: widgets.weatherLocation !== false, qrcode: widgets.qrcode === true, blueLightFilter: widgets.blueLightFilter === true };
  }

  if (searchKeywords) {
    payload.searchKeywords = searchKeywords;
  }

  if (feedConfigs) {
    payload.feedConfigs = feedConfigs;
  }

  if (poolPolicies) {
    payload.poolPolicies = Object.fromEntries(
      Object.entries(poolPolicies).map(([category, policy]) => [category, normalizePoolPolicy(policy)])
    );
  }

  payload.locationSettings = {
    autoLocation: Boolean(autoLocation),
    manualLocation: manualLocation ? { ...manualLocation } : undefined
  };

  if (visionConfig) {
    payload.visionConfig = visionConfig;
  }

  if (scaleMode) {
    payload.scaleMode = scaleMode;
  }

  if (splitPortrait !== undefined) {
    payload.splitPortrait = splitPortrait;
  }

  if (splitCropPercent !== undefined) {
    payload.splitCropPercent = splitCropPercent;
  }

  if (Array.isArray(excludedKeywords)) {
    payload.excludedKeywords = excludedKeywords;
  }

  return payload;
}

/** Publish only after the complete temporary write succeeds. Exclusive
 * creation uses a hard link so another creator's target is never replaced.
 * Other replacements do not serialize read-modify-write operations.
 * @param {string} jsonPath @param {string} serialized
 * @param {typeof import('node:fs')} [fsImpl]
 * @param {{createOnly?: boolean}} [options]
 */
function writeCollectionsFile(jsonPath, serialized, fsImpl = fs, { createOnly = false } = {}) {
  const temporaryPath = `${jsonPath}.${randomUUID()}.tmp`;
  let ownsStage = false;
  try {
    fsImpl.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    ownsStage = true;
    if (createOnly) {
      fsImpl.linkSync(temporaryPath, jsonPath);
      fsImpl.rmSync(temporaryPath);
    } else {
      fsImpl.renameSync(temporaryPath, jsonPath);
    }
  } catch (error) {
    // Never delete an EEXIST stage owned by another writer.
    if (ownsStage || error?.code !== 'EEXIST') {
      try { fsImpl.rmSync(temporaryPath, { force: true }); } catch { /* original error wins */ }
    }
    throw error;
  }
}

/** Publish a complete initial snapshot only if no other creator won the race. */
function createInitialCollectionsSnapshot(jsonPath, snapshot, fsImpl = fs) {
  const serialized = JSON.stringify(buildPersistedSnapshot(snapshot.collections, snapshot.persistedState, 0), null, 2);
  writeCollectionsFile(jsonPath, serialized, fsImpl, { createOnly: true });
}

function loadCollectionsSnapshot({ jsonPath, defaultCollections, defaultState, buildFeedConfigsFromKeywords }) {
  if (!fs.existsSync(jsonPath)) {
    const snapshot = normalizePersistedSnapshot({}, {
      defaultCollections,
      defaultState,
      buildFeedConfigsFromKeywords
    });

    // ponytail: construction is read-only; the bound owner publishes defaults.
    return { ...snapshot, needsInitialFile: true };
  }

  try {
    const rawData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const snapshot = normalizePersistedSnapshot(rawData, {
      defaultCollections,
      defaultState,
      buildFeedConfigsFromKeywords
    });
    // ponytail: normalize the runtime view without rewriting an existing file.
    return snapshot;
  } catch (error) {
    return {
      ...normalizePersistedSnapshot({}, {
        defaultCollections,
        defaultState,
        buildFeedConfigsFromKeywords
      }),
      parseError: error
    };
  }
}

function saveCollectionsSnapshot({ jsonPath, collections, state, lastFeedUpdated, rejectDuplicateUrls = false, previousCollections }) {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  // ponytail: retain private annotations in this existing store, not state/rows.
  const current = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : {};
  // ponytail: one shape check protects both persisted and proposed rows from lossy projection.
  const validFeeds = (feeds) => feeds && typeof feeds === 'object' && !Array.isArray(feeds)
    && Object.values(feeds).every((photos) => Array.isArray(photos)
      && photos.every((photo) => photo && typeof photo === 'object' && !Array.isArray(photo) && photo.url));
  if (!current || typeof current !== 'object' || Array.isArray(current)
    || (Object.hasOwn(current, 'feeds') && !validFeeds(current.feeds))
    || !validFeeds(collections)) {
    throw Object.assign(new Error('Collections are invalid; save refused.'), { code: 'INVALID_COLLECTIONS_SNAPSHOT' });
  }
  // ponytail: even legacy best-effort writers must not erase existing disk occurrences.
  // Every writer must also reject ambiguous proposed rows before serialization.
  // Strict callers additionally reject ambiguous previous memory views.
  if (dedupeCollections(current.feeds ?? {}).duplicatesRemoved
    || dedupeCollections(collections ?? {}).duplicatesRemoved
    || (rejectDuplicateUrls && dedupeCollections(previousCollections ?? {}).duplicatesRemoved)) {
    throw Object.assign(new Error('Duplicate photo URLs prevent this collection save. Changes may already be in memory.'), { code: 'DUPLICATE_COLLECTION_URLS' });
  }
  const persistedFeedTimestamp = lastFeedUpdated ?? current.lastFeedUpdated ?? 0;
  const privateMetadata = Object.hasOwn(current, 'privatePhotoComments')
    ? { privatePhotoComments: current.privatePhotoComments } : {};

  writeCollectionsFile(
    jsonPath,
    JSON.stringify({ ...buildPersistedSnapshot(collections, stateWithFeedTimestamp(state, persistedFeedTimestamp)), ...privateMetadata }, null, 2)
  );
}

/**
 * @param {PersistedStateInput} [state={}]
 * @param {number} lastFeedUpdated
 * @returns {PersistedStateInput}
 */
function stateWithFeedTimestamp(state = {}, lastFeedUpdated) {
  return { ...state, lastFeedUpdated };
}

/** Narrow strict edit seam in the existing owner. No broad serializer, dedupe or provider write.
 * Synchronous current-file merge/rename finishes before dispatch applies memory.
 * @typedef {{jsonPath:string, url?:string, collections:Record<string,unknown>, externalCollections?:Record<string,unknown>, googleProxy?:boolean, fsImpl?:typeof fs, savedExpected?:string, normalizeFeeds?:(feeds:CollectionSnapshot)=>CollectionSnapshot}} CurationFileOptions
 */
/** @param {CurationFileOptions & {url:string}} options
 */
function readPhotoCuration({jsonPath, url, collections, externalCollections = {}, googleProxy = false, fsImpl = fs}) {
  const { projectPhotoCuration } = require('../domain/photoCuration.js');
  let snapshot;
  try { snapshot = JSON.parse(fsImpl.readFileSync(jsonPath, 'utf8')); }
  catch { throw new Error('Saved curation could not be read. No edit applied.'); }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || !snapshot.feeds || typeof snapshot.feeds !== 'object' || Array.isArray(snapshot.feeds)
    || !Object.values(snapshot.feeds).every(Array.isArray)) throw new Error('Saved collections unavailable.');
  return {snapshot, current:projectPhotoCuration({url, collections, persisted:snapshot.feeds, externalCollections, googleProxy})};
}
/** @param {CurationFileOptions} options @param {import('../domain/photoCuration.js').CurationPayload} payload */
function commitPhotoCuration(options, payload) {
  if (process.env.NODE_ENV === 'test') throw new Error('Curation persistence is disabled in test mode.');
  const { curationPatchRequest, decidePhotoCuration, patchCuratedRows, projectPhotoCuration, confirmCommittedPhotoCuration } = require('../domain/photoCuration.js');
  if (!curationPatchRequest(payload)) throw new Error('Invalid curation precondition or fields.');
  const {snapshot, current} = readPhotoCuration({...options, url:payload.url});
  const recovered = !current.editable && confirmCommittedPhotoCuration({...options,url:payload.url,persisted:snapshot.feeds},payload);
  if (recovered) return recovered; // Disk already committed; reconcile the planned memory without rewriting it.
  const decision = decidePhotoCuration(current, snapshot.feeds, payload);
  if (decision === 'conflict') return {...current, conflict:true};
  if (decision === 'confirmed') return current;
  const feeds = patchCuratedRows(snapshot.feeds, payload.url, payload.patch);
  try { writeCollectionsFile(options.jsonPath, JSON.stringify({...snapshot, feeds}, null, 2) + '\n', options.fsImpl ?? fs); }
  catch { throw new Error('Curation save not confirmed. Retry the identical edit before discarding its original observation.'); }
  return projectPhotoCuration({url:payload.url, collections:patchCuratedRows(options.collections, payload.url, payload.patch), persisted:feeds});
}

/** Normalize only when every saved row retains its position. Missing default
 * pools, malformed rows or reordered data remain conflicts, never guessed.
 * @param {Record<string,unknown>} feeds
 * @param {(feeds:CollectionSnapshot)=>CollectionSnapshot} [normalize]
 * @returns {CollectionSnapshot|null} */
function occurrenceRuntimeFeeds(feeds, normalize = value => value) {
  if (!feeds || typeof feeds !== 'object' || Array.isArray(feeds)
    || !Object.values(feeds).every(rows => Array.isArray(rows)
      && rows.every(row => row && typeof row === 'object' && !Array.isArray(row) && row.url))) return null;
  return normalize(cloneCollectionEntries(feeds));
}

/** Commit one observed local row before publishing runtime and playback.
 * Comparison accounts for known runtime normalization; unknown divergence and
 * ambiguous ownership are refused rather than guessed.
 * @param {CurationFileOptions} options
 * @param {{url:string,pool:string,index:number,expected:string,patch:import('../domain/photoCuration.js').CurationPatch}} payload
 */
function commitOccurrenceCuration(options, payload) {
  if (process.env.NODE_ENV === 'test') throw new Error('Curation persistence is disabled in test mode.');
  const { planOccurrenceCuration, observeOccurrence } = require('../domain/occurrenceCuration.js');
  const { projectPhotoCuration } = require('../domain/photoCuration.js');
  const {snapshot, current} = readPhotoCuration({...options, url:payload.url});
  // The public adapter requires both tokens. This optional owner check keeps
  // legacy internal callers compatible while the public path fails closed.
  if (options.savedExpected && observeOccurrence(snapshot.feeds, payload) !== options.savedExpected) return null;
  const normalized = occurrenceRuntimeFeeds(snapshot.feeds, options.normalizeFeeds);
  if (!normalized) return null;
  if (!current.editable || !require('node:util').isDeepStrictEqual(occurrenceRuntimeFeeds(options.collections, options.normalizeFeeds), normalized)) {
    // Reconcile only the exact original observation and requested result.
    const original = projectPhotoCuration({...options, url:payload.url, persisted:options.collections});
    const planned = original.editable ? planOccurrenceCuration(options.collections, payload) : null;
    return planned && require('node:util').isDeepStrictEqual(occurrenceRuntimeFeeds(planned, options.normalizeFeeds), normalized) ? planned : null;
  }
  const planned = planOccurrenceCuration(options.collections, payload);
  const row = snapshot.feeds[payload.pool]?.[payload.index];
  if (!planned || !row || row.url !== payload.url) return null;
  if (require('node:util').isDeepStrictEqual(planned, options.collections)) return planned;
  const feeds = {...snapshot.feeds, [payload.pool]:snapshot.feeds[payload.pool]
    .map((item,index) => index === payload.index ? {...item,...payload.patch} : item)};
  try { writeCollectionsFile(options.jsonPath, JSON.stringify({...snapshot, feeds}, null, 2) + '\n', options.fsImpl ?? fs); }
  catch { throw new Error('Occurrence curation save not confirmed. Reload and review before another edit.'); }
  return planned;
}

module.exports = {
  readPhotoCuration,
  commitPhotoCuration,
  commitOccurrenceCuration,
  occurrenceRuntimeFeeds,
  buildPersistedSnapshot,
  writeCollectionsFile,
  createInitialCollectionsSnapshot,
  loadCollectionsSnapshot,
  normalizePersistedSnapshot,
  saveCollectionsSnapshot
};
