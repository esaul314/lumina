// @ts-check

const fs = require('fs');
const { parseTree, visit, createScanner, SyntaxKind, ScanError } = require('jsonc-parser');
if (typeof parseTree !== 'function' || typeof visit !== 'function') throw new Error('Collection JSON parser unavailable.');
const { writeAtomicFile: writeCollectionsFile, getMutationGeneration, invalidateMutationGeneration } = require('./atomicFile.js');
const { normalizeKeywordEntries } = require('../utils/keywordSpecs.js');
const { normalizeUnratedPlaybackWeight } = require('../utils/photoPolicy.js');
const { normalizePhotoTimestamp } = require('../domain/photoTimestamps.js');
const { readPhotoComments } = require('../domain/photoComments.js');
const { normalizePoolPolicy } = require('../domain/poolRetention.js');
const { readBoundedRegularFile } = require('../utils/readBoundedRegularFile.js');

const LOCAL_REFERENCE_WRITE_UNCONFIRMED = 'LOCAL_REFERENCE_WRITE_UNCONFIRMED';
/** @param {unknown} error */
const isUnconfirmedReferenceWrite = error => Boolean(error && typeof error === 'object'
  && 'code' in error && error.code === LOCAL_REFERENCE_WRITE_UNCONFIRMED);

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

// ponytail: startup and guarded saves use the same default-category rules.
/** @param {CollectionEntries | undefined} feeds @param {CollectionEntries} defaults @returns {CollectionSnapshot} */
function normalizeCollectionEntries(feeds, defaults) {
  const rawFeeds = cloneCollectionEntries(feeds), defaultFeeds = cloneCollectionEntries(defaults);
  return Object.fromEntries([...new Set([...Object.keys(defaultFeeds), ...Object.keys(rawFeeds)])]
    .map(category => [category, ensureUsableCategory(category, rawFeeds[category], defaultFeeds)]));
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
  // ponytail: keep every persisted occurrence; writes remain guarded until
  // mutation paths can address duplicate URLs without ambiguity.
  const collections = normalizeCollectionEntries(rawData?.feeds, defaultCollections);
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


/** Publish a complete initial snapshot only if no other creator won the race. */
function createInitialCollectionsSnapshot(jsonPath, snapshot, fsImpl = fs) {
  const serialized = JSON.stringify(buildPersistedSnapshot(snapshot.collections, snapshot.persistedState, 0), null, 2);
  writeCollectionsFile(jsonPath, serialized, fsImpl, { createOnly: true });
}

function loadCollectionsSnapshot({ jsonPath, defaultCollections, defaultState, buildFeedConfigsFromKeywords, fsImpl = fs }) {
  try {
    const rawData = JSON.parse(fsImpl.readFileSync(jsonPath, 'utf8'));
    const snapshot = normalizePersistedSnapshot(rawData, {
      defaultCollections,
      defaultState,
      buildFeedConfigsFromKeywords
    });
    // ponytail: normalize the runtime view without rewriting an existing file.
    return snapshot;
  } catch (error) {
    let missing = false;
    if (error?.code === 'ENOENT') {
      try { fsImpl.lstatSync(jsonPath); }
      catch (statError) { missing = statError?.code === 'ENOENT'; }
    }
    const fallback = normalizePersistedSnapshot({}, {
      defaultCollections,
      defaultState,
      buildFeedConfigsFromKeywords
    });
    // ponytail: only a genuinely absent file is eligible for first-run creation.
    return missing ? { ...fallback, needsInitialFile: true } : { ...fallback, parseError: error };
  }
}

// Keys owned by buildPersistedSnapshot; everything else belongs to another owner.
// Keep this list aligned with the fully populated snapshot contract test.
const managedSnapshotKeys = new Set(['unratedPlaybackWeight', 'lastUpdated', 'lastFeedUpdated', 'feeds',
  'widgets', 'searchKeywords', 'feedConfigs', 'poolPolicies', 'locationSettings', 'visionConfig',
  'scaleMode', 'splitPortrait', 'splitCropPercent', 'excludedKeywords']);

/** @param {string} key */
const isOwnedSnapshotKey = key => managedSnapshotKeys.has(key) || key === 'privatePhotoComments';
const PHOTO_LINK_OWNER = 'privateObservationLinks';

// ponytail: exact canonical JSON has no duplicate keys or lossy numeric tokens.
/** @param {string | null} text @param {unknown} snapshot */
function isCanonicalSnapshot(text, snapshot) {
  if (!text?.startsWith('{\n')) return false;
  try {
    const canonical = JSON.stringify(snapshot, null, 2);
    return typeof canonical === 'string' && (text === canonical || text === canonical + '\n');
  } catch { return false; }
}

// ponytail: all collection writers share the existing opaque-extension boundary.
/** @param {Buffer|null} currentBytes @param {Record<string,unknown>} current @param {Record<string,unknown>} next @param {(key:string)=>boolean} isOwnedKey */
function serializeWithOwnedKeys(currentBytes, current, next, isOwnedKey) {
  let currentText = null;
  try { if (currentBytes !== null) currentText = new TextDecoder('utf-8', {fatal:true}).decode(currentBytes); }
  catch { throw Object.assign(new Error('Cannot safely preserve collection fields; saved data cannot be rewritten.'), {code:'UNSAFE_COLLECTIONS_DOCUMENT'}); }
  if (currentBytes !== null && !isCanonicalSnapshot(currentText, current) && !safeJsonDocument(currentBytes, true, isOwnedKey)) {
    throw Object.assign(new Error('Cannot safely preserve collection fields; saved data cannot be rewritten.'), {code:'UNSAFE_COLLECTIONS_DOCUMENT'});
  }
  const unownedKeys = Object.keys(current).filter(key => !isOwnedKey(key));
  let unownedMembers = [];
  if (unownedKeys.length) {
    const errors = [];
    const tree = parseTree(currentText, errors, {disallowComments:true,allowTrailingComma:false});
    if (errors.length || tree?.type !== 'object' || !Array.isArray(tree.children)) throw new Error('Cannot safely preserve unknown collection fields.');
    const members = tree.children.filter(property => property.type === 'property' && property.children?.length === 2);
    if (members.length !== tree.children.length) throw new Error('Cannot safely preserve unknown collection fields.');
    const unowned = members.filter(property => !isOwnedKey(property.children[0].value));
    const found = new Set(unowned.map(property => property.children[0].value));
    if (unownedKeys.some(key => !found.has(key))) throw new Error('Cannot safely preserve unknown collection fields.');
    try {
      unownedMembers = unowned.map(property => {
        const [keyNode, valueNode] = property.children;
        const end = property.offset + property.length;
        if (typeof keyNode.value !== 'string' || !Number.isSafeInteger(property.offset) || !Number.isSafeInteger(property.length)
          || !Number.isSafeInteger(keyNode.offset) || !Number.isSafeInteger(keyNode.length)
          || !Number.isSafeInteger(valueNode.offset) || !Number.isSafeInteger(valueNode.length)
          || property.offset < 0 || property.length < 1 || end > currentText.length
          || keyNode.offset !== property.offset || valueNode.offset < keyNode.offset + keyNode.length
          || valueNode.offset + valueNode.length !== end
          || !/^[\t\n\r ]*[,}]/.test(currentText.slice(end))
          || JSON.parse(currentText.slice(keyNode.offset, keyNode.offset + keyNode.length)) !== keyNode.value) {
          throw new Error('Invalid source range.');
        }
        const member = currentText.slice(property.offset, end), checked = JSON.parse(`{${member}}`);
        if (Object.keys(checked).length !== 1 || !Object.hasOwn(checked, keyNode.value)) throw new Error('Invalid source member.');
        return member;
      });
    } catch { throw new Error('Cannot safely preserve unknown collection fields.'); }
  }
  const opaqueKeys = new Set(unownedKeys);
  const owned = JSON.stringify(Object.fromEntries(Object.entries(next).filter(([key]) => !opaqueKeys.has(key))), null, 2);
  const serialized = unownedMembers.length ? `{${unownedMembers.join(',')}${owned === '{}' ? '}' : `,${owned.slice(1)}`}` : owned;
  if (unownedMembers.length) {
    try { JSON.parse(serialized); } catch { throw new Error('Cannot safely preserve unknown collection fields.'); }
  }
  return serialized;
}

