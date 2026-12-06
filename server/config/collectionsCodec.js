// @ts-check

const fs = require('fs');
const { parseTree } = require('jsonc-parser');
if (typeof parseTree !== 'function') throw new Error('Collection JSON parser unavailable.');
const { writeAtomicFile: writeCollectionsFile } = require('./atomicFile.js');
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

// Keys owned by buildPersistedSnapshot; everything else belongs to another owner.
// Keep this list aligned with the fully populated snapshot contract test.
const managedSnapshotKeys = new Set(['unratedPlaybackWeight', 'lastUpdated', 'lastFeedUpdated', 'feeds',
  'widgets', 'searchKeywords', 'feedConfigs', 'poolPolicies', 'locationSettings', 'visionConfig',
  'scaleMode', 'splitPortrait', 'splitCropPercent', 'excludedKeywords']);

const isOwnedSnapshotKey = key => managedSnapshotKeys.has(key) || key === 'privatePhotoComments';

// ponytail: all collection writers share the existing opaque-extension boundary.
function serializeWithOpaqueExtensions(currentBytes, current, next) {
  let currentText = null;
  try { if (currentBytes !== null) currentText = new TextDecoder('utf-8', {fatal:true}).decode(currentBytes); }
  catch { throw new Error('Cannot safely preserve collection fields.'); }
  const unownedKeys = Object.keys(current).filter(key => !isOwnedSnapshotKey(key));
  let unownedMembers = [];
  if (unownedKeys.length) {
    const errors = [];
    const tree = parseTree(currentText, errors, {disallowComments:true,allowTrailingComma:false});
    if (errors.length || tree?.type !== 'object' || !Array.isArray(tree.children)) throw new Error('Cannot safely preserve unknown collection fields.');
    const members = tree.children.filter(property => property.type === 'property' && property.children?.length === 2);
    if (members.length !== tree.children.length) throw new Error('Cannot safely preserve unknown collection fields.');
    const unowned = members.filter(property => !isOwnedSnapshotKey(property.children[0].value));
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

function saveCollectionsSnapshot({ jsonPath, collections, state, lastFeedUpdated, rejectDuplicateUrls = false, previousCollections }) {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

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
  // ponytail: preserve the existing comment-owner semantics without parsing
  // an AST on ordinary saves. Truly unowned fields require original source
  // ranges: JSON.parse would round large numbers and collapse duplicate keys.
  const privateMetadata = Object.hasOwn(current, 'privatePhotoComments')
    ? { privatePhotoComments: current.privatePhotoComments } : {};
  const next = { ...buildPersistedSnapshot(collections, stateWithFeedTimestamp(state, persistedFeedTimestamp)), ...privateMetadata };
  const serialized = serializeWithOpaqueExtensions(currentBytes, current, next);
  writeCollectionsFile(jsonPath, serialized, fs);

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
  let snapshot, raw;
  try { raw = fsImpl.readFileSync(jsonPath); snapshot = JSON.parse(raw.toString('utf8')); }
  catch { throw new Error('Saved curation could not be read. No edit applied.'); }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || !snapshot.feeds || typeof snapshot.feeds !== 'object' || Array.isArray(snapshot.feeds)
    || !Object.values(snapshot.feeds).every(Array.isArray)) throw new Error('Saved collections unavailable.');
  return {snapshot, raw, current:projectPhotoCuration({url, collections, persisted:snapshot.feeds, externalCollections, googleProxy})};
}
/** @param {CurationFileOptions} options @param {import('../domain/photoCuration.js').CurationPayload} payload */
function commitPhotoCuration(options, payload) {
  if (process.env.NODE_ENV === 'test') throw new Error('Curation persistence is disabled in test mode.');
  const { curationPatchRequest, decidePhotoCuration, patchCuratedRows, projectPhotoCuration, confirmCommittedPhotoCuration } = require('../domain/photoCuration.js');
  if (!curationPatchRequest(payload)) throw new Error('Invalid curation precondition or fields.');
  const {snapshot, raw, current} = readPhotoCuration({...options, url:payload.url});
  const recovered = !current.editable && confirmCommittedPhotoCuration({...options,url:payload.url,persisted:snapshot.feeds},payload);
  if (recovered) return recovered; // Disk already committed; reconcile the planned memory without rewriting it.
  const decision = decidePhotoCuration(current, snapshot.feeds, payload);
  if (decision === 'conflict') return {...current, conflict:true};
  if (decision === 'confirmed') return current;
  const feeds = patchCuratedRows(snapshot.feeds, payload.url, payload.patch);
  try { writeCollectionsFile(options.jsonPath, serializeWithOpaqueExtensions(raw, snapshot, {...snapshot, feeds}) + '\n', options.fsImpl ?? fs); }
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
  const {snapshot, raw, current} = readPhotoCuration({...options, url:payload.url});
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
  try { writeCollectionsFile(options.jsonPath, serializeWithOpaqueExtensions(raw, snapshot, {...snapshot, feeds}) + '\n', options.fsImpl ?? fs); }
  catch { throw new Error('Occurrence curation save not confirmed. Reload and review before another edit.'); }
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
      if (pool.name===target.pool && index===target.index && row.url===target.url) {
        targetNode=nodes[index]; targetIdProperty=ids[0] ?? null;
      }
    }
  }
  return targetNode ? {targetNode,targetIdProperty} : null;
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
  const {snapshot,raw,current}=readPhotoCuration({...options,url:request.url});
  if (!current.editable || !Buffer.isBuffer(raw)) return null;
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
  const collections={...runtimeBefore,[request.pool]:runtimeBefore[request.pool].map((row,index)=>
    index===request.index ? {...row,localReferenceId:request.id} : row)};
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
  catch { throw new Error('Reference assignment not confirmed. Reload and review.'); }
  return {status:'assigned',collections};
}


