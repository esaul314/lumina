// @ts-check

const { normalizeUnratedPlaybackWeight } = require('../utils/photoPolicy.js');
const { normalizeReliablePhotoAddedAt } = require('./photoTimestamps.js');
const { GOOGLE_SOURCE_UNDO } = require('./googleSourceReview.js');

/**
 * @typedef {import('./types').CollectionsState} CollectionsState
 * @typedef {import('./types').DomainState} DomainState
 * @typedef {import('./types').CurrentFrame} CurrentFrame
 * @typedef {import('./types').FeedPhoto} FeedPhoto
 */

/**
 * The legacy flat state is the compatibility shape owned by the current
 * runtime. Its source-specific records remain open while the domain snapshot
 * projection owns the stable fields needed by the reducer.
 *
 * @typedef {Record<string, unknown> & {
 *   currentCategory: string | string[],
 *   theme: unknown,
 *   scaleMode: unknown,
 *   splitPortrait: unknown,
 *   splitCropPercent: unknown,
 *   widgets: Record<string, boolean>,
 *   inactivityTimeout: unknown,
 *   slideshowInterval: unknown,
 *   alignTimeOfDay: unknown,
 *   alignWeather: unknown,
 *   allowOpenAiFallback: unknown,
 *   nightPercentage: unknown,
 *   unratedPlaybackWeight?: unknown,
 *   searchKeywords: Record<string, unknown>,
 *   feedConfigs: Record<string, unknown>,
 *   poolPolicies: Record<string, unknown>,
 *   excludedKeywords: string[],
 *   autoLocation: boolean,
 *   manualLocation: Record<string, unknown>,
 *   visionConfig?: Record<string, unknown>,
 *   screensaverActive: boolean,
 *   hasUseApiToken: boolean,
 *   hasTumblrApiKey?: boolean,
 *   photosList: FeedPhoto[],
 *   activePhoto?: FeedPhoto | null,
 *   activeSecondPhoto?: FeedPhoto | null,
 *   splitSeed?: number,
 *   lastDirection?: 'next' | 'prev',
 *   poolSequenceCursors?: Record<string, number>
 * }} LegacyState
 */

/**
 * Runtime-only values supplied while rebuilding a domain snapshot.
 *
 * @typedef {object} RuntimeOverrides
 * @property {boolean} [browserRunning]
 * @property {boolean} [manualOverride]
 * @property {boolean} [collectionLoadFailed]
 * @property {boolean} [collectionWriteUncertain]
 * @property {Record<string, unknown>} [weather]
 * @property {CollectionsState} [externalCollections]
 */

/**
 * Internal snapshot shared by the domain projection and legacy runtime.
 * It retains library and configuration data; it is not a wire contract.
 * Playback keeps the raw active URL; frame lookup uses strict equality and
 * returns selected row aliases. This projection is not URL validation.
 *
 * @typedef {DomainState['config'] & DomainState['runtime'] & {
 *   currentCategory: string,
 *   photosList: FeedPhoto[],
 *   activePhoto: FeedPhoto | null,
 *   activeSecondPhoto: FeedPhoto | null,
 *   currentFrame: CurrentFrame,
 *   config: DomainState['config'],
 *   runtime: DomainState['runtime'],
 *   library: DomainState['library'],
 *   playback: DomainState['playback']
 * }} Snapshot
 */

const { deriveCurrentFrame, normalizeCategorySelection } = require('./selectors.js');
const { normalizeKeywordEntries } = require('../utils/keywordSpecs.js');

function cloneCollections(collections) {
  return Object.fromEntries(
    Object.entries(collections || {}).map(([category, photos]) => [
      category,
      (photos || []).map((photo) => photo ? { ...photo, category: photo.category || category } : photo)
    ])
  );
}

function clonePhotosList(photosList) {
  return (photosList || []).map((photo) => ({ ...photo }));
}

function cloneSearchKeywords(searchKeywords = {}) {
  return Object.fromEntries(
    Object.entries(searchKeywords).map(([category, keywords]) => [
      category,
      normalizeKeywordEntries(keywords)
    ])
  );
}