// Other writers preserve links as opaque data; only the link owner can replace them.
/** @param {Buffer|null} currentBytes @param {Record<string,unknown>} current @param {Record<string,unknown>} next */
function serializeWithOpaqueExtensions(currentBytes, current, next) {
  const ownedNext = Object.fromEntries(Object.entries(next).filter(([key]) => key !== PHOTO_LINK_OWNER));
  return serializeWithOwnedKeys(currentBytes, current, ownedNext, isOwnedSnapshotKey);
}
/** @param {Buffer|null} currentBytes @param {Record<string,unknown>} current @param {Record<string,unknown>} next */
function serializePhotoLinks(currentBytes, current, next) {
  const linkOwner = Object.hasOwn(next, PHOTO_LINK_OWNER) ? { [PHOTO_LINK_OWNER]: next[PHOTO_LINK_OWNER] } : {};
  return serializeWithOwnedKeys(currentBytes, current, linkOwner, key => key === PHOTO_LINK_OWNER);
}

/** @param {{jsonPath:string,collections:CollectionSnapshot,state?:Record<string, unknown> | null,lastFeedUpdated?:number,
 * rejectDuplicateUrls?:boolean,previousCollections?:CollectionSnapshot,defaultCollections?:CollectionEntries,
 * normalizeFeeds?:(feeds:CollectionSnapshot)=>CollectionSnapshot}} options */
