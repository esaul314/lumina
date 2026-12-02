// @ts-check

const fs = require('fs');
const { normalizeKeywordEntries } = require('../utils/keywordSpecs.js');
const { isDisallowedUnsplashPhoto, normalizeUnratedPlaybackWeight } = require('../utils/photoPolicy.js');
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

/** @typedef {{collections: CollectionSnapshot, persistedState: PersistedState, duplicatesRemoved: boolean}} NormalizedPersistedSnapshot */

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
            .filter((photo) => photo?.url && !isDisallowedUnsplashPhoto(photo))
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
 * Restore a category's usable default photos when its persisted rows cannot be shown.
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

  const visiblePhotos = photos.filter((photo) => photo?.url && photo.rating !== 1 && !photo.isBroken);
  if (visiblePhotos.length === 0 && fallbackPhotos.length > 0) {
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

  const { collections: dedupedCollections, duplicatesRemoved } = dedupeCollections(mergedCollections);
  const fallbackCollections = Object.fromEntries(
    Object.entries(dedupedCollections).map(([category, photos]) => [
      category,
      ensureUsableCategory(category, photos, defaultCollections)
    ])
  );
  const {
    collections,
    duplicatesRemoved: fallbackDuplicatesRemoved
  } = dedupeCollections(fallbackCollections);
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
    duplicatesRemoved: duplicatesRemoved || fallbackDuplicatesRemoved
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
  const uniqueCollections = dedupeCollections(cloneCollectionEntries(collections)).collections;
  /** @type {PersistedSnapshot} */
  const payload = {
    unratedPlaybackWeight: normalizeUnratedPlaybackWeight(unratedPlaybackWeight),
    lastUpdated: timestamp,
    lastFeedUpdated,
    feeds: uniqueCollections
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

/** Replace a snapshot only after its complete temporary write succeeds.
 * @param {string} jsonPath @param {string} serialized
 * @param {typeof import('node:fs')} [fsImpl]
 */
function writeCollectionsFile(jsonPath, serialized, fsImpl = fs) {
  const temporaryPath = `${jsonPath}.tmp`;
  try {
    fsImpl.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 });
    fsImpl.renameSync(temporaryPath, jsonPath);
  } catch (error) {
    // Preserve the write failure even if cleanup is also unavailable.
    try { fsImpl.rmSync(temporaryPath, { force: true }); } catch { /* original error wins */ }
    throw error;
  }
}

function loadCollectionsSnapshot({ jsonPath, defaultCollections, defaultState, buildFeedConfigsFromKeywords }) {
  if (!fs.existsSync(jsonPath)) {
    const snapshot = normalizePersistedSnapshot({}, {
      defaultCollections,
      defaultState,
      buildFeedConfigsFromKeywords
    });

    writeCollectionsFile(jsonPath, JSON.stringify(buildPersistedSnapshot(snapshot.collections, snapshot.persistedState, 0), null, 2));
    return {
      ...snapshot,
      createdFile: true
    };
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

function saveCollectionsSnapshot({ jsonPath, collections, state, lastFeedUpdated, rejectDuplicateUrls = false }) {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  // ponytail: retain private annotations in this existing store, not state/rows.
  const current = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : {};
  // ponytail: strict jobs refuse snapshots that would discard exact-URL occurrences.
  if (rejectDuplicateUrls && (dedupeCollections(current.feeds ?? {}).duplicatesRemoved
    || dedupeCollections(collections ?? {}).duplicatesRemoved)) {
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
 * @typedef {{jsonPath:string, url?:string, collections:Record<string,unknown>, externalCollections?:Record<string,unknown>, googleProxy?:boolean, fsImpl?:typeof fs}} CurationFileOptions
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

module.exports = {
  readPhotoCuration,
  commitPhotoCuration,
  buildPersistedSnapshot,
  writeCollectionsFile,
  loadCollectionsSnapshot,
  normalizePersistedSnapshot,
  saveCollectionsSnapshot
};