/**
 * Decode the mutable legacy state into an immutable domain-state projection.
 * A truthy active-photo URL retains its value/alias; falsy values become null.
 *
 * @param {LegacyState} legacyState
 * @param {CollectionsState} collections
 * @param {RuntimeOverrides} [runtimeOverrides={}]
 * @returns {DomainState}
 */
function buildDomainState(legacyState, collections, runtimeOverrides = {}) {
  const nextCollections = cloneCollections(collections);
  // ponytail: already-projected external owners participate in selection,
  // but are never copied into the mutable local collection owner.
  const availableCategories = [...Object.keys(nextCollections), ...Object.keys(runtimeOverrides.externalCollections || {})];
  const selectedCategories = normalizeCategorySelection(
    legacyState.currentCategory,
    availableCategories,
    availableCategories[0] || 'Scenic Nature'
  );

  return {
    config: {
      theme: legacyState.theme,
      scaleMode: legacyState.scaleMode,
      splitPortrait: Boolean(legacyState.splitPortrait),
      splitCropPercent: legacyState.splitCropPercent ?? 50,
      widgets: { ...(legacyState.widgets || {}) },
      inactivityTimeout: legacyState.inactivityTimeout,
      slideshowInterval: legacyState.slideshowInterval,
      alignTimeOfDay: Boolean(legacyState.alignTimeOfDay),
      alignWeather: Boolean(legacyState.alignWeather),
      allowOpenAiFallback: Boolean(legacyState.allowOpenAiFallback),
      nightPercentage: legacyState.nightPercentage ?? 50,
      unratedPlaybackWeight: normalizeUnratedPlaybackWeight(legacyState.unratedPlaybackWeight),
      searchKeywords: cloneSearchKeywords(legacyState.searchKeywords),
      feedConfigs: { ...(legacyState.feedConfigs || {}) },
      poolPolicies: { ...(legacyState.poolPolicies || {}) },
      excludedKeywords: [...(legacyState.excludedKeywords || [])],
      autoLocation: Boolean(legacyState.autoLocation),
      manualLocation: { ...(legacyState.manualLocation || {}) },
      visionConfig: legacyState.visionConfig ? { ...legacyState.visionConfig } : undefined
    },
    runtime: {
      screensaverActive: Boolean(legacyState.screensaverActive),
      hasUseApiToken: Boolean(legacyState.hasUseApiToken),
      hasTumblrApiKey: Boolean(legacyState.hasTumblrApiKey),
      browserRunning: Boolean(runtimeOverrides.browserRunning),
      manualOverride: Boolean(runtimeOverrides.manualOverride),
      collectionLoadFailed: Boolean(runtimeOverrides.collectionLoadFailed),
      collectionWriteUncertain: Boolean(runtimeOverrides.collectionWriteUncertain),
      newsSentiment: { ...(legacyState.newsSentiment || {}) },
      physicalWeather: { ...(legacyState.physicalWeather || {}) },
      weather: runtimeOverrides.weather ? { ...runtimeOverrides.weather } : null
    },
    library: {
      collections: nextCollections,
      externalCollections: cloneCollections(runtimeOverrides.externalCollections || {}),
      photosList: clonePhotosList(legacyState.photosList)
    },
    playback: {
      selectedCategories,
      activePhotoUrl: legacyState.activePhoto?.url || null,
      splitSeed: legacyState.splitSeed || 0,
      lastDirection: legacyState.lastDirection || 'next',
      poolSequenceCursors: { ...(legacyState.poolSequenceCursors || {}) }
    }
  };
}

/**
 * Project a domain state into an internal snapshot without mutating it.
 *
 * @param {DomainState} domainState
 * @returns {Snapshot}
 */
function buildSnapshot(domainState) {
  const currentFrame = deriveCurrentFrame(domainState);
  return {
    ...domainState.config,
    ...domainState.runtime,
    currentCategory: domainState.playback.selectedCategories.join(','),
    photosList: domainState.library.photosList.map((photo) => ({ ...photo })),
    activePhoto: currentFrame.primary,
    activeSecondPhoto: currentFrame.secondary,
    currentFrame,
    config: domainState.config,
    runtime: domainState.runtime,
    library: domainState.library,
    playback: domainState.playback
  };
}