function saveCollectionsSnapshot({ jsonPath, collections, state, lastFeedUpdated, rejectDuplicateUrls = false, previousCollections, defaultCollections = {}, normalizeFeeds }) {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  // ponytail: even a refused snapshot may follow an in-memory change.
  invalidateMutationGeneration();
  const saveGeneration = getMutationGeneration();
  // ponytail: retain private annotations in this existing store, not state/rows.
  const currentBytes = fs.existsSync(jsonPath) ? fs.readFileSync(jsonPath) : null;
  const currentText = currentBytes === null ? null : currentBytes.toString('utf8');
  const current = currentText === null ? {} : JSON.parse(currentText);
  // ponytail: one shape check protects both persisted and proposed rows from lossy projection.
  const validFeeds = (feeds) => feeds && typeof feeds === 'object' && !Array.isArray(feeds)
    && Object.values(feeds).every((photos) => Array.isArray(photos)
      && photos.every((photo) => photo && typeof photo === 'object' && !Array.isArray(photo) && photo.url));
  if (!current || typeof current !== 'object' || Array.isArray(current)
    || (Object.hasOwn(current, 'feeds') && !validFeeds(current.feeds))
    || !validFeeds(collections) || (previousCollections && !validFeeds(previousCollections))) {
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
  // The same observed file must still match the previous live photo view.
  // This detects divergence, not a later independent writer or byte-identical ABA.
  if (previousCollections && (currentBytes === null || !matchingRecoveryFeeds(
    normalizeCollectionEntries(previousCollections, defaultCollections),
    normalizeCollectionEntries(current.feeds, defaultCollections), normalizeFeeds))) {
    throw Object.assign(new Error('Saved and running photos differ or are unavailable. Changes may be in memory; review before restarting.'), {code:'COLLECTION_PHOTOS_CHANGED'});
  }
  const persistedFeedTimestamp = lastFeedUpdated ?? current.lastFeedUpdated ?? 0;
  // ponytail: preserve the existing comment-owner semantics without parsing
  // an AST on ordinary saves. Truly unowned fields require original source
  // ranges: JSON.parse would round large numbers and collapse duplicate keys.
  const privateMetadata = Object.hasOwn(current, 'privatePhotoComments')
    ? { privatePhotoComments: current.privatePhotoComments } : {};
  const next = { ...buildPersistedSnapshot(collections, stateWithFeedTimestamp(state, persistedFeedTimestamp)), ...privateMetadata };
  const serialized = serializeWithOpaqueExtensions(currentBytes, current, next);
  if (saveGeneration !== getMutationGeneration()) {
    throw Object.assign(new Error('Saved collection changed during the save. Review before retrying.'), {code:'COLLECTION_PHOTOS_CHANGED'});
  }
  writeCollectionsFile(jsonPath, serialized, fs);

}

/**
 * @param {Record<string, unknown> | null} [state={}]
 * @param {number} lastFeedUpdated
 * @returns {PersistedStateInput}
 */
function stateWithFeedTimestamp(state = {}, lastFeedUpdated) {
  return { ...state, lastFeedUpdated };
}

/** Narrow strict edit seam in the existing owner. No broad serializer, dedupe or provider write.
 * Synchronous current-file merge/rename finishes before dispatch applies memory.
 * @typedef {{jsonPath:string, url?:string, batchUndoEnabled?:boolean, collections:Record<string,unknown>, state?:PersistedStateInput, externalCollections?:Record<string,unknown>, possibleGoogleAlias?:boolean, admissionGeneration?:string, googleProxy?:boolean, recovery?:boolean, recoveryGeneration?:string, fsImpl?:typeof fs, savedExpected?:string, normalizeFeeds?:(feeds:CollectionSnapshot)=>CollectionSnapshot}} CurationFileOptions
 */
/** @param {CurationFileOptions & {url:string}} options
 */
function readPhotoCuration({jsonPath, url, collections, state, externalCollections = {}, possibleGoogleAlias = false, admissionGeneration, googleProxy = false, recovery = false, recoveryGeneration = '', batchUndoEnabled = false, normalizeFeeds, fsImpl = fs}) {
  const { projectPhotoCuration } = require('../domain/photoCuration.js');
  let snapshot, raw;
  try { raw = fsImpl.readFileSync(jsonPath); snapshot = JSON.parse(raw.toString('utf8')); }
  catch { throw new Error('Saved curation could not be read. No edit applied.'); }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || !snapshot.feeds || typeof snapshot.feeds !== 'object' || Array.isArray(snapshot.feeds)
    || !Object.values(snapshot.feeds).every(Array.isArray)) throw new Error('Saved collections unavailable.');
  const observed = projectPhotoCuration({url, collections, persisted:snapshot.feeds, externalCollections, possibleGoogleAlias, googleProxy, recovery, recoveryGeneration});
  // Recovery must not reserialize ambiguous or lossy JSON, or normalize away
  // an existing saved field that a later ordinary full-snapshot save could erase.
  const recoverySafe = !recovery || safeRecoveryDocument(raw) && preservesRecoveryFields(snapshot.feeds, normalizeFeeds);
  const broadSafe = !recovery || preservesBroadSnapshot(snapshot, collections, state);
  const current = admissionGeneration !== undefined && admissionGeneration !== getMutationGeneration()
    ? {...observed,editable:false,legacyEditable:false,reason:'Photo sources changed during review. Refresh and review again.'}
    : !recoverySafe
      ? {...observed,editable:false,reason:'Saved collections contain ambiguous or non-preservable data; recovery is unavailable.'}
    : recovery && (!broadSafe || !matchingRecoveryFeeds(collections, snapshot.feeds, normalizeFeeds))
      ? {...observed,editable:false,reason:'Runtime and saved collections differ. Resolve the existing writer before recovery.'}
      : observed;
  const guarded = recovery || !batchUndoEnabled || !current.editable ? current : {...current, batchGuard:{
    capability:require('../domain/photoCuration.js').GENERATION_CAPABILITY, generation:getMutationGeneration()
  }};
  return {snapshot, raw, current:guarded, recoverySafe};
}
// Broad saves reserialize managed fields, while opaque extensions retain their raw bytes.
/** @param {Buffer} raw @param {boolean} [managedOnly] @param {(key:string)=>boolean} [isOwnedKey] */
const safeJsonDocument = (raw, managedOnly = false, isOwnedKey = isOwnedSnapshotKey) => {
  try {
    const text = new TextDecoder('utf-8', {fatal:true}).decode(raw);
    let valid = true, seen = false, rootObject = false;
    /** @type {{object:boolean,checked:boolean,childChecked:boolean,keys:Set<string>|null}[]} */ const stack = [];
    /** @param {boolean} object */
    const begin = object => {
      const parent = stack[stack.length - 1];
      if (!parent) { if (seen) valid = false; seen = true; rootObject = object; }
      const checked = !parent || parent.checked && (!parent.object || parent.childChecked);
      stack.push({object,checked,childChecked:checked,keys:object && checked ? new Set() : null});
    };
    // ponytail: visit every token, but do not build a full syntax tree for a save.
    visit(text, {
      onObjectBegin() { begin(true); },
      onArrayBegin() { begin(false); },
      onObjectProperty(key) {
        const parent = stack[stack.length - 1];
        if (!parent?.object) { valid = false; return; }
        parent.childChecked = parent.checked && !(managedOnly && stack.length === 1 && !isOwnedKey(key));
        if (parent.childChecked) {
          if (parent.keys?.has(key)) valid = false; else parent.keys?.add(key);
        }
      },
      onObjectEnd() { if (!stack[stack.length - 1]?.object) valid = false; stack.pop(); },
      onArrayEnd() { if (stack[stack.length - 1]?.object !== false) valid = false; stack.pop(); },
      onLiteralValue(value, offset, length) {
        const parent = stack[stack.length - 1];
        if (!parent) { valid = false; return; }
        if (parent.checked && (!parent.object || parent.childChecked) && typeof value === 'number'
          && text.slice(offset, offset + length) !== JSON.stringify(value)) valid = false;
      },
      onError() { valid = false; }
    }, {disallowComments:true,allowTrailingComma:false});
    return seen && rootObject && valid && stack.length === 0;
  } catch { return false; }
};

// JSON.parse establishes syntax first; this iterative scan only checks private key ownership.
/** @param {string} text @param {string} ownerKey */
function hasDistinctPrivateKeys(text, ownerKey) {
  const scanner = createScanner(text, true);
  // Only private objects need key sets; arrays and unrelated nesting need a depth.
  /** @type {(null|string|Set<string>)[]} */ const privateKeys = [];
  let depth = 0, privateDepth = 0, rootKey = '', property = '', seenOwner = false;
  /** @param {number} position */
  const skipWhitespace = position => {
    let code = text.charCodeAt(position);
    while (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      code = text.charCodeAt(++position);
    }
    return position;
  };
  /** @param {number} start */
  const closingQuote = start => {
    let end = text.indexOf('"', start + 1);
    while (end !== -1) {
      let previous = end - 1;
      while (previous > start && text.charCodeAt(previous) === 0x5c) previous--;
      if ((end - previous - 1) % 2 === 0) return end;
      end = text.indexOf('"', end + 1);
    }
    return -1;
  };
  while (true) {
    const position = skipWhitespace(scanner.getPosition());
    if (text.charCodeAt(position) === 0x22) {
      // Native JSON.parse already validated syntax; avoid decoding unneeded values.
      const end = closingQuote(position);
      if (end < 0) return false;
      if (text.charCodeAt(skipWhitespace(end + 1)) === 0x3a && (depth === 1 || privateDepth)) {
        property = JSON.parse(text.slice(position, end + 1));
      }
      scanner.setPosition(end + 1);
      continue;
    }
    if (position !== scanner.getPosition()) scanner.setPosition(position);
    const token = scanner.scan();
    if (token === SyntaxKind.EOF) break;
    if (scanner.getTokenError() !== ScanError.None) return false;
    if (token === SyntaxKind.ColonToken) {
      if (depth === 1) {
        if (property === ownerKey && seenOwner) return false;
        if (property === ownerKey) seenOwner = true;
        rootKey = property;
      } else if (privateDepth) {
        const index = privateKeys.length - 1, previous = privateKeys[index];
        if (previous === null) privateKeys[index] = property;
        else if (typeof previous === 'string') {
          if (previous === property) return false;
          privateKeys[index] = new Set([previous, property]);
        } else {
          if (previous.has(property)) return false;
          previous.add(property);
        }
      }
    } else if (token === SyntaxKind.OpenBraceToken || token === SyntaxKind.OpenBracketToken) {
      if (depth === 1 && rootKey === ownerKey) privateDepth = depth + 1;
      depth++;
      if (privateDepth && token === SyntaxKind.OpenBraceToken) privateKeys.push(null);
    } else if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken) {
      if (privateDepth && token === SyntaxKind.CloseBraceToken) privateKeys.pop();
      if (privateDepth === depth) privateDepth = 0;
      depth--;
    }
  }
  return true;
}