/** Prepare one explicitly selected, unique local occurrence for a manual feed.
 * The caller owns the process writer lock and supplies the complete external
 * owner observation plus the SQLite inventory callback. No feed is created.
 * @param {any} options @param {{url:string,pool:string}} selection */
function prepareLocalReference(options, selection) {
  const { isDeepStrictEqual } = require('node:util');
  const { randomUUID } = require('node:crypto');
  const { isManualFeedId, resolveManualMembers } = require('../domain/manualFeedIdentity.js');
  const { observeOccurrence, observeSavedDocument } = require('../domain/occurrenceCuration.js');
  if (!selection || typeof selection.url !== 'string' || !selection.url.trim()
    || selection.url.length > 8192 || typeof selection.pool !== 'string' || !selection.pool
    || selection.pool.length > 1024 || Object.keys(selection).some(key => !['url','pool'].includes(key))
    || options?.externalSourcesComplete !== true || typeof options.withLocalReferenceInventory !== 'function') return null;
  return options.withLocalReferenceInventory(referenceInventory => {
    const {snapshot, raw, current} = readPhotoCuration({...options, url:selection.url});
    if (!current.editable || !Buffer.isBuffer(raw)) return null;
    const matches = Object.entries(snapshot.feeds).flatMap(([pool,rows]) =>
      rows.flatMap((row,index) => row?.url === selection.url ? [{pool,index}] : []));
    if (matches.length !== 1 || matches[0].pool !== selection.pool) return null;
    const {pool,index} = matches[0], row = snapshot.feeds[pool][index];
    const saved = occurrenceRuntimeFeeds(snapshot.feeds, options.normalizeFeeds);
    const runtime = occurrenceRuntimeFeeds(options.collections, options.normalizeFeeds);
    if (!saved || !runtime || !isDeepStrictEqual(saved,runtime)) return null;
    // ponytail: an existing, unique ID can be reused after an interrupted flow.
    if (row.localReferenceId !== undefined) {
      const id = row.localReferenceId;
      const members = resolveManualMembers([{source:'local',id}], {local:{status:'available',collections:options.collections}});
      return isManualFeedId(id) && members[0]?.status === 'resolved'
        && members[0].observation.pool === pool && members[0].observation.position === index
        ? {status:'confirmed',reference:{source:'local',id},collections:options.collections} : null;
    }
    // ponytail: removal observes existing identity; it must never assign one.
    if (options.existingOnly === true) return null;
    const target = {url:selection.url,pool,index};
    const request = {...target,id:randomUUID(),expected:observeOccurrence(options.collections,target),
      savedExpected:observeSavedDocument(raw)};
    let result;
    try { result = assignLocalReference({...options,referenceInventory},request); }
    catch {
      // The same observation and ID may reconcile a rename whose acknowledgement was lost.
      result = assignLocalReference({...options,referenceInventory},request);
    }
    return result ? {...result,reference:{source:'local',id:request.id}} : null;
  });
}

module.exports = {
  readPhotoCuration,
  commitPhotoCuration,
  commitOccurrenceCuration,
  occurrenceRuntimeFeeds,
  buildPersistedSnapshot,
  writeCollectionsFile,
  serializeWithOpaqueExtensions,
  assignLocalReference,
  prepareLocalReference,
  createInitialCollectionsSnapshot,
  loadCollectionsSnapshot,
  normalizePersistedSnapshot,
  saveCollectionsSnapshot
};