/**
 * Synchronize the mutable collection compatibility store in place.
 *
 * @param {CollectionsState} targetCollections
 * @param {CollectionsState} nextCollections
 * @returns {void}
 */
function replaceCollections(targetCollections, nextCollections) {
  Object.keys(targetCollections).forEach((key) => {
    if (!Object.prototype.hasOwnProperty.call(nextCollections, key)) {
      delete targetCollections[key];
    }
  });

  Object.entries(nextCollections).forEach(([category, photos]) => {
    targetCollections[category] = photos.map((photo) => ({ ...photo, category: photo.category || category }));
  });
}

/**
 * Apply a pure snapshot projection to the legacy runtime shell.
 *
 * @param {LegacyState} legacyState
 * @param {CollectionsState} collections
 * @param {DomainState} domainState
 * @returns {Snapshot}
 */
function applyDomainState(legacyState, collections, domainState) {
  replaceCollections(collections, domainState.library.collections);

  const snapshot = buildSnapshot(domainState);
  const {
    activePhoto,
    activeSecondPhoto,
    currentFrame,
    config,
    runtime,
    library,
    playback,
    ...rest
  } = snapshot;

  // Selection revisions change only when playback identity changes, not metadata refreshes.
  if (legacyState.activePhoto?.url !== activePhoto?.url || legacyState.currentCategory !== rest.currentCategory) {
    legacyState.slideshowRevision = require('node:crypto').randomUUID();
  }
  Object.assign(legacyState, rest);
  legacyState.config = config;
  legacyState.runtime = runtime;
  legacyState.library = library;
  legacyState.playback = playback;
  legacyState.currentFrame = currentFrame;
  legacyState.splitSeed = domainState.playback.splitSeed;
  legacyState.lastDirection = domainState.playback.lastDirection;
  legacyState.poolSequenceCursors = { ...domainState.playback.poolSequenceCursors };
  legacyState.activePhoto = activePhoto;
  legacyState.activeSecondPhoto = activeSecondPhoto;

  return snapshot;
}

/**
 * Rebuild and apply the canonical snapshot while preserving the legacy API.
 *
 * @param {LegacyState} legacyState
 * @param {CollectionsState} collections
 * @param {RuntimeOverrides} [runtimeOverrides={}]
 * @returns {Snapshot}
 */
function syncLegacySnapshot(legacyState, collections, runtimeOverrides = {}) {
  return applyDomainState(legacyState, collections, buildDomainState(legacyState, collections, runtimeOverrides));
}

/** Project known Google provider material out of public photo records.
 * Unknown non-Google metadata is preserved; this is not an access-control boundary.
 * @param {any} photo @returns {any}
 */
function publicPhoto(photo) {
  if (!photo || typeof photo !== 'object' || Array.isArray(photo)) return photo;
  const providerUrl = (value) => {
    if (typeof value !== 'string') return false;
    try {
      const url = value.trim();
      const host = new URL(url.startsWith('//') ? `https:${url}` : url).hostname.toLowerCase().replace(/\.$/, '');
      return host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com');
    } catch { return false; }
  };
  const google = photo.source === 'google_photos'
    || (typeof photo.url === 'string' && photo.url.startsWith('/api/google-photos/media/'))
    || (!photo.source && providerUrl(photo.url))
    || ['googleBaseUrl', 'googlePickerSessionId', 'googleBaseUrlFetchedAt'].some(key => Object.hasOwn(photo, key));
  // ponytail: remove known provider fields only; loopback is the security boundary.
  const omit = (record, keys) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || !keys.some(key => Object.hasOwn(record, key))) return record;
    return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
  };
  const visible = omit(photo, ['googleBaseUrl', 'googlePickerSessionId', 'googleBaseUrlFetchedAt', GOOGLE_SOURCE_UNDO, ...(google ? ['baseUrl'] : []),
    ...(Object.hasOwn(photo, 'addedAt') && !normalizeReliablePhotoAddedAt(photo.addedAt) ? ['addedAt'] : [])]);
  const mediaFile = google ? omit(photo.mediaFile, ['baseUrl']) : photo.mediaFile;
  return mediaFile === photo.mediaFile ? visible : {...visible, mediaFile};
}