// Bound pretty-print amplification; large reads go straight to the iterative scanner.
const CANONICAL_PRIVATE_READ_LIMIT = 2048;
// Private reads reject ambiguous owner keys without judging unrelated extensions.
/** @param {Buffer} raw @param {string} ownerKey */
function readPrivateSnapshot(raw, ownerKey) {
  try {
    const text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(raw);
    const snapshot = JSON.parse(text);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
      || !(raw.length <= CANONICAL_PRIVATE_READ_LIMIT && isCanonicalSnapshot(text, snapshot))
        && !hasDistinctPrivateKeys(text, ownerKey)) {
      throw new Error('Invalid private comment owner.');
    }
    return snapshot;
  } catch {
    throw new Error(ownerKey === PHOTO_LINK_OWNER ? 'Private photo links unavailable.' : 'Private photo comments unavailable.');
  }
}
/** @param {Buffer} raw */
const readPrivateCommentSnapshot = raw => readPrivateSnapshot(raw, 'privatePhotoComments');
/** @param {Buffer} raw */
const readPrivatePhotoLinkSnapshot = raw => readPrivateSnapshot(raw, PHOTO_LINK_OWNER);
const safeRecoveryDocument = raw => safeJsonDocument(raw);
const preservesRecoveryFields = (feeds, normalizeFeeds) => {
  const normalized = occurrenceRuntimeFeeds(feeds, normalizeFeeds);
  if (!normalized) return false;
  const equal = require('node:util').isDeepStrictEqual;
  return Object.entries(feeds).every(([pool, rows]) => rows.every((row,index) =>
    Object.keys(row).every(key => equal(row[key],normalized[pool]?.[index]?.[key]))));
};
// Check the actual broad-writer projection, not only a normalized comparison.
const preservesBroadSnapshot = (saved, collections, state) => {
  try {
    const projected = JSON.parse(JSON.stringify(buildPersistedSnapshot(
      collections, stateWithFeedTimestamp(state, saved.lastFeedUpdated ?? 0), saved.lastUpdated ?? 0)));
    const equal = require('node:util').isDeepStrictEqual;
    const retains = (source, target) => {
      if (Array.isArray(source)) return Array.isArray(target) && source.length === target.length
        && source.every((value,index) => retains(value,target[index]));
      if (source && typeof source === 'object') return target && typeof target === 'object' && !Array.isArray(target)
        && Object.keys(source).every(key => Object.hasOwn(target,key) && retains(source[key],target[key]));
      return equal(source,target);
    };
    return [...managedSnapshotKeys].filter(key => !['lastUpdated','lastFeedUpdated'].includes(key))
      .every(key => !Object.hasOwn(saved,key) || Object.hasOwn(projected,key) && retains(saved[key],projected[key]));
  } catch { return false; }
};
// ponytail: reuse the recovery writer's loss checks; do not inspect opaque extension payloads.
const isSafeCrawlSnapshot = (raw, saved, collections, state, normalizeFeeds) =>
  safeJsonDocument(raw, true) && preservesRecoveryFields(saved.feeds, normalizeFeeds)
  && preservesBroadSnapshot(saved, collections, state);
const hasDuplicateCollectionUrls = collections => dedupeCollections(collections).duplicatesRemoved;

const matchingRecoveryFeeds = (runtime, saved, normalizeFeeds) => {
  const normalizedRuntime = occurrenceRuntimeFeeds(runtime, normalizeFeeds);
  const normalizedSaved = occurrenceRuntimeFeeds(saved, normalizeFeeds);
  return normalizedRuntime !== null && normalizedSaved !== null
    && require('node:util').isDeepStrictEqual(normalizedRuntime, normalizedSaved);
};
/** @param {CurationFileOptions} options @param {import('../domain/photoCuration.js').CurationPayload} payload */
function commitPhotoCuration(options, payload) {
  if (process.env.NODE_ENV === 'test') throw new Error('Curation persistence is disabled in test mode.');
  const { curationPatchRequest, decidePhotoCuration, patchCuratedRows, projectPhotoCuration, confirmCommittedPhotoCuration } = require('../domain/photoCuration.js');
  if (!curationPatchRequest(payload)) throw new Error('Invalid curation precondition or fields.');
  const context = {...options, recovery:payload.patch.isBroken === false};
  const curationGeneration = getMutationGeneration();
  const {snapshot, raw, current, recoverySafe} = readPhotoCuration({...context, url:payload.url});
  if (context.admissionGeneration !== undefined && context.admissionGeneration !== getMutationGeneration()) return {...current,conflict:true};
  if (context.recovery && payload.expected.generation !== current.expected.generation) return {...current,conflict:true};
  if (payload.capability === require('../domain/photoCuration.js').GENERATION_CAPABILITY
    && (!options.batchUndoEnabled || payload.expected.generation !== getMutationGeneration()
      || payload.expected.revision !== current.expected.revision || payload.expected.owners !== current.expected.owners)) return {...current,conflict:true};
  const patchedRuntime = patchCuratedRows(options.collections,payload.url,payload.patch);
  const canReconcile = !context.recovery || matchingRecoveryFeeds(patchedRuntime,snapshot.feeds,options.normalizeFeeds)
    && preservesBroadSnapshot(snapshot,patchedRuntime,options.state);
  const recovered = recoverySafe && !current.editable && canReconcile && confirmCommittedPhotoCuration({...context,url:payload.url,persisted:snapshot.feeds},payload);
  if (curationGeneration !== getMutationGeneration()) return {...current,conflict:true};
  if (recovered) return recovered; // Disk already committed; reconcile the planned memory without rewriting it.
  const decision = decidePhotoCuration(current, snapshot.feeds, payload);
  if (curationGeneration !== getMutationGeneration() || decision === 'conflict') return {...current, conflict:true};
  if (decision === 'confirmed') {
    // A confirmed same-value save is still a newer curator decision.
    invalidateMutationGeneration();
    return current.batchGuard ? {...current,batchGuard:{...current.batchGuard,generation:getMutationGeneration()}} : current;
  }
  const feeds = patchCuratedRows(snapshot.feeds, payload.url, payload.patch);
  try {
    const serialized = serializeWithOpaqueExtensions(raw, snapshot, {...snapshot, feeds}) + '\n';
    if (curationGeneration !== getMutationGeneration()) return {...current,conflict:true};
    writeCollectionsFile(options.jsonPath, serialized, options.fsImpl ?? fs);
  } catch {
    // If rename succeeded but its acknowledgement failed, confirm the exact
    // result immediately before another command can serialize stale runtime.
    if (context.recovery) {
      try {
        const reconciliationGeneration = getMutationGeneration();
        const after = readPhotoCuration({...context,url:payload.url});
        const exact = after.recoverySafe && matchingRecoveryFeeds(patchedRuntime,after.snapshot.feeds,options.normalizeFeeds)
          && preservesBroadSnapshot(after.snapshot,patchedRuntime,options.state)
          && confirmCommittedPhotoCuration({...context,url:payload.url,persisted:after.snapshot.feeds},payload);
        if (exact && reconciliationGeneration === getMutationGeneration()) return exact;
      } catch { /* Unconfirmed means keep the original request; never guess. */ }
    }
    throw new Error('Curation save not confirmed. Retry the identical edit before discarding its original observation.');
  }
  const result = projectPhotoCuration({...context,url:payload.url, collections:patchCuratedRows(options.collections, payload.url, payload.patch), persisted:feeds});
  return context.recovery || !options.batchUndoEnabled || !result.editable ? result : {...result, batchGuard:{
    capability:require('../domain/photoCuration.js').GENERATION_CAPABILITY, generation:getMutationGeneration()
  }};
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
  const occurrenceGeneration = getMutationGeneration();
  const {snapshot, raw, current} = readPhotoCuration({...options, url:payload.url});
  if (options.admissionGeneration !== undefined && options.admissionGeneration !== getMutationGeneration()) return null;
  // The public adapter requires both tokens. This optional owner check keeps
  // legacy internal callers compatible while the public path fails closed.
  if (options.savedExpected && observeOccurrence(snapshot.feeds, payload) !== options.savedExpected) return null;
  const normalized = occurrenceRuntimeFeeds(snapshot.feeds, options.normalizeFeeds);
  if (!normalized) return null;
  if (!current.editable || !require('node:util').isDeepStrictEqual(occurrenceRuntimeFeeds(options.collections, options.normalizeFeeds), normalized)) {
    // Reconcile only the exact original observation and requested result.
    const original = projectPhotoCuration({...options, url:payload.url, persisted:options.collections});
    const planned = original.editable ? planOccurrenceCuration(options.collections, payload) : null;
    return planned && require('node:util').isDeepStrictEqual(occurrenceRuntimeFeeds(planned, options.normalizeFeeds), normalized)
      && occurrenceGeneration === getMutationGeneration() ? planned : null;
  }
  const planned = planOccurrenceCuration(options.collections, payload);
  const row = snapshot.feeds[payload.pool]?.[payload.index];
  if (!planned || !row || row.url !== payload.url || occurrenceGeneration !== getMutationGeneration()) return null;
  const unchanged = require('node:util').isDeepStrictEqual(planned, options.collections);
  if (occurrenceGeneration !== getMutationGeneration()) return null;
  if (unchanged) return planned;
  const feeds = {...snapshot.feeds, [payload.pool]:snapshot.feeds[payload.pool]
    .map((item,index) => index === payload.index ? {...item,...payload.patch} : item)};
  try {
    const serialized = serializeWithOpaqueExtensions(raw, snapshot, {...snapshot, feeds}) + '\n';
    if (occurrenceGeneration !== getMutationGeneration()) return null;
    writeCollectionsFile(options.jsonPath, serialized, options.fsImpl ?? fs);
  } catch { throw new Error('Occurrence curation save not confirmed. Reload and review before another edit.'); }
  return planned;
}


/** Validate the complete local owner against the trusted parser tree. Duplicate
 * identity-path keys are ambiguous even when JSON.parse chooses a last value. */
function localAssignmentTree(text, tree, feeds, target) {
  const properties = node => {
    if (node?.type !== 'object' || !Array.isArray(node.children)) return null;
    const entries = node.children.map(property => {
      const [key, value] = property.children ?? [];
      if (property.type !== 'property' || property.children?.length !== 2 || key?.type !== 'string'
        || typeof key.value !== 'string' || !Number.isSafeInteger(key.offset) || !Number.isSafeInteger(key.length)
        || key.offset < 0 || key.length < 2 || key.offset + key.length > text.length) return null;
      try { if (JSON.parse(text.slice(key.offset,key.offset + key.length)) !== key.value) return null; }
      catch { return null; }
      return {name:key.value, key, value, property};
    });
    return entries.every(Boolean) ? entries : null;
  };
  const root=properties(tree), feedEntries=root?.filter(entry=>entry.name==='feeds');
  if (!feedEntries || feedEntries.length !== 1) return null;
  const pools=properties(feedEntries[0].value);
  if (!pools || pools.length !== Object.keys(feeds).length
    || new Set(pools.map(pool=>pool.name)).size !== pools.length) return null;
  const seen=new Set(); let targetNode=null, targetIdProperty=null;
  for (const pool of pools) {
    const rows=feeds[pool.name], nodes=pool.value?.children;
    if (!Object.hasOwn(feeds,pool.name) || !Array.isArray(rows) || pool.value?.type !== 'array'
      || !Array.isArray(nodes) || nodes.length !== rows.length) return null;
    for (const [index,row] of rows.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
      const entries=properties(nodes[index]);
      if (!entries) return null;
      const urls=entries.filter(entry=>entry.name==='url'), ids=entries.filter(entry=>entry.name==='localReferenceId');
      if (urls.length !== 1 || ids.length > 1 || typeof row.url !== 'string' || !row.url.trim()) return null;
      for (const entry of [...urls,...ids]) {
        const value=entry.value;
        if (!Number.isSafeInteger(value?.offset) || !Number.isSafeInteger(value?.length)
          || value.offset < 0 || value.length < 1 || value.offset + value.length > text.length) return null;
        try { if (JSON.parse(text.slice(value.offset,value.offset + value.length)) !== row[entry.name]) return null; }
        catch { return null; }
      }
      if (ids.length) {
        const id=row.localReferenceId;
        if (!require('../domain/manualFeedIdentity.js').isManualReference({source:'local',id}) || seen.has(id)) return null;
        seen.add(id);
      }
      if (target && pool.name===target.pool && index===target.index && row.url===target.url) {
        targetNode=nodes[index]; targetIdProperty=ids[0] ?? null;
      }
    }
  }
  return target ? (targetNode ? {targetNode,targetIdProperty} : null) : {targetNode:null,targetIdProperty:null};
}