/** @param {any} value @param {(value:any)=>any} project @returns {any} */
function mapPublicArray(value, project) {
  if (!Array.isArray(value)) return value;
  const result = value.map(project);
  return result.every((item, index) => item === value[index]) ? value : result;
}

/** @param {any} value @param {Record<string,(value:any)=>any>} fields @returns {any} */
function mapPublicFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const changed = Object.entries(fields).flatMap(([key, project]) => {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return [];
    const next = project(value[key]);
    return next === value[key] ? [] : [[key, next]];
  });
  return changed.length ? { ...value, ...Object.fromEntries(changed) } : value;
}

/** @param {any} value @returns {any} */
const publicPhotos = value => mapPublicArray(value, publicPhoto);

// ponytail: the active deck needs a small wire view, not discovery metadata.
// Full active frames and the separate Gallery projection retain their fields.
// Add a field here when a current deck consumer needs it; unlisted fields are omitted from this list.
/** @param {any} photo @returns {any} */
const publicActiveListPhoto = photo => !photo || typeof photo !== 'object' || Array.isArray(photo) ? photo : ({
  url: photo.url, title: photo.title, author: photo.author, category: photo.category,
  source: photo.source, rating: photo.rating, loved: photo.loved, orientation: photo.orientation,
  width: photo.width, height: photo.height, cropPercent: photo.cropPercent,
  cropPositionY: photo.cropPositionY, preventPairing: photo.preventPairing,
  createTime: photo.createTime, isBroken: photo.isBroken
});
const publicActiveList = value => mapPublicArray(value, publicActiveListPhoto);

/** Only explicitly public settings cross the wire; URLs may contain secrets
 * anywhere, including paths and queries, so expose their presence only.
 * @param {any} value @returns {any}
 */
function publicVisionConfig(value) {
  const config = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const { apiUrl, fallbackUrl, apiKey, fallbackApiKey, model, fallbackModel } = config;
  return { model: '', fallbackModel: '',
    hasModel: typeof model === 'string' && model.length > 0,
    hasFallbackModel: typeof fallbackModel === 'string' && fallbackModel.length > 0,
    hasApiUrl: typeof apiUrl === 'string' && apiUrl.length > 0,
    hasFallbackUrl: typeof fallbackUrl === 'string' && fallbackUrl.length > 0,
    hasApiKey: typeof apiKey === 'string' && apiKey.length > 0,
    hasFallbackApiKey: typeof fallbackApiKey === 'string' && fallbackApiKey.length > 0, secretUpdateMode: 'local-only' };
}

/** Project known fields for the wire without mutating canonical state.
 * Unfiltered fields may pass through; do not place private data there.
 * @param {any} state @returns {any}
 */
function publicSnapshot(state) {
  // ponytail: internal library and flat photo aliases are not wire state.
  const omitted = ['library', 'activePhoto', 'activeSecondPhoto'];
  const visible = state && typeof state === 'object' && !Array.isArray(state) && omitted.some(key => Object.hasOwn(state, key))
    ? Object.fromEntries(Object.entries(state).filter(([key]) => !omitted.includes(key))) : state;
  return mapPublicFields(visible, {
    visionConfig: publicVisionConfig,
    config: value => mapPublicFields(value, { visionConfig: publicVisionConfig }),
    photosList: publicActiveList,
    currentFrame: value => mapPublicFields(value, { primary: publicPhoto, secondary: publicPhoto })
  });
}

module.exports = {
  publicPhoto,
  publicPhotos,
  publicSnapshot,
  applyDomainState,
  buildDomainState,
  buildSnapshot,
  replaceCollections,
  syncLegacySnapshot
};