/** Check raw identity-bearing collection paths before an automatic crawl save.
 * No source or feed is changed; invalid UTF-8 and duplicate identities refuse. */
function isValidLocalReferenceTree(raw, feeds) {
  if (!Buffer.isBuffer(raw)) return false;
  try {
    const text=new TextDecoder('utf-8',{fatal:true}).decode(raw), errors=[];
    const tree=parseTree(text,errors,{disallowComments:true,allowTrailingComma:false});
    return errors.length===0 && Boolean(localAssignmentTree(text,tree,feeds,null));
  } catch { return false; }
}

/** Synthetic-first reference owner. The caller must hold managed writer custody
 * and provide complete, current external and saved-reference inventories. */
function assignLocalReference(options, request) {
  if (process.env.NODE_ENV === 'test') throw new Error('Reference persistence is disabled in test mode.');
  const record=value=>Boolean(value && typeof value==='object' && !Array.isArray(value));
  const plainRecord=value=>record(value) && Object.getPrototypeOf(value)===Object.prototype
    && Reflect.ownKeys(value).every(key=>typeof key==='string' && Object.getOwnPropertyDescriptor(value,key)?.enumerable
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),'value'));
  const denseArray=value=>Array.isArray(value) && Object.getPrototypeOf(value)===Array.prototype
    && Reflect.ownKeys(value).length===value.length+1
    && Object.keys(value).length===value.length && Reflect.ownKeys(value).every(key=>key==='length'
      || typeof key==='string' && /^(0|[1-9][0-9]*)$/.test(key) && Number(key)<value.length
        && Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),'value'));
  const {isManualFeedId,isManualReference}=require('../domain/manualFeedIdentity.js');
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  if (!record(options) || !record(request) || Object.keys(request).some(key=>!['url','pool','index','id','expected','savedExpected'].includes(key))
    || typeof request.url!=='string' || !request.url.trim() || request.url.length>8192
    || typeof request.pool!=='string' || !request.pool || request.pool.length>1024
    || !Number.isSafeInteger(request.index) || request.index<0 || !isManualFeedId(request.id)
    || ![request.expected,request.savedExpected].every(value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value))
    || !plainRecord(options.collections) || Object.values(options.collections).some(rows=>!denseArray(rows)
      || rows.some(row=>!plainRecord(row)))
    || options.externalSourcesComplete!==true || options.googleProxy!==false || !plainRecord(options.externalCollections)
    || Object.values(options.externalCollections).some(rows=>!denseArray(rows)
      || rows.some(row=>!plainRecord(row) || typeof row.url!=='string' || !row.url.trim()))
    || !record(options.referenceInventory) || options.referenceInventory.status!=='available'
    || options.referenceInventory.complete!==true || !denseArray(options.referenceInventory.ids)
    || options.referenceInventory.ids.length>40000
    || options.referenceInventory.ids.some(id=>!isManualReference({source:'local',id}) || id===request.id)) return null;
  try { if (require('../services/googlePhotosCache.js').getGooglePhotoMediaItemId(request.url)) return null; }
  catch { return null; }
  const assignmentGeneration = getMutationGeneration();
  const {snapshot,raw,current}=readPhotoCuration({...options,url:request.url});
  if (!Buffer.isBuffer(raw)) return null;
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(raw); }
  catch { throw new Error('Saved collection encoding is invalid. No assignment applied.'); }
  const errors=[], tree=parseTree(text,errors,{disallowComments:true,allowTrailingComma:false});
  if (errors.length) return null;
  const shape=localAssignmentTree(text,tree,snapshot.feeds,request);
  if (!shape || !record(options.collections)) return null;
  const runtimeIds=new Set();
  for (const rows of Object.values(options.collections)) {
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
      if (!record(row) || typeof row.url!=='string' || !row.url.trim()) return null;
      if (row.localReferenceId !== undefined) {
        if (!isManualReference({source:'local',id:row.localReferenceId}) || runtimeIds.has(row.localReferenceId)) return null;
        runtimeIds.add(row.localReferenceId);
      }
    }
  }
  const savedRow=snapshot.feeds[request.pool]?.[request.index], runtimeRow=options.collections[request.pool]?.[request.index];
  if (!record(savedRow) || !record(runtimeRow) || runtimeRow.url!==request.url) return null;
  const savedId=savedRow.localReferenceId, runtimeId=runtimeRow.localReferenceId;
  if ((savedId!==undefined && savedId!==request.id) || (runtimeId!==undefined && runtimeId!==request.id)
    || (savedId===undefined && runtimeId!==undefined)) return null;
  // A dangling link still reserves its local ID, even if its photo is absent.
  if (savedId === undefined) {
    try {
      const privateSnapshot = readPrivatePhotoLinkSnapshot(raw);
      const links = require('../domain/photoLinks.js').readPhotoLinks(privateSnapshot.privateObservationLinks);
      if (Object.hasOwn(privateSnapshot, PHOTO_LINK_OWNER) && links.revision === null
        || links.links.some(link => link.local.id === request.id)) return null;
    } catch { return null; }
  }
  // A pre-existing ID anywhere else must not be adopted as this occurrence.
  if ((savedId===undefined && Object.values(snapshot.feeds).some(rows=>rows.some(row=>row.localReferenceId===request.id)))
    || (runtimeId===undefined && runtimeIds.has(request.id))) return null;
  const withoutProposedId = feeds => {
    const row=feeds[request.pool][request.index];
    if (row.localReferenceId!==request.id) return feeds;
    const original={...row}; delete original.localReferenceId;
    return {...feeds,[request.pool]:feeds[request.pool].map((item,index)=>index===request.index ? original : item)};
  };
  const runtimeBefore=withoutProposedId(options.collections), savedBefore=withoutProposedId(snapshot.feeds);
  let savedOriginal=text;
  const insertion=`,"localReferenceId": ${JSON.stringify(request.id)}`;
  if (savedId!==undefined) {
    const offset=shape.targetIdProperty?.key.offset-1;
    if (!Number.isSafeInteger(offset) || offset<0 || text.slice(offset,offset+insertion.length)!==insertion) return null;
    savedOriginal=text.slice(0,offset)+text.slice(offset+insertion.length);
  }
  const normalize=options.normalizeFeeds;
  const runtimeNormalized=occurrenceRuntimeFeeds(runtimeBefore,normalize), savedNormalized=occurrenceRuntimeFeeds(savedBefore,normalize);
  if (!runtimeNormalized || !savedNormalized || observeOccurrence(runtimeBefore,request)!==request.expected
    || observeSavedDocument(Buffer.from(savedOriginal,'utf8'))!==request.savedExpected
    || !require('node:util').isDeepStrictEqual(runtimeNormalized,savedNormalized)) return null;
  if (!current.editable) {
    // ponytail: reconcile only the exact saved assignment, with all original admission checks.
    if (savedId!==request.id || runtimeId!==undefined) return null;
    const originalFs=Object.create(options.fsImpl ?? fs);
    originalFs.readFileSync=()=>Buffer.from(savedOriginal,'utf8');
    let before;
    try { before=readPhotoCuration({...options,url:request.url,collections:runtimeBefore,fsImpl:originalFs}).current; }
    catch { return null; }
    if (!before.editable) return null;
  }
  const collections={...runtimeBefore,[request.pool]:runtimeBefore[request.pool].map((row,index)=>
    index===request.index ? {...row,localReferenceId:request.id} : row)};
  // A synchronous callback may have published a newer in-process snapshot.
  if (assignmentGeneration !== getMutationGeneration()) return null;
  if (savedId!==undefined) return {status:'confirmed',collections};
  const {modify,applyEdits}=require('jsonc-parser');
  if (typeof modify!=='function' || typeof applyEdits!=='function') throw new Error('Reference serializer unavailable.');
  const edits=modify(text,['feeds',request.pool,request.index,'localReferenceId'],request.id,{});
  const edit=Array.isArray(edits) && edits.length===1 ? edits[0] : null;
  if (!edit || !Number.isSafeInteger(edit.offset) || edit.length!==0 || edit.content!==insertion
    || !Number.isSafeInteger(shape.targetNode.offset) || !Number.isSafeInteger(shape.targetNode.length)
    || shape.targetNode.offset<0 || shape.targetNode.length<2 || shape.targetNode.offset+shape.targetNode.length>text.length
    || edit.offset<=shape.targetNode.offset || edit.offset>=shape.targetNode.offset+shape.targetNode.length) {
    throw new Error('Reference assignment could not be safely serialized.');
  }
  const updated=applyEdits(text,edits);
  if (updated.slice(0,edit.offset)!==text.slice(0,edit.offset)
    || updated.slice(edit.offset+insertion.length)!==text.slice(edit.offset)) throw new Error('Reference assignment could not be safely serialized.');
  const expected={...snapshot,feeds:{...snapshot.feeds,[request.pool]:snapshot.feeds[request.pool].map((row,index)=>
    index===request.index ? {...row,localReferenceId:request.id} : row)}};
  try { if (!require('node:util').isDeepStrictEqual(JSON.parse(updated),expected)) throw new Error('Mismatch'); }
  catch { throw new Error('Reference assignment could not be safely serialized.'); }
  try { writeCollectionsFile(options.jsonPath,updated,options.fsImpl ?? fs); }
  catch { throw Object.assign(new Error('Reference assignment not confirmed. Reload and review.'), {code:LOCAL_REFERENCE_WRITE_UNCONFIRMED}); }
  return {status:'assigned',collections};
}


/** Prepare one local occurrence for a manual feed. Duplicates require an
 * explicit current row and raw-document observation. The caller owns the
 * process writer lock and supplies the complete external owner observation
 * plus the SQLite inventory callback. No feed is created.
 * @param {any} options @param {{url:string,pool:string,occurrence?:{index:number,expected:string,savedExpected:string,rawExpected:string}}} selection */
function prepareLocalReference(options, selection) {
  const { isDeepStrictEqual } = require('node:util');
  const { randomUUID } = require('node:crypto');
  const { isManualFeedId, resolveManualMembers } = require('../domain/manualFeedIdentity.js');
  const { observeOccurrence, observeSavedDocument } = require('../domain/occurrenceCuration.js');
  const occurrence=selection?.occurrence;
  if (!selection || typeof selection.url !== 'string' || !selection.url.trim()
    || selection.url.length > 8192 || typeof selection.pool !== 'string' || !selection.pool
    || selection.pool.length > 1024 || Object.keys(selection).some(key => !['url','pool','occurrence'].includes(key))
    || (options?.existingOnly === true && occurrence !== undefined)
    || (occurrence !== undefined && (!occurrence || typeof occurrence !== 'object' || Array.isArray(occurrence)
      || Object.keys(occurrence).some(key => !['index','expected','savedExpected','rawExpected'].includes(key))
      || !Number.isSafeInteger(occurrence.index) || occurrence.index < 0
      || ![occurrence.expected,occurrence.savedExpected,occurrence.rawExpected]
        .every(value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value))))
    || options?.externalSourcesComplete !== true || typeof options.withLocalReferenceInventory !== 'function') return null;
  return options.withLocalReferenceInventory(referenceInventory => {
    const preparationGeneration = getMutationGeneration();
    const {snapshot, raw, current} = readPhotoCuration({...options, url:selection.url});
    if (!current.editable || !Buffer.isBuffer(raw)) return null;
    const matches = Object.entries(snapshot.feeds).flatMap(([pool,rows]) =>
      rows.flatMap((row,index) => row?.url === selection.url ? [{pool,index}] : []));
    const selected = occurrence === undefined
      ? (matches.length === 1 && matches[0].pool === selection.pool ? matches[0] : null)
      : matches.find(row => row.pool === selection.pool && row.index === occurrence.index);
    if (!selected) return null;
    const {pool,index} = selected, row = snapshot.feeds[pool][index], target = {url:selection.url,pool,index};
    const saved = occurrenceRuntimeFeeds(snapshot.feeds, options.normalizeFeeds);
    const runtime = occurrenceRuntimeFeeds(options.collections, options.normalizeFeeds);
    if (!saved || !runtime || !isDeepStrictEqual(saved,runtime)) return null;
    if (occurrence !== undefined && (!isValidLocalReferenceTree(raw,snapshot.feeds)
      || observeOccurrence(options.collections,target) !== occurrence.expected
      || observeOccurrence(snapshot.feeds,target) !== occurrence.savedExpected
      || observeSavedDocument(raw) !== occurrence.rawExpected)) return null;
    if (preparationGeneration !== getMutationGeneration()) return null;
    // ponytail: an existing, unique ID can be reused after an interrupted flow.
    if (row.localReferenceId !== undefined) {
      const id = row.localReferenceId;
      const members = resolveManualMembers([{source:'local',id}], {local:{status:'available',collections:options.collections}});
      return isManualFeedId(id) && members[0]?.status === 'resolved'
        && members[0].observation.pool === pool && members[0].observation.position === index
        && preparationGeneration === getMutationGeneration()
        ? {status:'confirmed',reference:{source:'local',id},collections:options.collections} : null;
    }
    // ponytail: removal observes existing identity; it must never assign one.
    if (options.existingOnly === true) return null;
    const request = {...target,id:randomUUID(),expected:observeOccurrence(options.collections,target),
      savedExpected:observeSavedDocument(raw)};
    let result;
    try { result = assignLocalReference({...options,referenceInventory},request); }
    catch (firstError) {
      // The same observation and ID may reconcile a rename whose acknowledgement was lost.
      try { result = assignLocalReference({...options,referenceInventory},request); }
      catch (secondError) {
        if (isUnconfirmedReferenceWrite(firstError) || isUnconfirmedReferenceWrite(secondError)) {
          return {status:'unconfirmed'};
        }
        throw secondError;
      }
      if (!result && isUnconfirmedReferenceWrite(firstError)) return {status:'unconfirmed'};
    }
    return result ? {...result,reference:{source:'local',id:request.id}} : null;
  });
}

// Read and validate the existing collection owner once for either private projection.
/** @param {{jsonPath:string,includePrivateComments:boolean,fsImpl?:typeof fs}} options */
function readLocalPoolExportParts({jsonPath,includePrivateComments,fsImpl=fs}) {
  if (typeof includePrivateComments !== 'boolean') throw new Error('Invalid choice.');
  const bytes = readBoundedRegularFile(jsonPath,{fsImpl,maxBytes:8 * 1024 * 1024});
  if (bytes === null) throw new Error('Missing collection.');
  const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  /** @type {import('jsonc-parser').ParseError[]} */ const errors=[];
  const root = parseTree(text,errors,{disallowComments:true,allowTrailingComma:false});
  if (errors.length || root?.type !== 'object' || !Array.isArray(root.children)) throw new Error('Invalid collection.');
  const properties = root.children.filter(item => item.type === 'property' && item.children?.length === 2);
  if (properties.length !== root.children.length) throw new Error('Invalid collection.');
  /** @param {string} key */
  const matching = key => properties.filter(item => item.children?.[0]?.value === key);
  const feeds = matching('feeds'), notes = matching('privatePhotoComments');
  const feedValue = feeds[0]?.children?.[1], noteValue = notes[0]?.children?.[1];
  if (feeds.length !== 1 || feedValue?.type !== 'object' || (includePrivateComments && notes.length > 1)) throw new Error('Ambiguous collection.');
  /** @param {import('jsonc-parser').Node} node */
  const source = node => text.slice(node.offset,node.offset+node.length);
  let noteDocument=readPhotoComments(undefined);
  if (includePrivateComments && noteValue) {
    /** @param {import('jsonc-parser').Node} node @returns {boolean} */
    const hasDuplicateKeys = node => {
      const children=node.children ?? [];
      const keys=node.type === 'object' ? children.map(property => property.children?.[0]?.value) : [];
      return new Set(keys).size !== keys.length || children.some(hasDuplicateKeys);
    };
    if (hasDuplicateKeys(noteValue)) throw new Error('Ambiguous private notes.');
    noteDocument=readPhotoComments(JSON.parse(source(noteValue)));
  }
  return {source,feedValue,noteValue,noteDocument};
}

/** Read only the saved local pools, preserving source spelling and excluding
 * unrelated settings. Separate private notes require an explicit choice.
 * This is a partial export, not a complete backup or an import contract.
 * @param {{jsonPath:string,includePrivateComments:boolean,fsImpl?:typeof fs}} options
 * @returns {string}
 */
function exportLocalPoolMetadata(options) {
  try {
    const {source,feedValue,noteValue}=readLocalPoolExportParts(options);
    return '{"format":"lumina-local-pools-v1","feeds":'+source(feedValue)
      +(options.includePrivateComments && noteValue ? ',"privatePhotoComments":'+source(noteValue) : '')+'}\n';
  } catch { throw new Error('Local pool export unavailable.'); }
}

/** A deliberate private review returns notes only, never pool metadata.
 * @param {{jsonPath:string,fsImpl?:typeof fs}} options @returns {string}
 */
function exportPrivatePhotoNotes(options) {
  try {
    const {noteDocument}=readLocalPoolExportParts({...options,includePrivateComments:true});
    return JSON.stringify({format:'lumina-private-photo-notes-v1',entries:noteDocument.entries})+'\n';
  } catch { throw new Error('Private photo notes unavailable.'); }
}

module.exports = {
  exportLocalPoolMetadata,
  exportPrivatePhotoNotes,
  readPrivateCommentSnapshot,
  readPrivatePhotoLinkSnapshot,
  readPhotoCuration,
  isValidLocalReferenceTree,
  isSafeCrawlSnapshot,
  hasDuplicateCollectionUrls,
  commitPhotoCuration,
  commitOccurrenceCuration,
  occurrenceRuntimeFeeds,
  buildPersistedSnapshot,
  writeCollectionsFile,
  serializeWithOpaqueExtensions,
  serializePhotoLinks,
  assignLocalReference,
  prepareLocalReference,
  createInitialCollectionsSnapshot,
  loadCollectionsSnapshot,
  normalizePersistedSnapshot,
  saveCollectionsSnapshot
};
