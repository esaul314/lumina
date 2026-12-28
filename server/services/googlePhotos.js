const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
// ponytail: limit libvips threads per image; keep no persistent or sharp cache.
sharp.concurrency(1);
sharp.cache(false);
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { readEnvVar, persistEnvVars } = require('../config/env.js');
const { applyPoolPolicy } = require('../domain/poolRetention.js');
const { isManualReference } = require('../domain/manualFeedIdentity.js');
const { GOOGLE_IDENTITY_BASE_VETO, getPossibleGoogleProxyId, googleSourceKey } = require('../domain/googlePhotoProxy.js');
const { GOOGLE_SOURCE_UNDO, REMOVE_REVIEWED_SOURCE_ROW, hasGoogleSourceUndo, sameGoogleSourceObservation, validStoredGoogleSource, associateReviewedGoogleSource, undoReviewedGoogleSource, keepReviewedGoogleSource } = require('../domain/googleSourceReview.js');
const { readBoundedRegularFile } = require('../utils/readBoundedRegularFile.js');
const { visit, createScanner, SyntaxKind, ScanError } = require('jsonc-parser');
const { GENERATION_CAPABILITY, projectGooglePhotoCuration, decideGooglePhotoCuration } = require('../domain/photoCuration.js');
const { getMutationGeneration, invalidateMutationGeneration } = require('../config/atomicFile.js');
const {
  buildCachedMediaItem,
  buildGooglePhotoMetadataPatch,
  buildGooglePhotoProxyUrl,
  extractLegacyBaseUrl,
  dedupeMediaItemsById,
  getGooglePhotoMediaItemId,
  getPickerItemMimeType,
  isUsableCachedMediaItem,
  mergeCachedMediaItemMetadata,
  mergeSyncedMediaItems,
  partitionManualSync,
  ambiguousManualIds,
  normalizeCachedMediaItem
} = require('./googlePhotosCache.js');

const CACHE_PATH = process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH
  || path.join(__dirname, '..', 'config', 'google_photos_cache.json');
const DEFAULT_RENDER_WIDTH = 2560;
const DEFAULT_RENDER_HEIGHT = 1440;
const BASE_URL_TTL_MS = 55 * 60 * 1000;

// Ensure parent directories exist
const configDir = path.dirname(CACHE_PATH);
if (!fs.existsSync(configDir)) {
  fs.mkdirSync(configDir, { recursive: true });
}

const MEDIA_DIR = path.join(configDir, 'google_photos_media');
if (!fs.existsSync(MEDIA_DIR)) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

let credentials = {
  clientId: readEnvVar('GOOGLE_CLIENT_ID'),
  clientSecret: readEnvVar('GOOGLE_CLIENT_SECRET')
};
let tokens = { accessToken: '', refreshToken: readEnvVar('GOOGLE_REFRESH_TOKEN'), expiry: 0 };
let credentialSaveUncertain = false;
let pendingGoogleGrant = null;
let googleProviderRequests = 0;
let googleAuthorizationEpoch = 0;
let pendingRefresh = null;
let exchangeInFlight = false;
// Do not run a stale orphan inventory while an asynchronous publication owns a stage.
let activeExclusiveMediaWrites = 0;

// Share the real-token boundary between authorization and refresh.
/** @param {unknown} value */
const isUsableGoogleAccessToken = value => typeof value === 'string'
  && /^[A-Za-z0-9._~+/-]+=*$/.test(value) && !value.startsWith('MOCK_');
/** @param {unknown} value */
const isBearerTokenType = value => value === undefined
  || (typeof value === 'string' && value.toLowerCase() === 'bearer');

// A media request may outlive the authorization under which it started.
function assertMediaOwner(epoch) {
  if (epoch !== googleAuthorizationEpoch || credentialSaveUncertain || pendingGoogleGrant || exchangeInFlight) {
    throw new Error('Google authorization changed or requires recovery; discard stale media.');
  }
}

function assertPickerOwner(epoch = googleAuthorizationEpoch) {
  if (epoch !== googleAuthorizationEpoch || credentialSaveUncertain || pendingGoogleGrant || exchangeInFlight) {
    throw new Error('Google authorization changed or requires recovery; retry with a fresh Picker selection.');
  }
}

/**
 * Persist a normalized refresh token without changing service token state.
 *
 * Uses String(refreshToken || '').trim(): falsy inputs become empty, while
 * truthy inputs retain native string coercion and its possible hook effects.
 * Empty results and case-sensitive MOCK_ prefixes skip persistence. Other
 * results synchronously submit exactly one GOOGLE_REFRESH_TOKEN patch, even
 * for repeated values or in test mode; no token validation occurs here.
 *
 * The persistence adapter's result is ignored, not returned or awaited.
 * Coercion and synchronous persistence failures propagate unchanged without
 * logging, retry, or rollback; adapter effects before failure can survive.
 * Token/credential assignment belongs to callers. No cache, authentication,
 * network, or clock work is performed here.
 *
 * @param {unknown} refreshToken Value to normalize; not a validity guarantee.
 * @returns {void}
 * @throws {unknown} Native coercion or synchronous persistence failure.
 */
function persistGoogleRefreshToken(refreshToken) {
  const normalized = String(refreshToken || '').trim();
  if (!normalized || normalized.startsWith('MOCK_')) {
    return;
  }

  persistEnvVars({
    GOOGLE_REFRESH_TOKEN: normalized
  });
}

/**
 * Project the shared proxy decoder's media id to a boolean.
 *
 * Delegates String(value || '').trim(), exact relative-prefix recognition,
 * query removal, and one percent-decoding pass to getGooglePhotoMediaItemId.
 * Any non-empty decoded id is true, including whitespace or path separators;
 * this is vocabulary recognition, not URL validation or an availability check.
 * Absolute URLs and empty ids are false. No post-decoding trim is applied.
 *
 * This data-first composition performs no service-state reads, authentication,
 * cache, network, clock, persistence, or logging work. Native input coercion
 * hooks can have effects; their failures and malformed-encoding URIErrors
 * propagate unchanged rather than becoming false.
 *
 * @param {unknown} value Input accepted by the shared proxy decoder.
 * @returns {boolean} Whether the decoder returns a non-empty media id.
 * @throws {unknown} Native coercion or delegated URI decoding failure.
 */
function isGooglePhotoProxyUrl(value) {
  return Boolean(getGooglePhotoMediaItemId(value));
}

/**
 * Pure projection of a base URL and render options into a content URL.
 *
 * An empty or absent base URL produces an empty string. Omitted or undefined
 * dimensions default independently to 2560 by 1440; supplied values are
 * interpolated without validation or clamping. Directives are ordered width,
 * height, then optional crop. The base URL is used verbatim, without parsing,
 * encoding, or replacing existing directives, and options remain unchanged.
 *
 * @param {string | null | undefined} baseUrl Google Photos content base URL.
 * @param {GooglePhotoRenderOptions} [renderOptions={}] Dimensions and crop flag.
 * @returns {string} Content URL with render directives, or an empty string.
 */
function buildGooglePhotoContentUrl(baseUrl, { width = DEFAULT_RENDER_WIDTH, height = DEFAULT_RENDER_HEIGHT, crop = false } = {}) {
  if (!baseUrl) {
    return '';
  }

  const directives = [`w${width}`, `h${height}`];
  if (crop) {
    directives.push('c');
  }
  return `${baseUrl}=${directives.join('-')}`;
}

/**
 * Read the cache as unvalidated JSON, without normalization or persistence.
 *
 * Each call checks existence, then synchronously reads UTF-8 and parses anew.
 * Any valid JSON value is returned, including non-array objects, scalars, and
 * null; row validation and normalization belong to the consuming boundary.
 * Missing files return a fresh empty array without reading or warning. Read
 * and parse failures emit a fixed warning before returning a fresh empty array.
 * This fallback does not repair, overwrite, or delete the cache.
 *
 * The existence check is outside the catch. Its failures propagate unchanged,
 * as do failures in the warning handler. No authentication, network, or clock
 * work occurs.
 *
 * @returns {unknown} Parsed JSON, or a fresh empty array on a handled failure.
 * @throws {unknown} Existence-check or warning-handler failure.
 */
function readCachedMediaItemsRaw() {
  if (!fs.existsSync(CACHE_PATH)) {
    return [];
  }

  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
  } catch {
    // ponytail: parser and filesystem errors can contain private cache text.
    console.warn('Google Photos Service: Failed to read media cache JSON.');
    return [];
  }
}

/** Serialize before staging, then atomically replace the cache in its directory.
 * Failure before rename leaves the previous cache intact; an error around
 * publication can be unconfirmed. This does not coordinate concurrent writers
 * or guarantee persistence across power loss.
 * @param {unknown} items Value to serialize.
 * @returns {void}
 */
function writeCachedMediaItems(items) {
  const serialized = JSON.stringify(items, null, 2);
  if (serialized === undefined) throw new TypeError('Cache value is not serializable');
  invalidateMutationGeneration();
  const temporaryPath = `${CACHE_PATH}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporaryPath, CACHE_PATH);
  } catch (error) {
    // An exclusive-create collision belongs to someone else, never remove it.
    if (error?.code !== 'EEXIST') {
      try { fs.rmSync(temporaryPath, { force: true }); } catch { /* preserve original error */ }
    }
    throw error;
  }
}

// Reject malformed JSON, duplicate names and non-round-tripping numeric spellings.
const safeCurationCache = text => {
  let valid = true, depth = 0, rootArray = false, seen = false;
  /** @type {Set<string>[]} */ const objects = [];
  /** @param {boolean} array */
  const start = array => {
    if (depth === 0) { if (seen) valid = false; seen = true; rootArray = array; }
    depth++;
  };
  // ponytail: visit every token without allocating an entire syntax tree.
  try { visit(text, {
    onObjectBegin() { start(false); objects.push(new Set()); },
    onObjectProperty(key) {
      const keys = objects[objects.length - 1];
      if (!keys || keys.has(key)) valid = false; else keys.add(key);
    },
    onObjectEnd() { depth--; objects.pop(); },
    onArrayBegin() { start(true); },
    onArrayEnd() { depth--; },
    onLiteralValue(value, offset, length) {
      if (depth === 0) { if (seen) valid = false; seen = true; rootArray = false; }
      if (typeof value === 'number' && text.slice(offset, offset + length) !== JSON.stringify(value)) valid = false;
    },
    onError() { valid = false; }
  }, {disallowComments:true,allowTrailingComma:false}); }
  catch (error) {
    if (error instanceof RangeError) return false; // excessive nesting cannot be safely validated
    throw error;
  }
  return seen && rootArray && valid && depth === 0;
};

// ponytail: use one synchronous cache observation for identity and curation.
function readCachedPhotoCuration(url) {
  const id = requireLocalMediaId(getGooglePhotoMediaItemId(url));
  const raw = readBoundedRegularFile(CACHE_PATH, {fsImpl:fs,maxBytes:8 * 1024 * 1024});
  const text = new TextDecoder('utf-8',{fatal:true}).decode(raw);
  if (!safeCurationCache(text)) throw new Error('Google curation cache unavailable.');
  const items = JSON.parse(text);
  if (items.length > 40000 || ambiguousManualIds(items).has(id)) throw new Error('Google curation cache unavailable.');
  const records = items.filter(row => row && typeof row === 'object' && !Array.isArray(row));
  if (records.some(row => Object.hasOwn(row,'id') && typeof row.id !== 'string')) throw new Error('Google curation cache unavailable.');
  const identified = records.filter(row => typeof row.id === 'string' && row.id.trim());
  const projected = projectCachedIdentityRows(identified,{includeSourceAliases:true});
  const index = items.findIndex(row => row?.id === id);
  if (index < 0 || !validStoredGoogleSource(items[index]) || ambiguousManualIds(projected).has(id)) {
    throw new Error('Google curation cache unavailable.');
  }
  const aliasesFor = row => [row.url,row.googleBaseUrl,row.baseUrl,row.mediaFile?.baseUrl]
    .filter(value => value !== undefined && value !== null && value !== '');
  const sourceKeys = new Set(aliasesFor(items[index]).map(googleSourceKey).filter(Boolean));
  if (records.some(row => row !== items[index] && aliasesFor(row).some(alias =>
    getPossibleGoogleProxyId(alias) === id || sourceKeys.has(googleSourceKey(alias))))) {
    throw new Error('Google curation cache unavailable.');
  }
  const item = projected.find(row => row.id === id);
  if (!item) throw new Error('Google curation cache unavailable.');
  const row = items[index], observed = projectGooglePhotoCuration(url,row);
  const current = hasGoogleSourceUndo(row)
    ? {...observed,editable:false,reason:'Resolve the pending Google source review before editing.'}
    : observed;
  return {items,index,row,aliases:item.identitySourceUrls,raw,current};
}

/** Read an individual retained cache observation without provider access. */
function observeCachedPhotoCuration(url) {
  const {current,aliases,row} = readCachedPhotoCuration(url);
  return {current,aliases,playback:{rating:row.rating === undefined ? null : row.rating,loved:row.loved === true}};
}

/** Commit one observed Google cache row before playback publication.
 * A retry can confirm matching current values, not which request wrote them.
 * Revalidation is point-in-time, not a fence against independent writers.
 */
function commitCachedPhotoCuration(payload, {batchUndoEnabled = false} = {}) {
  if (process.env.NODE_ENV === 'test') throw new Error('Google curation persistence is disabled in test mode.');
  const observation = readCachedPhotoCuration(payload.url);
  const {items,index,row,raw,current,aliases} = observation;
  const guarded = payload.capability === GENERATION_CAPABILITY;
  const withGuard = view => batchUndoEnabled && view.editable
    ? {...view,batchGuard:{capability:GENERATION_CAPABILITY,generation:getMutationGeneration()}} : view;
  if (guarded && (!batchUndoEnabled || payload.expected?.generation !== getMutationGeneration())) {
    return {current:{...current,conflict:true},aliases};
  }
  const decision = decideGooglePhotoCuration(current,row,payload);
  if (decision === 'conflict') return {current:{...current,conflict:true},aliases};
  if (decision === 'confirmed') {
    // A confirmed same-value save is still a newer curator decision.
    invalidateMutationGeneration();
    return {current:withGuard(current),aliases};
  }
  const updated = {...row,...payload.patch};
  const latest = readBoundedRegularFile(CACHE_PATH, {fsImpl:fs,maxBytes:8 * 1024 * 1024});
  if (!raw.equals(latest)) throw new Error('Google curation changed; review again.');
  try { writeCachedMediaItems(items.map((value,position) => position === index ? updated : value)); }
  catch { throw new Error('Google curation save not confirmed. Review before retrying.'); }
  return {current:withGuard(projectGooglePhotoCuration(payload.url,updated)),aliases};
}

/** Update the observed row without normalizing unrelated cache evidence.
 * An unavailable cache, missing row or ambiguous identity rejects rather than
 * recreating a row or guessing. This does not serialize independent writers.
 * @param {import('./googlePhotosCache.js').GooglePhotoMediaItem & {id: string}} item
 * @returns {typeof item}
 */
function updateCachedMediaItem(item) {
  let items;
  try { items = fs.existsSync(CACHE_PATH) ? JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) : []; }
  catch { throw uncertainPickerIdentity('Photo cache unavailable'); }
  if (!Array.isArray(items) || typeof item?.id !== 'string' || !item.id || item.id !== item.id.trim()) {
    throw uncertainPickerIdentity('Invalid photo cache or item');
  }
  if (ambiguousManualIds(items).has(item.id)) throw uncertainPickerIdentity('Photo cache occurrence unavailable or ambiguous');
  const index = items.findIndex(row => row?.id === item.id);
  if (index < 0) throw uncertainPickerIdentity('Photo cache occurrence unavailable or ambiguous');
  // ponytail: refresh one unambiguous raw row; do not repair unrelated evidence.
  writeCachedMediaItems(items.map((row, i) => i === index ? { ...row, ...item } : row));
  return item;
}

/** Apply one allowlisted metadata patch without rewriting unrelated rows.
 * Missing rows and empty patches return null; ambiguous IDs are refused.
 * Test mode returns the projection without persisting it. This does not fence
 * independent writers or guarantee power-loss durability.
 * @param {unknown} mediaIdentifier A Google media id or Lumina proxy URL.
 * @param {GooglePhotoMetadataPatchInput} [metadata={}]
 * @returns {LiveGooglePhoto | null}
 */
function updateCachedMediaItemMetadata(mediaIdentifier, metadata = {}) {
  // ponytail: share the existing raw-row owner instead of repairing a whole cache.
  return commitCachedMediaItemMetadata(mediaIdentifier, metadata, {
    allowMissing: true, persist: process.env.NODE_ENV !== 'test'
  });
}

/** Strict edit of one raw cache occurrence without normalization or repair.
 * Fail closed on malformed/missing data or ambiguous IDs; preserve all other rows.
 * The legacy caller may allow a missing row and suppress writes in test mode.
 * Atomic replacement is single-file only and does not coordinate other writers.
 */
function commitCachedMediaItemMetadata(mediaIdentifier, metadata = {}, { allowMissing = false, persist = true } = {}) {
  if (allowMissing && !fs.existsSync(CACHE_PATH)) return null;
  const raw = fs.readFileSync(CACHE_PATH);
  const unsafeDocument = () => Object.assign(new Error('Photo cache document unsafe to rewrite'), {code:'GOOGLE_CACHE_UNSAFE_DOCUMENT'});
  let text;
  try { text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw); }
  catch { throw unsafeDocument(); }
  const items = JSON.parse(text);
  if (!Array.isArray(items)) throw new Error('Invalid photo cache');
  const id = getGooglePhotoMediaItemId(mediaIdentifier) || String(mediaIdentifier || '').trim();
  const unavailable = () => Object.assign(new Error('Photo cache occurrence unavailable or ambiguous'), {code:'GOOGLE_CACHE_IDENTITY_AMBIGUOUS'});
  if (id && (id !== id.trim() || ambiguousManualIds(items).has(id))) throw unavailable();
  const index = id ? items.findIndex(item => item?.id === id) : -1;
  if (index < 0) { if (allowMissing) return null; throw unavailable(); }
  const merged = mergeCachedMediaItemMetadata([items[index]], mediaIdentifier, metadata);
  if (!merged.updatedItem) {
    if (allowMissing) return null;
    throw new Error('Photo metadata patch unavailable');
  }
  // ponytail: only replace the observed row; other JSON values are not projections.
  if (merged.changed && persist) {
    // ponytail: reuse the existing whole-cache admission only before a rewrite.
    if (!safeCurationCache(text)) throw unsafeDocument();
    writeCachedMediaItems(items.map((row, i) => i === index ? merged.updatedItem : row));
  } else if (persist && !allowMissing) invalidateMutationGeneration();
  return merged.updatedItem;
}

/** @typedef {Record<string, unknown>} LiveGooglePhoto */

/**
 * Optional dimensions and crop directive for a Google Photos content URL.
 *
 * @typedef {object} GooglePhotoRenderOptions
 * @property {number} [width] Requested content width.
 * @property {number} [height] Requested content height.
 * @property {boolean} [crop] Whether to request the crop directive.
 */

/**
 * Downloaded image bytes and the media type used to serve them.
 *
 * @typedef {object} GooglePhotoMediaBytes
 * @property {Buffer} buffer Image content as a Node.js buffer.
 * @property {string} contentType Response media type or the cached/default hint.
 */

/**
 * Mutable snapshot fields that can contain Google Photos frames.
 *
 * @typedef {Record<string, unknown> & {
 *   photosList?: Array<LiveGooglePhoto | null | undefined>;
 *   activePhoto?: LiveGooglePhoto | null;
 *   activeSecondPhoto?: LiveGooglePhoto | null;
 * }} MutableGooglePhotoState
 */

/**
 * Metadata accepted by the Google Photos update path; unsupported keys are
 * removed by the checked cache projection before the snapshot is changed.
 *
 * @typedef {Partial<Record<'rating' | 'isBroken' | 'cropPercent' | 'cropPositionY' | 'preventPairing' | 'loved' | 'orientation' | 'width' | 'height', unknown>>} GooglePhotoMetadataPatchInput
 */

/**
 * Apply allowlisted metadata to the live snapshot's matching Google Photos.
 *
 * Decode the identifier first, falling back to String(mediaIdentifier || '').trim()
 * when the proxy decoder returns empty. Decoded ids are not trimmed again;
 * fallback can coerce an input twice and accepts non-proxy strings verbatim
 * after trimming. Build the patch next, dropping only undefined allowlisted
 * values without validation. Both projections run before the state/id/patch
 * guard, so malformed encoding, coercion hooks, and metadata access can throw
 * even for absent state. Null metadata is not the default empty object.
 *
 * Match with String(photo.id || decodedProxyId || '').trim(): a truthy row id
 * bypasses URL decoding, even if it trims empty or does not match. Falsy ids
 * fall back to the proxy URL; no source, availability, or broken/loved filter
 * applies. Identifier decoding and row matching have distinct trim behavior.
 *
 * This effect-shell operation replaces `photosList` with a mapped array,
 * shallow-copies matching rows, and preserves unmatched row references. It
 * updates matching active frame objects in place, retaining their identity.
 * List order precedes activePhoto then activeSecondPhoto; the last match is
 * returned, including equal-value updates. Repeated list aliases produce
 * distinct shallow copies; active aliases still mutate their shared original.
 * Non-array lists are skipped. Guarded inputs and absent matches return null;
 * a valid identifier and patch still remap `photosList` when no row matches.
 *
 * A failed map does not assign its new array; later active-frame failures keep
 * the assigned list and earlier mutations, including partial Object.assign
 * fields. Accessors can also throw or have effects. Failures propagate without
 * catch, retry, rollback, logging, persistence, authentication, or network work.
 * Keep pure id/patch projections separate from this ordered data-first shell;
 * its observable alias mutation is not an immutable or transactional transform.
 *
 * @param {MutableGooglePhotoState | null | undefined} state
 * @param {unknown} mediaIdentifier A Google media id or Lumina proxy URL.
 * @param {GooglePhotoMetadataPatchInput} [metadata={}]
 * @returns {LiveGooglePhoto | null}
 * @throws {unknown} Input decoding/access or live snapshot mutation failure.
 */
function applyCachedMediaItemMetadataToState(state, mediaIdentifier, metadata = {}) {
  const mediaItemId = getGooglePhotoMediaItemId(mediaIdentifier) || String(mediaIdentifier || '').trim();
  const metadataPatch = buildGooglePhotoMetadataPatch(metadata);

  if (!state || !mediaItemId || Object.keys(metadataPatch).length === 0) {
    return null;
  }

  let updatedPhoto = null;
  const matchesMediaItem = (photo) => {
    if (!photo) {
      return false;
    }

    const photoId = String(photo.id || getGooglePhotoMediaItemId(photo.url) || '').trim();
    return photoId === mediaItemId;
  };

  if (Array.isArray(state.photosList)) {
    state.photosList = state.photosList.map((photo) => {
      if (!matchesMediaItem(photo)) {
        return photo;
      }

      const nextPhoto = { ...photo, ...metadataPatch };
      updatedPhoto = nextPhoto;
      return nextPhoto;
    });
  }

  ['activePhoto', 'activeSecondPhoto'].forEach((key) => {
    if (matchesMediaItem(state[key])) {
      Object.assign(state[key], metadataPatch);
      updatedPhoto = state[key];
    }
  });

  return updatedPhoto;
}

/**
 * Read the normalized cache and return its first exact-id match, or null.
 *
 * The supplied id is compared with strict equality: no trimming, coercion,
 * proxy-URL decoding, or input guard is applied. Every call reads the cache
 * before searching, even for an absent or malformed id. The shared reader
 * performs structural filtering and first-usable-id deduplication, not
 * retention, broken-photo filtering, or network/file availability checks.
 *
 * The result is a newly normalized row, not a memoized or persisted reference.
 * Lookup does not write normalization repairs. Manual-feed mode uses strict
 * identity lookup; duplicate IDs or an unreadable existing cache fail instead
 * of selecting a row. Otherwise, missing files and handled read/parse failures
 * yield null with reader warnings. Normalization and existence-check failures
 * can propagate. This is an effect shell, not a pure in-memory selector.
 *
 * @param {string} mediaItemId Stable Google Photos id, used verbatim.
 * @returns {(import('./googlePhotosCache.js').GooglePhotoMediaItem & {id: string; url: string}) | null}
 * @throws {unknown} Unhandled cache-reader or normalization failure.
 */
function findCachedMediaItem(mediaItemId) {
  if (process.env.LUMINA_MANUAL_FEEDS_DIR) {
    if (!fs.existsSync(CACHE_PATH)) return null;
    const rows = getCachedMediaItemsForIdentity();
    if (typeof mediaItemId !== 'string' || !mediaItemId || mediaItemId !== mediaItemId.trim()
      || ambiguousManualIds(rows).has(mediaItemId)) throw new Error('Photo cache occurrence unavailable or ambiguous');
    return rows.find(item => item.id === mediaItemId) || null;
  }
  // ponytail: a media lookup must not repair unrelated saved rows.
  return getCachedMediaItems({ readOnly: true }).find((item) => item.id === mediaItemId) || null;
}

/** A refresh observes one source without repairing the cache. Configured mode
 * compares raw fields; legacy mode keeps its normalized comparison. Independent
 * writers are not fenced. */
function observeCachedRefreshItem(mediaItemId) {
  if (!fs.existsSync(CACHE_PATH)) return {row:null, raw:null};
  let items;
  try { items = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')); }
  catch { throw uncertainPickerIdentity('Photo cache unavailable'); }
  if (!Array.isArray(items) || typeof mediaItemId !== 'string' || !mediaItemId
    || mediaItemId !== mediaItemId.trim() || ambiguousManualIds(items).has(mediaItemId)) {
    throw uncertainPickerIdentity('Photo cache occurrence unavailable or ambiguous');
  }
  const index = items.findIndex(item => item?.id === mediaItemId);
  // ponytail: in the unconfigured mode validate only the target, not unrelated legacy rows.
  let rows;
  try { rows = projectCachedIdentityRows(process.env.LUMINA_MANUAL_FEEDS_DIR ? items : index < 0 ? [] : [items[index]]); }
  catch { throw uncertainPickerIdentity('Photo cache unavailable or ambiguous'); }
  if (ambiguousManualIds(rows).has(mediaItemId)) throw uncertainPickerIdentity('Photo cache occurrence unavailable or ambiguous');
  if (index < 0) return {row:null, raw:null};
  const row = process.env.LUMINA_MANUAL_FEEDS_DIR ? rows[index] : rows[0];
  return {row, raw:process.env.LUMINA_MANUAL_FEEDS_DIR ? items[index] : row};
}

const cachedSourceFields = ['googlePickerSessionId', 'googleBaseUrl', 'googleBaseUrlFetchedAt', 'url'];
const cachedSourceSnapshot = value => value ? Object.fromEntries(cachedSourceFields.map(field => [field, value[field]])) : null;
const sameCachedSource = (before, after) => cachedSourceFields.every(field => Object.is(before[field], after[field]));
const uncertainPickerIdentity = message => Object.assign(new Error(message), {code:'GOOGLE_PICKER_IDENTITY_UNCERTAIN'});
// ponytail: resolve the existing receipt instead of queuing or replaying a source write.
const assertSourceReviewResolved = row => {
  if (hasGoogleSourceUndo(row)) throw uncertainPickerIdentity('Reviewed source requires resolution.');
};

/**
 * Refresh one cached row from its Google Photos Picker session.
 *
 * Use the current cached session, then re-observe after the Picker request.
 * A removed row is not recreated, and a newer provider observation wins over
 * an older response without inspecting that response's matches. Otherwise,
 * malformed Picker identities or duplicate matches reject before applying
 * provider fields; IDs remain case-sensitive opaque strings.
 * Current curation and untouched raw fields remain owned by
 * the cache; this does not serialize independent processes.
 *
 * @param {string} mediaItemId Stable Google Photos media-item id.
 * @returns {Promise<{row: LiveGooglePhoto | null, superseded: boolean, source: Record<string, unknown> | null}>} Current row and source observation.
 */
async function refreshCachedMediaItem(mediaItemId) {
  const ownerEpoch = googleAuthorizationEpoch;
  assertPickerOwner(ownerEpoch);
  const before = observeCachedRefreshItem(mediaItemId), existing = before.row;
  assertSourceReviewResolved(existing);
  const sessionId = existing?.googlePickerSessionId;
  if (!sessionId) return {row:existing, superseded:false, source:cachedSourceSnapshot(before.raw)};

  const { mediaItems } = await listPickerMediaItems(sessionId);
  assertPickerOwner(ownerEpoch);
  const after = observeCachedRefreshItem(mediaItemId), current = after.row;
  if (!current) return {row:null, superseded:true, source:null};
  if (!sameCachedSource(before.raw, after.raw)) return {row:current, superseded:true, source:cachedSourceSnapshot(after.raw)};
  const rows = mediaItems || [];
  if (rows.some(item => !item || typeof item !== 'object' || Array.isArray(item)
    || typeof item.id !== 'string' || !item.id || item.id !== item.id.trim())) {
    throw uncertainPickerIdentity('Invalid Picker media item');
  }
  const matches = rows.filter(item => item.id === mediaItemId);
  if (matches.length > 1) throw uncertainPickerIdentity('Duplicate selected media identity');
  const match = matches[0];
  if (!match) {
    throw new Error('Google Photos Service: Media item is no longer present in its Picker session.');
  }

  const refreshed = buildCachedMediaItem(match, sessionId, current);
  const patch = { id: mediaItemId, googleBaseUrl: refreshed.googleBaseUrl,
    googlePickerSessionId: refreshed.googlePickerSessionId, googleBaseUrlFetchedAt: refreshed.googleBaseUrlFetchedAt };
  // Keep newer dimensions and metadata observations instead of replacing them.
  for (const field of ['createTime', 'mimeType', 'width', 'height']) {
    if (Object.is(before.raw[field], after.raw[field]) && Object.hasOwn(refreshed, field)) patch[field] = refreshed[field];
  }
  const result = { ...current, ...patch };
  updateCachedMediaItem(patch);
  // The caller compares the source that produced this row, not a later read.
  return {row:result, superseded:false, source:cachedSourceSnapshot({...after.raw, ...patch})};
}

/**
 * Classify a cached base URL's age using the service clock.
 *
 * An absent row or falsy timestamp is stale without reading the clock.
 * Otherwise, read `Date.now()` once and compare the elapsed milliseconds
 * against the inclusive 55-minute TTL. Future timestamps remain fresh.
 * Subtraction retains JavaScript coercion: numeric strings are accepted;
 * truthy nonnumeric strings yield NaN and therefore classify as fresh.
 * This predicate does not mutate the row or perform cache/network effects,
 * but its clock read means it is not a pure projection.
 *
 * @param {{googleBaseUrlFetchedAt?: number | string | null} | null | undefined} item Cached epoch-millisecond timestamp.
 * @returns {boolean} Whether the timestamp is absent/falsy or at least one TTL old.
 */
function isBaseUrlStale(item) {
  if (!item?.googleBaseUrlFetchedAt) {
    return true;
  }

  return (Date.now() - item.googleBaseUrlFetchedAt) >= BASE_URL_TTL_MS;
}

/**
 * 🔒 saveGoogleCredentials
 * Trim and replace both service credentials, then persist them synchronously.
 *
 * Both trim calls complete before replacement and outside the catch: invalid
 * inputs or throwing trim methods propagate without logging, persistence, or
 * credential replacement. Empty strings are accepted without validation.
 * Native trim-method dispatch is preserved, not a supported non-string API.
 *
 * Persistence observes the prior credentials. Success replaces credentials and
 * logs after persistence; a caught failure returns false without
 * rollback of any already-published file. Uncertain publication is rethrown
 * with a safe message; null/undefined thrown values or logging failures can still propagate
 * from the error handler. Repeated saves still persist and log every time.
 * Token state is unchanged. Credential replacement, persistence, and logging
 * remain in the service shell; this is not a pure projection.
 *
 * @param {string} clientId Client ID, trimmed without validation.
 * @param {string} clientSecret Client secret, trimmed without validation.
 * @returns {boolean} True on logged success, false on a handled failure.
 * @throws {TypeError} Invalid trim inputs or nullish caught failures.
 * @throws {Error} Custom trim or logging failures propagate synchronously.
 */
function saveGoogleCredentials(clientId, clientSecret) {
  if (googleProviderRequests || pendingGoogleGrant) throw new Error('Google authorization is in progress or awaiting recovery.');
  const nextCredentials = { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
  try {
    persistEnvVars({
      GOOGLE_CLIENT_ID: nextCredentials.clientId,
      GOOGLE_CLIENT_SECRET: nextCredentials.clientSecret
    });
    credentials = nextCredentials;
    googleAuthorizationEpoch++;
    credentialSaveUncertain = false;
    console.log('Google Photos Service: Credentials saved successfully to .env.');
    return true;
  } catch (err) {
    if (err?.code === 'PUBLICATION_UNCERTAIN') { googleAuthorizationEpoch++; credentialSaveUncertain = true; throw err; }
    console.error('Google Photos Service: Failed to save credentials:', err.message);
    return false;
  }
}

/**
 * Build an authorization URL from the callback URI, state challenge and client credentials.
 *
 * Missing either client credential returns a relative setup URL, encoding the URI
 * with encodeURIComponent; the setup path does not use OAuth state. Both client
 * credentials permit Google's absolute OAuth URL with URLSearchParams encoding,
 * offline access, authorization-code response, optional caller-supplied state,
 * consent prompt, and only the Picker media-items readonly scope. This builder does
 * not validate the callback URI; the route validates its trusted configuration.
 *
 * Native input coercion is preserved, not a supported non-string interface.
 * In particular, lone UTF-16 surrogates throw in the sandbox branch after logging,
 * but URLSearchParams replaces them in the OAuth branch. Encoding failures
 * propagate synchronously without an error log. For string inputs, no network,
 * clock, token mutation, or persistence effects occur. Credential reads and the
 * sandbox log keep this boundary in the service shell, not a pure projection.
 *
 * @param {string} redirectUri Callback URI, encoded without validation.
 * @param {string} [state] Browser-bound OAuth state included only for Google OAuth.
 * @returns {string} Relative sandbox URL or absolute Google authorization URL.
 * @throws {URIError} Sandbox encoding rejects malformed UTF-16 input.
 * @throws {TypeError} Native encoding rejects unsupported coercion inputs.
 */
function getGoogleAuthUrl(redirectUri, state) {
  if (pendingGoogleGrant || googleProviderRequests) {
    const error = new Error('Google authorization is in progress or awaiting recovery. Wait for the request to finish, or inspect the server and retry saving the retained authorization before signing in.');
    error.code = 'GOOGLE_AUTH_BUSY';
    throw error;
  }
  if (credentialSaveUncertain) {
    const error = new Error('Google credentials may have been saved but are not active. Inspect the server before retrying the save.');
    error.code = 'GOOGLE_CREDENTIALS_UNCERTAIN';
    throw error;
  }
  if (!credentials.clientId || !credentials.clientSecret) {
    console.log('Google Photos Service: Client credentials not configured. Returning setup guidance.');
    return `/api/auth/google/sandbox-callback?redirect_uri=${encodeURIComponent(redirectUri)}`;
  }

  const rootUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
  const options = {
    redirect_uri: redirectUri,
    client_id: credentials.clientId,
    access_type: 'offline',
    response_type: 'code',
    ...(state ? { state } : {}),
    prompt: 'consent',
    scope: [
      'https://www.googleapis.com/auth/photospicker.mediaitems.readonly'
    ].join(' ')
  };

  const qs = new URLSearchParams(options);
  return `${rootUrl}?${qs.toString()}`;
}

/**
 * Service-owned token state, not a detached or validated credential snapshot.
 * OAuth fields are accepted without runtime validation; expiry may be NaN.
 *
 * @typedef {object} GooglePhotoTokenState
 * @property {string | undefined} accessToken Conventional OAuth access token.
 * @property {string} refreshToken Returned refresh token for this authorization.
 * @property {number} expiry Epoch milliseconds, using native numeric coercion.
 */

/**
 * Exchange an authorization code and replace the service's token state.
 *
 * If either client credential is absent, ignore the inputs and create mock
 * tokens using separate clock reads for the access token and one-hour expiry.
 * This branch logs outside the catch and performs no request or persistence.
 *
 * Otherwise POST URL-encoded inputs and credentials with the authorization-code
 * grant, awaiting JSON before replacement. Refuse incomplete or unusable
 * token responses before replacement or persistence: the old unverified refresh
 * token cannot safely be paired with a new access token. The refresh token must
 * be printable, nonempty, non-MOCK_ and round-trip through the settings owner;
 * the access token must be usable as a Bearer header and expiry a positive
 * integer. A supplied token_type must be Bearer. This validates shape, not
 * account identity or whether Google will accept the tokens.
 *
 * Return the service-owned token object itself, not a copy. Clock or payload
 * failures before replacement retain the previous state, including for mocks.
 * Persistence runs after replacement: its failure rejects without rollback.
 * Network, HTTP (including error-body reads), JSON, clock, and persistence
 * failures in the OAuth branch are logged with fixed messages. Ordinary
 * failures reject with a fixed error; the service's own incomplete-grant and
 * uncertain-persistence errors retain safe recovery codes. Mock failures are not logged here.
 * Requests, clock reads, mutation, persistence, and logging stay in this effect
 * shell; this is not a pure projection or a guarantee of valid credentials.
 *
 * @param {string} code Temporary authorization code; ignored in mock mode.
 * @param {string} redirectUri Callback URI; ignored in mock mode.
 * @returns {Promise<GooglePhotoTokenState>} The current mutable token object.
 * @throws {Error} Uses fixed messages for exchange failures; incomplete grants and
 * uncertain persistence retain distinct recovery codes and safe guidance.
 */
async function exchangeGoogleCode(code, redirectUri) {
  if (credentialSaveUncertain) throw new Error('Google credentials may have been saved but are not active. Inspect the server before retrying the save.');
  if (pendingGoogleGrant || googleProviderRequests) throw new Error('Google authorization is in progress or awaiting recovery.');
  googleAuthorizationEpoch++;
  if (!credentials.clientId || !credentials.clientSecret) {
    console.log('Google Photos Service: Exchanging developmental sandbox token.');
    tokens = {
      accessToken: 'MOCK_ACCESS_TOKEN_XYZ_' + Date.now(),
      refreshToken: 'MOCK_REFRESH_TOKEN_ABC',
      expiry: Date.now() + 3600 * 1000
    };
    return tokens;
  }

  googleProviderRequests++;
  exchangeInFlight = true;
  let uncertainSaveError = null;
  let incompleteGrantError = null;
  try {
    const tokenUrl = 'https://oauth2.googleapis.com/token';
    const body = {
      code,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    };

    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString()
    });

    if (!res.ok) {
      await res.text();
      throw new Error('Google token exchange was rejected.');
    }

    const data = await res.json();
    if (!data || typeof data !== 'object') throw new Error('Google token response was invalid.');
    const accessToken = data.access_token;
    const refreshToken = data.refresh_token;
    const tokenType = data.token_type;
    const validAccess = isUsableGoogleAccessToken(accessToken);
    // The environment owner trims edges and dotenv does not round-trip quoted escapes.
    const validRefresh = typeof refreshToken === 'string' && /^[\x20-\x7e]+$/.test(refreshToken)
      && refreshToken === refreshToken.trim() && !refreshToken.startsWith('MOCK_') && !/["\\]/.test(refreshToken);
    const validType = isBearerTokenType(tokenType);
    if (!validAccess || !validRefresh || !validType || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      incompleteGrantError = new Error('Google did not return a usable complete authorization.');
      incompleteGrantError.code = 'GOOGLE_GRANT_INCOMPLETE';
      throw incompleteGrantError;
    }
    const expiry = Date.now() + (data.expires_in * 1000);
    if (!Number.isSafeInteger(expiry)) throw new Error('Google token expiry was invalid.');
    tokens = { accessToken, refreshToken, expiry };
    pendingGoogleGrant = tokens.refreshToken;
    try {
      persistGoogleRefreshToken(pendingGoogleGrant);
      pendingGoogleGrant = null;
    } catch {
      uncertainSaveError = new Error('Google authorization was received, but saving it was not confirmed. Do not restart; inspect the server before retrying the retained authorization.');
      uncertainSaveError.code = 'GOOGLE_TOKEN_SAVE_UNCONFIRMED';
      throw uncertainSaveError;
    }

    return tokens;
  } catch (err) {
    console.error('Google Photos Service: Token exchange failed.');
    if ((uncertainSaveError && err === uncertainSaveError) || (incompleteGrantError && err === incompleteGrantError)) throw err;
    throw new Error('Google authorization could not be completed.');
  } finally {
    googleProviderRequests--;
    exchangeInFlight = false;
  }
}

// Retry only the token retained by this process; never accept a token from a client.
function retryGoogleRefreshTokenSave() {
  if (credentialSaveUncertain || googleProviderRequests || !pendingGoogleGrant || String(pendingGoogleGrant).startsWith('MOCK_')) {
    throw new Error('No retained Google authorization is available to save.');
  }
  persistGoogleRefreshToken(pendingGoogleGrant);
  pendingGoogleGrant = null;
}

/**
 * Refresh the service's access token using its stored refresh token.
 *
 * Concurrent refresh callers share one in-flight result, including failures;
 * settlement clears the shared promise so later calls can retry. Credential
 * saves and exchanges remain excluded while a real refresh request is active.
 * Missing refresh tokens reject before any request or clock read. MOCK_ tokens
 * bypass OAuth and use two clock reads: one for the synthetic access token,
 * then one for its one-hour expiry. These branches are outside the logged catch.
 *
 * Otherwise POST URL-encoded credentials and the refresh-token grant to OAuth.
 * Validate the access token, optional Bearer type and positive integer lifetime,
 * including a decimal-string lifetime. Compute expiry before changing token state;
 * a malformed response or clock failure leaves the previous OAuth state intact.
 * Keep the existing refresh token even when the response includes a replacement;
 * no token persistence occurs here. A later ordinary operation may try again.
 *
 * Network, HTTP, JSON and clock failures in the OAuth branch are logged and
 * rethrown. The mock branch still updates before its second clock read.
 * Token-state mutation, clock reads, requests, and logging stay in this effect
 * shell; this is not a pure projection or a guarantee of valid credentials.
 *
 * @returns {Promise<string>} Refreshed or synthetic access token.
 * @throws {unknown} Rejects on missing refresh token or refresh/clock failure.
 */
async function refreshAccessToken() {
  if (pendingRefresh) return pendingRefresh;
  const request = performAccessTokenRefresh();
  pendingRefresh = request;
  try {
    return await request;
  } finally {
    if (pendingRefresh === request) pendingRefresh = null;
  }
}

async function performAccessTokenRefresh() {
  if (googleProviderRequests) throw new Error('Google authorization is in progress or awaiting recovery.');
  if (credentialSaveUncertain || pendingGoogleGrant) throw new Error('Google authorization requires recovery before refresh.');
  if (!tokens.refreshToken) {
    throw new Error('Google Photos Service: No refresh token available. User must re-authenticate.');
  }

  if (tokens.refreshToken.startsWith('MOCK_')) {
    tokens.accessToken = 'MOCK_ACCESS_TOKEN_XYZ_' + Date.now();
    tokens.expiry = Date.now() + 3600 * 1000;
    return tokens.accessToken;
  }

  googleProviderRequests++;
  try {
    const tokenUrl = 'https://oauth2.googleapis.com/token';
    const body = {
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      refresh_token: tokens.refreshToken,
      grant_type: 'refresh_token'
    };

    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString()
    });

    if (!res.ok) {
      throw new Error(`Failed to refresh access token, status=${res.status}`);
    }

    const data = await res.json();
    const { access_token: accessToken, expires_in: rawLifetime, token_type: tokenType } = data ?? {};
    const lifetime = typeof rawLifetime === 'string' && /^\d+$/.test(rawLifetime)
      ? Number(rawLifetime) : rawLifetime;
    if (!isUsableGoogleAccessToken(accessToken) || !isBearerTokenType(tokenType)
      || !Number.isSafeInteger(lifetime) || lifetime <= 0) {
      throw new Error('Google token refresh response was invalid.');
    }
    const expiry = Date.now() + (lifetime * 1000);
    if (!Number.isSafeInteger(expiry)) throw new Error('Google token refresh response was invalid.');
    tokens.accessToken = accessToken;
    tokens.expiry = expiry;

    return tokens.accessToken;
  } catch (err) {
    console.error('Google Photos Service: Access token refresh failed.');
    throw err;
  } finally {
    googleProviderRequests--;
  }
}

/**
 * Resolve the service's access token, refreshing when required.
 *
 * With no access token, delegate to refresh when a refresh token exists;
 * otherwise reject as not authenticated. Neither branch reads the clock here.
 * With an access token, read the clock once and refresh only when fewer than
 * five minutes remain: exactly five minutes does not trigger refresh.
 *
 * Refresh is awaited and its result or rejection passes through, including
 * synthetic mock tokens. Clock failures also reject. Cached expiry comparison keeps
 * native coercion; malformed OAuth refresh responses are rejected before mutation.
 * This is not a guarantee of validity or real credentials.
 * Authentication state, clock reads, logging, network requests, and refresh
 * mutations remain in the service shell; this is not a pure projection.
 *
 * @returns {Promise<string | undefined>} Cached or refreshed access token.
 * @throws {Error} Rejects on missing authentication or refresh/clock failure.
 */
async function getValidToken() {
  if (credentialSaveUncertain || pendingGoogleGrant || exchangeInFlight) throw new Error('Google authorization requires recovery before use.');
  if (!tokens.accessToken) {
    if (tokens.refreshToken) {
      return refreshAccessToken();
    }
    throw new Error('Google Photos Service: Not authenticated.');
  }
  // Refresh access token if it expires in less than 5 minutes
  if (Date.now() + 300 * 1000 > tokens.expiry) {
    console.log('Google Photos Service: Access token expired or near expiry, refreshing...');
    return await refreshAccessToken();
  }
  return tokens.accessToken;
}

/** @typedef {import('./googlePhotosCache.js').GooglePhotoMediaItem & {id: string}} GooglePhotoSyncInput */
/** @typedef {GooglePhotoSyncInput & {url: string; source: string}} GooglePhotoSyncRow */

/**
 * @typedef {object} GooglePhotoSyncOptions
 * @property {import('../domain/poolRetention.js').PoolPolicyInput} [poolPolicy] Post-union retention/cap policy.
 * @property {Date | string | number} [now] Acquisition/retention time; defaults to a new Date, not the base-URL freshness clock.
 * @property {(sessionId: string) => Promise<{mediaItems?: GooglePhotoSyncInput[]}>} [listMediaItems] Awaited Picker reader.
 * @property {() => GooglePhotoSyncRow[]} [readCache] Synchronous cache reader.
 * @property {(items: GooglePhotoSyncRow[]) => void} [writeCache] Synchronous retained-union writer.
 * @property {(items: Array<{id:string}>) => void} [cleanMediaFiles] Synchronous local-file cleanup.
 * @property {(callback: (inventory: {status:string,complete:boolean,googleIds:string[]}) => GooglePhotoSyncRow[]) => GooglePhotoSyncRow[]} [withReferenceInventory] Synchronous feed-owner admission.
 * @property {() => Set<string>} [readReviewProtectedIds] Optional current local/comment owner projection; supplied by reviewed-capable routes.
 * @property {(items: GooglePhotoSyncRow[]) => Promise<void>} [downloadMediaItems] Background retained-union downloader.
 */

// Expected overlap is returned through SQLite admission without disguising failures.
const PICKER_REVIEW_REQUIRED = Symbol('picker review required');
const pickerReviewRequired = () => Object.assign(new Error('Existing selection requires review.'),{code:'GOOGLE_REVIEW_REQUIRED'});

// ponytail: use one synchronous feed-owner admission for both Picker paths.
const withPickerReferenceInventory = (withInventory, publish) => {
  if (typeof withInventory !== 'function') throw new Error('Manual feed reference inventory unavailable.');
  let admitted = true, invoked = false, published, result;
  try {
    result = withInventory(inventory => {
      if (!admitted || invoked) throw new Error('Manual feed reference admission ended.');
      invoked = true; published = publish(inventory); return published;
    });
  } finally { admitted = false; }
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {}); throw new Error('Manual feed reference operation not confirmed.');
  }
  if (!invoked || result !== published) throw new Error('Manual feed reference operation not confirmed.');
  return result;
};

/** Read the real sync index without treating malformed data as an empty library.
 * The size bound follows the observed file, so this does not impose a new
 * fixed limit on existing installations. Array elements remain unvalidated;
 * the observation is not a cross-process lock.
 */
const readPickerSyncCache = () => {
  let maxBytes = 8 * 1024 * 1024;
  try {
    const observed = fs.lstatSync(CACHE_PATH);
    if (!Number.isSafeInteger(observed.size) || observed.size < 0) throw new Error('Photo cache unavailable.');
    maxBytes = Math.max(maxBytes,observed.size);
  } catch (error) {
    if (mediaErrorCode(error) !== 'ENOENT') throw error;
  }
  const bytes = readBoundedRegularFile(CACHE_PATH,{fsImpl:fs,maxBytes,allowMissing:true});
  const rows = bytes === null ? [] : JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
  if (!Array.isArray(rows)) throw new Error('Invalid photo cache');
  return {bytes,rows};
};

/**
 * Append/upsert selected Picker images, then apply policy to the union.
 *
 * Options destructuring precedes the catch. The default listing adapter requires
 * an access token before checking sessionId; refresh-token-only state fails this
 * guard. Injected listing bypasses it. A falsy sessionId then logs and returns []
 * without adapter calls. Await listing before reading the cache synchronously.
 * An injected listing with missing/non-array mediaItems acts as empty input,
 * not a no-op; the real Picker reader rejects malformed pages. Policy, writing,
 * cleanup, and download still run for a valid empty list. Skip truthy MIME types not starting with
 * image; preserve missing MIME compatibility and user metadata via cache helpers.
 *
 * With manual feeds configured, the default cache owners preserve ambiguous,
 * invalid and unselected unavailable rows outside retention. Selecting an
 * ambiguous cache ID or repeated incoming image ID fails before writing; a unique
 * unavailable ID can be refreshed.
 * Preserved rows suppress orphan cleanup. Referenced IDs protect existing rows
 * from age/size retention and local files from orphan cleanup, including when
 * a reference's cache row is missing. When a review-owner projection is supplied,
 * selected IDs with existing history are deferred before publication, and its
 * protected IDs also survive retention/cleanup. The manual-feed owner must provide
 * its current synchronous inventory after the Picker await; no uncooperative writer
 * is fenced. Injected cache owners retain their own contracts.
 *
 * Default sync reads a stable regular cache index before any cache write. A
 * missing index is an empty observation; invalid UTF-8, JSON or top-level shape
 * rejects instead of silently replacing it. The same observation supplies the
 * legacy projection and is rechecked before publication; this is not an atomic
 * fence against independent writers. Individual rows may still be normalized,
 * so this is not a universal raw-metadata preservation guarantee.
 * Automatic cleanup removes only canonical JPGs whose IDs were present in the
 * pre-sync projected cache and dropped from the retained set. Files already
 * unindexed are preserved, so they may occupy disk until deliberately managed.
 *
 * Return built incoming rows in order, including rows removed by policy; legacy
 * mode can also return duplicate IDs. This is NOT the retained union. In legacy
 * mode, write the deduplicated union after policy,
 * then log counts, clean files, and start downloading that same retained array.
 * Cache/cleanup adapters are synchronous; their return values are not awaited.
 * Download must return a promise: completion is not awaited, and rejection is
 * logged separately without rejecting an already successful sync.
 *
 * Synchronous adapter/start failures and listing rejection use a fixed log and
 * rethrow without rollback of prior writes or cleanup. The separate background
 * handler logs a fixed failure without exposing provider details.
 * Repeated syncs still run effects. Keep networking, cache access, cleanup,
 * downloads, and logging in this data-first effect shell; union and policy
 * projections remain separate from orchestration.
 *
 * @param {string | null | undefined} sessionId Picker session; falsy values skip after the token guard.
 * @param {GooglePhotoSyncOptions} [options={}] Defaults apply only to undefined adapter values.
 * @returns {Promise<GooglePhotoSyncRow[]>} Built incoming rows, not persisted pool size or download completion.
 * @throws {unknown} Rejects on options, authentication, listing, projection, or synchronous effect failures.
 */
async function syncGoogleAlbum(sessionId, {
  poolPolicy,
  now = new Date(),
  listMediaItems = listPickerMediaItems,
  readCache = getCachedMediaItems,
  writeCache = writeCachedMediaItems,
  cleanMediaFiles = cleanOrphanedMediaFiles,
  downloadMediaItems = downloadSyncMediaItems,
  withReferenceInventory,
  readReviewProtectedIds
} = {}) {
  try {
    const ownerEpoch = googleAuthorizationEpoch;
    assertPickerOwner(ownerEpoch);
    if (!tokens.accessToken && listMediaItems === listPickerMediaItems) {
      throw new Error('Google Photos Service: No active token session.');
    }

    if (!sessionId) {
      console.log('Google Photos Service: No sessionId provided, skipping sync.');
      return [];
    }

    console.log('Google Photos Service: Syncing selected items...');
    const { mediaItems } = await listMediaItems(sessionId);
    assertPickerOwner(ownerEpoch);

    const defaultCache = readCache === getCachedMediaItems && writeCache === writeCachedMediaItems;
    const manualSync = Boolean(process.env.LUMINA_MANUAL_FEEDS_DIR) && defaultCache;
    const selected = manualSync && Array.isArray(mediaItems) ? mediaItems.filter(item => {
      const mime = getPickerItemMimeType(item);
      return !mime || mime.startsWith('image');
    }) : [];
    if (selected.some(item => typeof item?.id !== 'string' || !item.id || item.id !== item.id.trim())) {
      throw new Error('Invalid Picker media ID');
    }
    const selectedIds = new Set(selected.map(item => item.id));
    if (manualSync && selectedIds.size !== selected.length) throw new Error('Duplicate selected media identity');
    const publish = inventory => {
      if (manualSync && (!inventory || inventory.status !== 'available' || inventory.complete !== true
        || !Array.isArray(inventory.googleIds) || inventory.googleIds.length > 40000
        || inventory.googleIds.some(id => !isManualReference({source:'google',id})))) {
        throw new Error('Manual feed reference inventory unavailable.');
      }
      const referencedIds = new Set(manualSync ? inventory.googleIds : []);
      const observedCache = defaultCache ? readPickerSyncCache() : null;
      const rawItems = observedCache?.rows ?? [];
      let protectedIds = referencedIds;
      if (readReviewProtectedIds !== undefined) {
        if (!manualSync || typeof readReviewProtectedIds !== 'function') throw new Error('Review owner unavailable.');
        const additional = readReviewProtectedIds();
        if (!(additional instanceof Set) || [...additional].some(id => typeof id !== 'string')) throw new Error('Review owner unavailable.');
        protectedIds = new Set([...referencedIds,...additional]);
        if (!pickerSelectionIsNew([...selectedIds],rawItems,protectedIds)) return PICKER_REVIEW_REQUIRED;
        // ponytail: retain alias owners rather than building a second identity index.
        const aliases = projectCachedIdentityRows(rawItems,{includeSourceAliases:true}).flatMap(row => {
          const ids = row.identitySourceUrls.map(getPossibleGoogleProxyId).filter(id => id && id !== row.id);
          return ids.length ? [row.id,...ids] : [];
        });
        protectedIds = new Set([...protectedIds,...aliases]);
      }
      const partition = manualSync ? partitionManualSync(rawItems, selectedIds) : null;
      const cachedItems = partition ? partition.active
        : observedCache ? projectCachedMediaItems(rawItems) : readCache();
      const existingById = new Map(cachedItems.map((item) => [item.id, item]));

      const syncedItems = [];
      if (mediaItems && Array.isArray(mediaItems)) {
        for (const item of mediaItems) {
          const mimeType = getPickerItemMimeType(item);
          if (mimeType && !mimeType.startsWith('image')) continue;

          const existing = existingById.get(item.id) || {};
          assertSourceReviewResolved(existing);
          const nextItem = buildCachedMediaItem(item, sessionId, existing, now);
          syncedItems.push(nextItem);
        }
      }

      const mergedItems = mergeSyncedMediaItems(syncedItems, cachedItems);
      // ponytail: unresolved source reversal is protected by the existing retention predicate.
      const retained = applyPoolPolicy(now, poolPolicy,
        photo => hasGoogleSourceUndo(photo) || (typeof photo?.id === 'string' && protectedIds.has(photo.id)))(mergedItems);
      const cachedItemsToKeep = partition ? [...retained, ...partition.preserved] : retained;
      if (observedCache) {
        // ponytail: reject an observed change, without claiming cross-process CAS.
        const before = observedCache.bytes, after = readPickerSyncCache().bytes;
        if (before === null ? after !== null : after === null || !before.equals(after)) {
          throw new Error('Photo cache changed; sync not confirmed.');
        }
      }
      writeCache(cachedItemsToKeep);
      console.log(
        'Google Photos Service: Picker sync: '
        + `incoming=${syncedItems.length}, existing=${cachedItems.length}, `
        + `merged=${mergedItems.length}, retained=${cachedItemsToKeep.length}, `
        + `policyDropped=${mergedItems.length - retained.length}.`
      );

      // Missing rows can still have local files worth preserving; do not invent a row.
      if (!partition || partition.preserved.length === 0) {
        const filesToKeep = protectedIds.size
          ? [...cachedItemsToKeep, ...[...protectedIds].map(id => ({id}))] : cachedItemsToKeep;
        if (defaultCache && cleanMediaFiles === cleanOrphanedMediaFiles) {
          // ponytail: only rows observed before this sync can authorize local cleanup.
          const indexedIds = new Set(cachedItems.map(item => item.id).filter(isLocalMediaId));
          cleanOrphanedMediaFiles(filesToKeep,indexedIds);
        } else cleanMediaFiles(filesToKeep);
      }
      downloadMediaItems(partition ? retained : cachedItemsToKeep, new Set(syncedItems.map((item) => item.id))).catch(() => {
        console.error('Google Photos Service: Background download failed.');
      });
      return syncedItems;
    };

    const result = manualSync ? withPickerReferenceInventory(withReferenceInventory,publish) : publish(null);
    if (result === PICKER_REVIEW_REQUIRED) throw pickerReviewRequired();
    return result;
  } catch (err) {
    console.error('Google Photos Service: Picker session sync failed.');
    throw err;
  }
}

/**
 * Repair only the media selected in one explicit Picker session.
 *
 * Unlike normal sync this never applies pool retention or removes files. It
 * preserves every raw cache row and refreshes only provider access fields in the
 * unique selected row, refusing malformed caches and ambiguous identities. A
 * byte comparison immediately before writing rejects observed stale snapshots;
 * it is not a cross-process transaction. Only selected rows are downloaded.
 * Results report local-file presence after the downloader, not image validity.
 * @param {string} sessionId
 * @param {{listMediaItems?: (id: string) => Promise<{mediaItems?: unknown[]}>, downloadMediaItems?: (rows: GooglePhotoSyncRow[], ids: Set<string>, options: {preserveExisting: boolean}) => Promise<void>, withReferenceInventory?: Function, readReviewProtectedIds?: () => Set<string>}} [options]
 * @returns {Promise<Array<{id: string; filename: string; localStatus: 'nonempty'|'missing'|'unavailable'}>>}
 */
async function recoverSelectedGooglePhotosMedia(sessionId, {
  listMediaItems = listPickerMediaItems,
  downloadMediaItems = downloadSyncMediaItems,
  withReferenceInventory,
  readReviewProtectedIds
} = {}) {
  const ownerEpoch = googleAuthorizationEpoch;
  assertPickerOwner(ownerEpoch);
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('Picker session required');
  if (!tokens.accessToken && listMediaItems === listPickerMediaItems) {
    throw new Error('Google Photos Service: No active token session.');
  }

  const listed = await listMediaItems(sessionId);
  assertPickerOwner(ownerEpoch);
  if (!Array.isArray(listed?.mediaItems)) throw new Error('Picker media list unavailable');
  const selected = listed.mediaItems.filter(item => {
    const mime = getPickerItemMimeType(item);
    return !mime || mime.startsWith('image');
  });
  const ids = selected.map(item => item?.id);
  if (ids.some(id => typeof id !== 'string' || !id || id !== id.trim())) throw new Error('Invalid Picker media ID');
  ids.forEach(requireLocalMediaId);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate selected media identity');
  if (selected.length === 0) return [];

  const publish = inventory => {
    const originalText = fs.existsSync(CACHE_PATH) ? fs.readFileSync(CACHE_PATH, 'utf8') : '[]';
    const rawRows = JSON.parse(originalText);
    if (!Array.isArray(rawRows)) throw new Error('Invalid photo cache');
    if (readReviewProtectedIds !== undefined) {
      if (!inventory || inventory.status !== 'available' || inventory.complete !== true || !Array.isArray(inventory.googleIds)
        || inventory.googleIds.some(id => typeof id !== 'string') || typeof readReviewProtectedIds !== 'function') {
        throw new Error('Review owner unavailable.');
      }
      const additional = readReviewProtectedIds();
      if (!(additional instanceof Set) || [...additional].some(id => typeof id !== 'string')) throw new Error('Review owner unavailable.');
      if (!pickerSelectionIsNew(ids,rawRows,new Set([...inventory.googleIds,...additional]))) return PICKER_REVIEW_REQUIRED;
    }
    const recovered = selected.map(item => {
      const matches = rawRows.flatMap((row, index) => row?.id === item.id
        || (typeof row?.id === 'string' && row.id.trim() === item.id) ? [index] : []);
      if (matches.length > 1) throw new Error('Photo cache occurrence unavailable or ambiguous');
      const index = matches[0];
      if (index !== undefined && rawRows[index].id !== item.id) throw new Error('Photo cache occurrence unavailable or ambiguous');
      const existing = index === undefined ? {} : rawRows[index];
      assertSourceReviewResolved(existing);
      const fresh = buildCachedMediaItem(item, sessionId, existing);
      const row = index === undefined ? fresh : {
        ...existing,
        googleBaseUrl: fresh.googleBaseUrl,
        googlePickerSessionId: fresh.googlePickerSessionId,
        googleBaseUrlFetchedAt: fresh.googleBaseUrlFetchedAt
      };
      return { index, row };
    });
    const updatesByIndex = new Map(recovered.filter(entry => entry.index !== undefined).map(({ index, row }) => [index, row]));
    const updatedRows = rawRows.map((row, index) => updatesByIndex.get(index) ?? row);
    const appendedRows = recovered.filter(entry => entry.index === undefined).map(entry => entry.row);
    const currentText = fs.existsSync(CACHE_PATH) ? fs.readFileSync(CACHE_PATH, 'utf8') : '[]';
    if (currentText !== originalText) throw new Error('Photo cache changed during recovery; retry with a fresh selection');
    writeCachedMediaItems([...updatedRows, ...appendedRows]);
    return recovered;
  };
  const recovered = readReviewProtectedIds === undefined ? publish(null) : withPickerReferenceInventory(withReferenceInventory,publish);
  if (recovered === PICKER_REVIEW_REQUIRED) throw pickerReviewRequired();
  await downloadMediaItems(recovered.map(entry => entry.row), new Set(ids), { preserveExisting: true });
  return selected.map(item => ({
    id: item.id,
    filename: typeof item.mediaFile?.filename === 'string' ? item.mediaFile.filename.trim().slice(0, 255) : '',
    localStatus: inspectLocalMedia(item.id)
  }));
}

const isNonMockGoogleValue = value => typeof value === 'string' && value.trim() === value && !!value && !value.startsWith('MOCK_');
const quickSetupRequired = () => Object.assign(new Error('Google credentials or authorization are incomplete.'),{code:'GOOGLE_QUICK_SETUP_REQUIRED'});

/**
 * Create a synthetic or authenticated Picker session from service-owned state.
 *
 * A falsy access token rejects before refresh, even with a refresh token.
 * A MOCK_ access token resolves a synthetic session using one clock read,
 * without checking expiry, refreshing, requesting, or mutating token state.
 * Otherwise await getValidToken() before POSTing an empty JSON object.
 * Successful response JSON is awaited and returned without shape validation.
 *
 * Guard, native startsWith, synthetic clock, and token-resolution failures
 * reject outside the request catch; token resolution keeps its own effects.
 * Request, unsuccessful-status body reads, and JSON failures enter the catch,
 * which logs a fixed message and rethrows the original value.
 * Authentication, clock, network, token refresh, and logging stay in this
 * effectful service shell; this is not a pure projection or validity guarantee.
 *
 * @param {{requireCompleteAuthorization?: boolean}} [options]
 * @returns {Promise<unknown>} Synthetic session or unvalidated response JSON.
 * @throws {unknown} Rejects on missing access token or branch-specific failures.
 */
async function createPickerSession({requireCompleteAuthorization = false} = {}) {
  const ownerEpoch = googleAuthorizationEpoch;
  assertPickerOwner(ownerEpoch);
  if (!tokens.accessToken) {
    throw new Error('Google Photos Service: No active token session.');
  }

  if (requireCompleteAuthorization && !isNonMockGoogleValue(tokens.accessToken)) throw quickSetupRequired();
  if (tokens.accessToken.startsWith('MOCK_')) {
    return {
      id: 'MOCK_SESSION_ID_' + Date.now(),
      pickerUri: '/api/auth/google/sandbox-callback',
      mediaItemsSet: false
    };
  }

  const token = await getValidToken();
  assertPickerOwner(ownerEpoch);
  if (requireCompleteAuthorization && !isNonMockGoogleValue(token)) throw quickSetupRequired();
  try {
    const res = await fetch('https://photospicker.googleapis.com/v1/sessions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });

    assertPickerOwner(ownerEpoch);
    if (!res.ok) {
      const errText = await res.text();
      assertPickerOwner(ownerEpoch);
      throw new Error(`Google Picker Session API failed (${res.status}): ${errText}`);
    }

    const session = await res.json();
    assertPickerOwner(ownerEpoch);
    return session;
  } catch (err) {
    console.error('Google Photos Service: Failed to create picker session.');
    throw err;
  }
}

/** Start a Picker session on an explicit request using the saved authorization.
 * Refresh only the short-lived access token when needed; never persist or rotate
 * the saved refresh token. Quick import can require complete, non-mock setup;
 * explicit reviewed selection and recovery retain their existing contract.
 * @param {{requireCompleteAuthorization?: boolean}} [options]
 * @returns {Promise<unknown>} Picker session returned by the provider.
 */
async function createPickerSessionUsingSavedAuthorization({requireCompleteAuthorization = false} = {}) {
  const ownerEpoch = googleAuthorizationEpoch;
  const requireSetup = (requireAccess = false) => {
    if (requireCompleteAuthorization && (![credentials.clientId,credentials.clientSecret,tokens.refreshToken].every(isNonMockGoogleValue)
      || ((requireAccess || tokens.accessToken) && !isNonMockGoogleValue(tokens.accessToken)))) throw quickSetupRequired();
  };
  requireSetup();
  // A normal refresh owns the provider temporarily; join it before checking ownership.
  if (pendingRefresh) await pendingRefresh;
  assertPickerOwner(ownerEpoch);
  if (!tokens.accessToken) await getValidToken();
  assertPickerOwner(ownerEpoch);requireSetup(true);
  return createPickerSession({requireCompleteAuthorization});
}

/**
 * Retrieve a synthetic or authenticated Picker session by its supplied id.
 *
 * Native startsWith dispatch happens before authentication or request handling.
 * MOCK_ ids resolve a fresh synthetic record without token, clock, or network
 * effects. Otherwise await getValidToken(), including refresh-token-only state,
 * then interpolate the id verbatim into the authenticated GET URL.
 * Successful response JSON is awaited and returned without shape validation.
 *
 * Input dispatch and token-resolution failures reject outside the request catch;
 * token resolution retains its own refresh, mutation, and logging effects.
 * Request, unsuccessful-status, and JSON failures log a fixed message and
 * rethrow the original value. HTTP failure bodies are not read.
 * Nullish thrown values are also rethrown without exposing identifiers.
 * Authentication, clock, network, token refresh, and logging remain in this
 * effectful service shell; this is not a pure projection or validity guarantee.
 *
 * @param {string} sessionId Picker id; MOCK_ bypasses authentication.
 * @returns {Promise<unknown>} Synthetic record or unvalidated response JSON.
 * @throws {unknown} Rejects on input dispatch, token, or request failures.
 */
async function getPickerSession(sessionId) {
  if (sessionId.startsWith('MOCK_')) {
    return {
      id: sessionId,
      pickerUri: '/api/auth/google/sandbox-callback',
      mediaItemsSet: true
    };
  }

  const token = await getValidToken();
  try {
    const res = await fetch(`https://photospicker.googleapis.com/v1/sessions/${sessionId}`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json'
      }
    });

    if (!res.ok) {
      throw new Error(`Google Picker GET session failed (${res.status})`);
    }

    return await res.json();
  } catch (err) {
    console.error('Google Photos Service: Failed to get Picker session.');
    throw err;
  }
}

/**
 * List synthetic items or accumulate every page of a selected Picker session.
 *
 * Native startsWith dispatch precedes authentication and the request catch.
 * MOCK_ ids resolve fresh synthetic rows without token, clock, or network
 * effects. Otherwise await getValidToken() once, including refresh-token-only
 * state, and reuse that token across sequential default-GET requests.
 * Session ids and truthy page tokens are encoded with encodeURIComponent;
 * pageSize=50 is a request size, not a total-item limit. Await each JSON body
 * before requesting the next page. Append array-valued mediaItems in page order,
 * retaining duplicates and raw element references without item validation. A
 * missing field is an empty page; malformed page/list shapes reject. Continue while
 * nextPageToken is truthy, with native coercion and no cycle or page bound.
 *
 * Input dispatch and token-resolution failures reject outside the catch.
 * Encoding, request, HTTP and JSON failures discard the accumulated result.
 * They log and throw a fixed diagnostic with only a validated HTTP status when
 * available: no provider body or exception details are exposed. An unread error
 * body is requested to cancel without waiting when possible. No partial result is returned. Authentication,
 * network, token mutation, and logging remain in this effectful service shell.
 *
 * @param {string} sessionId Picker id; MOCK_ bypasses authentication.
 * @returns {Promise<{mediaItems: unknown[]}>} Fresh array of synthetic or unvalidated selected items.
 * @throws {unknown} Rejects on input dispatch, token, or page failures; no partial result.
 */
async function listPickerMediaItems(sessionId) {
  if (sessionId.startsWith('MOCK_')) {
    const mockItems = [];
    const picsumBase = 'https://picsum.photos/id';
    const mockIds = [10, 15, 29, 37, 43, 48, 54, 57, 62, 76, 85, 93, 104, 116, 122];
    mockIds.forEach((id) => {
      mockItems.push({
        id: `MOCK_MEDIA_ITEM_${id}`,
        baseUrl: `${picsumBase}/${id}/2560/1440`,
        mimeType: 'image/jpeg'
      });
    });
    return { mediaItems: mockItems };
  }

  const token = await getValidToken();
  const mediaItems = [];
  let pageToken = '', failureStatus = null;
  
  try {
    do {
      let url = `https://photospicker.googleapis.com/v1/mediaItems?sessionId=${encodeURIComponent(sessionId)}&pageSize=50`;
      if (pageToken) {
        url += `&pageToken=${encodeURIComponent(pageToken)}`;
      }

      const res = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json'
        }
      });

      if (!res.ok) {
        const status = res.status;
        failureStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
        try { Promise.resolve(res.body?.cancel?.()).catch(() => {}); } catch { /* The error body is never needed. */ }
        throw new Error('Google Picker media listing failed.');
      }

      const data = await res.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || (data.mediaItems !== undefined && !Array.isArray(data.mediaItems))) {
        throw new Error('Invalid Picker page.');
      }
      mediaItems.push(...(data.mediaItems ?? []));
      pageToken = data.nextPageToken;
    } while (pageToken);

    return { mediaItems };
  } catch {
    const message = failureStatus === null ? 'Google Picker media listing failed.' : `Google Picker media listing failed (HTTP ${failureStatus}).`;
    console.error('Google Photos Service: Failed to list picker media items:', message);
    throw new Error(message);
  }
}

/**
 * Delete a Picker session or acknowledge a synthetic no-op.
 *
 * Native startsWith dispatch precedes authentication and the request catch.
 * MOCK_ ids resolve true without token, clock, or network effects. Real ids
 * await getValidToken(), including refresh-token-only state, outside the catch.
 * Interpolate the id verbatim into one DELETE request with only a Bearer
 * authorization header; no request body or response body is read.
 *
 * Return response.ok directly: Fetch responses supply a boolean, but malformed
 * adapters are not validated or coerced. HTTP failures resolve false silently.
 * Request/property-access failures log and resolve false without rolling back
 * refreshed tokens. Input dispatch and authentication failures instead reject.
 * Nullish thrown values also resolve false with a fixed legacy error log.
 * Network, authentication, and logging stay in this effectful shell;
 * repeated real calls issue new requests, not a cached or idempotent guarantee.
 *
 * Private review cleanup supplies an owner epoch and abort signal: it validates
 * the ID, rechecks that epoch after token acquisition, encodes the path and
 * refuses redirects. The legacy caller retains its original behavior.
 * @param {string} sessionId Picker id; MOCK_ bypasses authentication.
 * @param {{ownerEpoch?:number, signal?:AbortSignal}} [options]
 * @returns {Promise<boolean>} Synthetic acknowledgement, Fetch ok flag, or handled failure.
 * @throws {unknown} Rejects on input dispatch, authentication, or error-handler failure.
 */
async function deletePickerSession(sessionId, options) {
  const ownerEpoch = options?.ownerEpoch, signal = options?.signal;
  const review = ownerEpoch !== undefined;
  if (review) {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 1024 || !sessionId.isWellFormed()
      || sessionId !== sessionId.trim() || sessionId === '.' || sessionId === '..'
      || [...sessionId].some(char => char === '/' || char === '\\' || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      throw new Error('Google review cleanup unavailable.');
    }
    signal?.throwIfAborted(); assertPickerOwner(ownerEpoch);
  }
  if (sessionId.startsWith('MOCK_')) return true;

  const token = await getValidToken();
  if (review) { signal?.throwIfAborted(); assertPickerOwner(ownerEpoch); }
  try {
    const id = review ? encodeURIComponent(sessionId) : sessionId;
    const res = await fetch(`https://photospicker.googleapis.com/v1/sessions/${id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` },
      ...(review ? {redirect:'error',signal} : {})
    });
    if (review) { signal?.throwIfAborted(); assertPickerOwner(ownerEpoch); }
    return review ? res.ok === true : res.ok;
  } catch {
    if (!review) console.error('Google Photos Service: Failed to delete Picker session.');
    return false;
  }
}

/** Best-effort cleanup for a session owned by one private review; no retry queue.
 * @param {string} sessionId @param {number} ownerEpoch @returns {Promise<boolean>} */
async function deletePickerReviewSession(sessionId, ownerEpoch) {
  if (!Number.isSafeInteger(ownerEpoch) || ownerEpoch < 0) return false;
  try { return await withReviewDeadline(undefined, signal => deletePickerSession(sessionId,{ownerEpoch,signal})); }
  catch { return false; }
}

/**
 * Resolve a Google Photos media id to a content URL on demand.
 *
 * Synthetic `MOCK_` ids map to a Picsum fixture URL without authentication or
 * network access. Other ids use a valid Google token to request the media-item
 * resource, require its `baseUrl`, and compose a content URL with the supplied
 * render options. Authentication, fetch, and logging remain effectful here;
 * failures are logged and rethrown.
 *
 * @param {string} mediaItemId Stable Google Photos media-item id.
 * @param {GooglePhotoRenderOptions} [renderOptions={}] Optional content dimensions and crop directive.
 * @returns {Promise<string>} A mock fixture URL or rendered Google Photos content URL.
 */
async function refreshMediaItemUrl(mediaItemId, renderOptions = {}) {
  if (mediaItemId.startsWith('MOCK_')) {
    const idNum = mediaItemId.replace('MOCK_MEDIA_ITEM_', '');
    return `https://picsum.photos/id/${idNum}/2560/1440`;
  }

  try {
    const token = await getValidToken();
    const url = `https://photoslibrary.googleapis.com/v1/mediaItems/${mediaItemId}`;
    
    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json'
      }
    });

    if (!res.ok) {
      throw new Error(`Failed to retrieve media item, status=${res.status}`);
    }

    const item = await res.json();
    if (!item.baseUrl) {
      throw new Error('Google Photos Service: API returned media item without baseUrl');
    }

    return buildGooglePhotoContentUrl(item.baseUrl, renderOptions);
  } catch (err) {
    console.error('Google Photos Service: Failed to refresh media URL.');
    throw err;
  }
}

/**
 * Resolve and return image bytes for a Google Photos media item.
 *
 * A non-empty local file is returned immediately, using cached MIME metadata
 * or `image/jpeg`; an empty file is a cache miss and fetched again. Read-only
 * cache lookup follows id/path safety checks but precedes local-file checks.
 * A missing metadata row does not block a local read. Before a remote fetch,
 * raw cache identity is checked for ambiguity; this is a point-in-time check.
 * Non-empty hits return the original Buffer without reading render
 * options, authenticating, checking base-URL age, or fetching remote content.
 * MIME selection uses truthiness, not validation. Repeated calls read anew.
 *
 * Empty files remain cache misses after a warning; read failures warn and
 * continue to the authenticated fetch path. Cache lookup, path construction,
 * and existence-check failures instead reject before authentication, outside
 * the local-file catch. Nullish read failures also follow the fetch fallback;
 * failures in its catch's warning handler still reject. Prior effects are
 * not rolled back. Invalid ids and unsafe targets reject before cache or
 * network effects; unsafe-path failures never fall through to remote retrieval.
 * Descriptor access rejects links/nonregular/multiply-linked files and rechecks
 * after network awaits. With manual feeds enabled, an initially observed cache
 * row must still exist uniquely before remote fallback; remote content is
 * discarded if its source changes while that request is in flight. Removal or
 * an unavailable/ambiguous owner also refuses the old result.
 * An initially absent row may still be fetched on demand, but a newly appeared
 * owner or file refuses the old result and an absent file is published no-replace.
 * This is not an ABA guard, durable identity, or coordination of independent writers.
 * Configured ancestry must remain trusted against local
 * directory replacement; this is not a concurrent local-attacker sandbox.
 * Byte publication stages and renames a complete file; failed staging/publication
 * preserves prior target bytes (or absence/emptiness), not metadata/token effects.
 *
 * Otherwise await authentication before preparing deduplicated content-URL candidates.
 * A truthy Picker session triggers refresh only when its base URL is absent
 * or stale (inclusive 55-minute TTL). The refreshed base is tried first. The
 * original cached base can follow an ordinary own refresh, but is suppressed
 * when that refresh observes a newer source in either mode.
 * Retain only truthy, exact-unique URLs in first-occurrence order; differing
 * strings are not canonicalized. Render options are forwarded unchanged.
 *
 * Picker refresh, persistence, and refreshed-URL projection failures warn and
 * can fall through to the original cached base only while the observed source
 * remains unchanged. An ambiguous or malformed Picker identity rejects instead
 * of falling back.
 * The freshness check is outside that catch; its clock
 * failures reject without this warning. Warning-handler failures also reject.
 * Prior cache/token effects are not rolled back.
 * Cached-base projection is outside the catch and may reject after a handled
 * refresh failure. Only an empty candidate list awaits on-demand media URL
 * resolution, which can authenticate again; its rejection prevents retrieval.
 * No content request starts until preparation completes.
 *
 * Retrieve candidates sequentially with the current token for each attempt (or
 * empty headers for synthetic MOCK_ ids). Only HTTP non-ok responses advance
 * to the next candidate; their bodies are not read. Thrown fetch, arrayBuffer,
 * Buffer conversion, write, and header-access failures reject immediately,
 * without another candidate or final refresh. Successful responses decode via
 * Buffer.from and reject empty bytes. Real-item bytes are cached only for the
 * default 2560x1440 non-cropped render, before reading the content-type header;
 * other renders are returned without a new cache file. Existing files are
 * returned regardless of requested dimensions or their unknown provenance.
 * Each content attempt owns a15s headers-plus-body deadline. MIME selection uses truthiness without
 * validation: response header, original cached MIME, then image/jpeg.
 *
 * After all HTTP failures, a truthy cached Picker session permits one final
 * refresh only while original fallback remains allowed, and one retry if the
 * rendered URL or current token differs from the
 * previously attempted pair. The retry uses the current token and original MIME
 * hint. Attempts reject empty content before any file write. Authenticated
 * responses are discarded before publication or return if the captured
 * authorization epoch becomes stale.
 * Synthetic ids skip content authentication and byte writes, not necessarily
 * Picker authentication or metadata persistence.
 *
 * Final refresh/projection/request/decoding/write/header failures are caught
 * as the last error; a retry HTTP failure supplies a distinct status error.
 * A duplicate URL with the same token retains the last candidate HTTP error.
 * Exhaustion rejects
 * with a truthy last error verbatim; falsy caught values instead select the
 * media-specific fallback error. There is no retry after this final attempt,
 * no rollback of prior effects, and no additional logging in this catch.
 * Authentication, requests, file access, persistence, and logging remain in
 * this effectful service boundary, separate from pure cache/URL projections.
 *
 * @param {unknown} mediaItemIdInput Untrusted opaque Google Photos media-item id.
 * @param {GooglePhotoRenderOptions} [renderOptions={}] Optional content dimensions and crop directive.
 * @returns {Promise<GooglePhotoMediaBytes>} The fetched bytes and content type.
 * @throws {unknown} Rejects on unhandled cache, path, existence, warning, authentication, or retrieval failure.
 */
async function fetchMediaItemBytes(mediaItemIdInput, renderOptions = {}) {
  const mediaItemId = requireLocalMediaId(mediaItemIdInput);
  const localFilePath = getLocalMediaFilePath(mediaItemId);
  assertLocalMediaPath(localFilePath);
  const initialCache = process.env.LUMINA_MANUAL_FEEDS_DIR
    ? observeCachedRefreshItem(mediaItemId) : {row:findCachedMediaItem(mediaItemId), raw:null};
  let cachedItem = initialCache.row;
  const observesSource = Boolean(process.env.LUMINA_MANUAL_FEEDS_DIR);
  const initialFile = observesSource ? observeDownloadFile(mediaItemId) : null;
  if (initialFile?.status === 'unavailable') throw new Error('Google Photos media unavailable while loading.');
  const localFileExists = fs.existsSync(localFilePath);
  if (localFileExists) {
    try {
      const buffer = withLocalMediaFile(localFilePath, fs.constants.O_RDONLY, fd => fs.readFileSync(fd));
      if (buffer.length > 0) {
        return {
          buffer,
          contentType: cachedItem?.mimeType || 'image/jpeg'
        };
      }
      console.warn('Google Photos Service: Local cached file is empty; fetching again.');
    } catch (err) {
      if (mediaErrorCode(err) === 'UNSAFE_GOOGLE_MEDIA_PATH') throw err;
      console.warn('Google Photos Service: Failed to read local cached file; falling back to fetch.');
    }
  }

  // Existing local bytes remain viewable; check raw identity before remote access.
  if (!observesSource) cachedItem = observeCachedRefreshItem(mediaItemId).row;
  // Never replace a photo while its source undo is pending.
  assertSourceReviewResolved(cachedItem);
  const contentTypeHint = cachedItem?.mimeType || 'image/jpeg';
  const initiallyObserved = Boolean(observesSource && cachedItem);
  // ponytail: re-observe the existing owner or its absence, not a request ledger.
  const observeSource = () => {
    if (!observesSource) return null;
    try {
      const observed = observeCachedRefreshItem(mediaItemId);
      if (initiallyObserved && observed.row && observed.raw) return observed.raw;
      if (!initiallyObserved && !observed.row && !observed.raw) return null;
    } catch { /* unavailable or ambiguous */ }
    throw new Error('Google Photos source changed or unavailable while loading.');
  };
  const assertSourceUnchanged = before => {
    const after = observeSource();
    if (initiallyObserved && (!before || !sameCachedSource(before, after) || hasGoogleSourceUndo(after))) {
      throw new Error('Google Photos source changed or unavailable while loading.');
    }
  };
  const requiresAuth = !mediaItemId.startsWith('MOCK_');
  const mediaOwner = googleAuthorizationEpoch, sourceBeforeAuth = initiallyObserved ? initialCache.raw : null;
  let expectedSource = sourceBeforeAuth;
  let token = requiresAuth ? await getValidToken() : null;
  if (requiresAuth) { assertMediaOwner(mediaOwner); assertSourceUnchanged(sourceBeforeAuth); }

  const candidates = [];
  const seenCandidates = new Set();
  const attemptedTokens = new Map();
  const currentMediaToken = async () => {
    if (pendingRefresh) await pendingRefresh;
    const current = await getValidToken();
    assertMediaOwner(mediaOwner);
    return current;
  };
  const appendCandidate = (url) => {
    if (url && !seenCandidates.has(url)) {
      seenCandidates.add(url);
      candidates.push(url);
    }
  };

  let allowOriginal = true;
  if (cachedItem?.googlePickerSessionId && (!cachedItem.googleBaseUrl || isBaseUrlStale(cachedItem))) {
    assertSourceUnchanged(expectedSource);
    const beforeRefresh = expectedSource;
    let refreshSource = beforeRefresh;
    try {
      const {row:refreshedItem, superseded, source} = await refreshCachedMediaItem(mediaItemId);
      refreshSource = initiallyObserved ? source ?? beforeRefresh : null;
      assertSourceUnchanged(refreshSource);
      if (superseded) allowOriginal = false;
      if (refreshedItem?.googleBaseUrl) {
        appendCandidate(buildGooglePhotoContentUrl(refreshedItem.googleBaseUrl, renderOptions));
      }
    } catch (err) {
      assertSourceUnchanged(refreshSource);
      if (mediaErrorCode(err) === 'GOOGLE_PICKER_IDENTITY_UNCERTAIN') throw err;
      console.warn('Google Photos Service: Failed to refresh cached Picker item.');
    }
    expectedSource = refreshSource;
  }

  assertSourceUnchanged(expectedSource);
  if (cachedItem?.googleBaseUrl && allowOriginal) {
    appendCandidate(buildGooglePhotoContentUrl(cachedItem.googleBaseUrl, renderOptions));
    assertSourceUnchanged(expectedSource);
  }

  if (candidates.length === 0) {
    if (!allowOriginal) throw new Error('Google Photos source changed or unavailable while loading.');
    const observedSource = expectedSource;
    const resolvedUrl = await refreshMediaItemUrl(mediaItemId, renderOptions);
    assertSourceUnchanged(observedSource);
    appendCandidate(resolvedUrl);
  }

  if (requiresAuth) assertMediaOwner(mediaOwner);
  let lastError = null;
  // ponytail: infer cache eligibility from the rendered URL, without rereading options.
  const canonical = url => url.endsWith(`=w${DEFAULT_RENDER_WIDTH}-h${DEFAULT_RENDER_HEIGHT}`);
  const finishMedia = async (url, media, source) => {
    if (observesSource && !sameDownloadFile(initialFile,observeDownloadFile(mediaItemId))) {
      throw new Error('Google Photos media changed while loading.');
    }
    if (requiresAuth && canonical(url)) {
      if (observesSource && initialFile.status === 'absent') {
        const written = await writeNewLocalMediaFile(localFilePath,media.buffer,() => {
          assertMediaOwner(mediaOwner); assertSourceUnchanged(source);
        });
        if (!written) throw new Error('Google Photos media appeared while loading.');
        assertMediaOwner(mediaOwner); assertSourceUnchanged(source);
      } else {
        // ponytail: no await separates the final observation and existing atomic rename.
        assertSourceUnchanged(source);
        if (observesSource && !sameDownloadFile(initialFile,observeDownloadFile(mediaItemId))) {
          throw new Error('Google Photos media changed while loading.');
        }
        writeLocalMediaFile(localFilePath,media.buffer);
      }
    }
    return { buffer: media.buffer, contentType: media.response.headers.get('content-type') || contentTypeHint };
  };

  for (const candidateUrl of candidates) {
    const observedSource = expectedSource;
    assertSourceUnchanged(observedSource);
    if (requiresAuth) { token = await currentMediaToken(); assertSourceUnchanged(observedSource); }
    attemptedTokens.set(candidateUrl, token);
    const media = await fetchMediaContent(candidateUrl, requiresAuth ? { Authorization: `Bearer ${token}` } : {});
    if (requiresAuth) assertMediaOwner(mediaOwner);
    assertSourceUnchanged(observedSource);
    if (media.ok) return finishMedia(candidateUrl,media,observedSource);
    lastError = new Error(`Google Photos media fetch failed (${media.status})`);
  }

  if (cachedItem?.googlePickerSessionId && allowOriginal) {
    try {
      const {row:refreshedItem, source} = await refreshCachedMediaItem(mediaItemId);
      const observedSource = initiallyObserved ? source : null;
      assertSourceUnchanged(observedSource);
      const refreshedUrl = buildGooglePhotoContentUrl(refreshedItem?.googleBaseUrl, renderOptions);
      if (requiresAuth) { token = await currentMediaToken(); assertSourceUnchanged(observedSource); }
      if (refreshedUrl && (!seenCandidates.has(refreshedUrl) || attemptedTokens.get(refreshedUrl) !== token)) {
        const media = await fetchMediaContent(refreshedUrl, requiresAuth ? { Authorization: `Bearer ${token}` } : {});
        if (requiresAuth) assertMediaOwner(mediaOwner);
        assertSourceUnchanged(observedSource);
        if (media.ok) return finishMedia(refreshedUrl,media,observedSource);
        lastError = new Error(`Google Photos media fetch failed after picker refresh (${media.status})`);
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (requiresAuth) assertMediaOwner(mediaOwner);
  throw lastError || new Error(`Google Photos Service: Failed to fetch media bytes for item ${mediaItemId}.`);
}

/**
 * Return a fresh set of left-hand values absent from the right-hand set.
 * Preserve left insertion order and native Set membership (SameValueZero for
 * primitives, reference identity for objects), without mutating either input.
 * Values are retained by reference, not cloned. With ordinary Sets this is a
 * pure data-first projection; custom iteration/membership hooks remain caller
 * effects and their failures propagate without validation or recovery.
 *
 * @template T
 * @param {ReadonlySet<T>} setA Values to retain unless excluded.
 * @param {ReadonlySet<T>} setB Values to exclude.
 * @returns {Set<T>} Detached set in left-hand insertion order.
 */
const difference = (setA, setB) => new Set([...setA].filter(x => !setB.has(x)));

/**
 * Project entries whose platform-parsed basename is absent from the active ids.
 * path.parse(...).name removes directories and only the final extension;
 * active ids match exactly, without trimming, decoding, or case folding.
 * Return a fresh array of original entries, preserving duplicates and order
 * without mutating either input. Empty active ids retain every entry.
 *
 * This pure data-first projection performs no filesystem access or deletion.
 * Inputs are not validated or coerced; native container/path failures and
 * caller-owned iteration/method hook failures propagate unchanged.
 *
 * @param {ReadonlyArray<string>} allFiles Directory entries or path strings to inspect.
 * @param {ReadonlyArray<string>} activeIds Exact media ids that must be retained.
 * @returns {string[]} Detached ordered entries whose parsed basename is not active.
 * @throws {unknown} Native input/path or caller-owned hook failure.
 */
const getOrphanedFiles = (allFiles, activeIds) => {
  const activeSet = new Set(activeIds);
  const fileIds = new Set(allFiles.map(file => path.parse(file).name));
  const orphans = difference(fileIds, activeSet);
  return allFiles.filter(file => orphans.has(path.parse(file).name));
};

/** @param {unknown} value @returns {value is string} */
const isLocalMediaId = value => typeof value === 'string' && !!value && !/[^A-Za-z0-9_-]/.test(value);

/** Pure unknown-to-ID boundary; never run input coercion hooks.
 * @param {unknown} value
 * @returns {string}
 */
const requireLocalMediaId = (value) => {
  if (!isLocalMediaId(value)) {
    throw new TypeError('Invalid Google Photos media id');
  }
  return value;
};

/**
 * Project a safe opaque Google/fixture id to its unchanged local JPG filename.
 * No coercion, trimming or percent decoding; reject path/URL/control vocabulary.
 * The projection performs no filesystem access; I/O validates the actual target.
 * @param {unknown} mediaItemId Untrusted identifier.
 * @returns {string} Lexically confined local JPG path.
 * @throws {TypeError} Invalid Google Photos media id.
 */
const getLocalMediaFilePath = (mediaItemId) => {
  const id = requireLocalMediaId(mediaItemId);
  const filePath = path.join(MEDIA_DIR, `${id}.jpg`);
  if (path.dirname(path.resolve(filePath)) !== path.resolve(MEDIA_DIR)) {
    throw new TypeError('Invalid Google Photos media id');
  }
  return filePath;
};

const unsafeLocalMediaPath = () => Object.assign(new Error('Unsafe Google Photos local media path'), { code: 'UNSAFE_GOOGLE_MEDIA_PATH' });
/** @param {unknown} error */
const mediaErrorCode = error => error && typeof error === 'object' && 'code' in error ? error.code : undefined;
/** @param {import('fs').Stats} stat */
const isSingleMediaFile = stat => stat.isFile() && stat.nlink === 1;

// The configured ancestry is trusted against concurrent local replacement.
// Reject observed root links; no claim of an openat sandbox against local code.
const assertLocalMediaDirectory = () => {
  const root = fs.lstatSync(MEDIA_DIR);
  if (!root.isDirectory() || root.isSymbolicLink()) throw unsafeLocalMediaPath();
};
/** @param {string} filePath */
const assertLocalMediaPath = (filePath) => {
  assertLocalMediaDirectory();
  if (path.dirname(path.resolve(filePath)) !== path.resolve(MEDIA_DIR)) throw unsafeLocalMediaPath();
  try {
    if (!isSingleMediaFile(fs.lstatSync(filePath))) throw unsafeLocalMediaPath();
  } catch (error) {
    if (mediaErrorCode(error) !== 'ENOENT') throw error;
  }
};

/** Own one no-follow descriptor; validate before reading the visible cache.
 * O_NONBLOCK prevents a planted FIFO from blocking before fstat can reject it.
 * @template T
 * @param {string} filePath
 * @param {number} flags
 * @param {(fd: number) => T} operate
 * @returns {T}
 */
const withLocalMediaFile = (filePath, flags, operate) => {
  assertLocalMediaPath(filePath);
  let fd;
  try {
    fd = fs.openSync(filePath, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    if (!isSingleMediaFile(fs.fstatSync(fd))) throw unsafeLocalMediaPath();
    return operate(fd);
  } catch (error) {
    if (mediaErrorCode(error) === 'ELOOP') throw unsafeLocalMediaPath();
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};
/** Observe one safe local cache file without downloading or reading its contents.
 * A nonempty regular file is not proof of valid image bytes or provider access.
 * @param {unknown} mediaItemId
 * @returns {'nonempty'|'missing'|'unavailable'}
 */
const inspectLocalMedia = mediaItemId => {
  try {
    const filePath = getLocalMediaFilePath(mediaItemId);
    return withLocalMediaFile(filePath, fs.constants.O_RDONLY, fd => fs.fstatSync(fd).size > 0 ? 'nonempty' : 'missing');
  } catch (error) {
    if (mediaErrorCode(error) !== 'ENOENT') return 'unavailable';
    try { assertLocalMediaDirectory(); return 'missing'; }
    catch { return 'unavailable'; }
  }
};

/** Observe one local file for a same-process download admission. The stamp is
 * a change detector, not a cross-process lock or a guarantee of valid bytes. */
const observeDownloadFile = mediaItemId => {
  try {
    const filePath = getLocalMediaFilePath(mediaItemId);
    return withLocalMediaFile(filePath, fs.constants.O_RDONLY, fd => {
      const stat = fs.fstatSync(fd, { bigint: true });
      return { status: stat.size === 0n ? 'empty' : 'nonempty',
        stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String) };
    });
  } catch (error) {
    if (mediaErrorCode(error) !== 'ENOENT') return { status: 'unavailable' };
    try { assertLocalMediaDirectory(); return { status: 'absent' }; }
    catch { return { status: 'unavailable' }; }
  }
};

const sameDownloadFile = (before, after) => before.status === after.status && (
  before.status === 'absent' || (Array.isArray(before.stamp) && Array.isArray(after.stamp)
    && before.stamp.length === after.stamp.length && before.stamp.every((value, index) => value === after.stamp[index]))
);

/** Read a fresh unique raw source; unrelated malformed rows are not rewritten. */
const readDownloadSource = id => {
  let rows;
  try { rows = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')); }
  catch { throw new Error('Photo cache unavailable.'); }
  if (!Array.isArray(rows)) throw new Error('Photo cache unavailable.');
  const matches = rows.filter(row => typeof row?.id === 'string' && row.id.trim() === id);
  return matches.length === 1 && matches[0].id === id ? matches[0] : null;
};

// ponytail: one bounded thumbnail transform for local and private review bytes.
const toSmallJpeg = input => sharp(input, {limitInputPixels:40000000}).rotate()
  .resize({width:512,height:512,fit:'inside',withoutEnlargement:true}).jpeg({quality:80}).toBuffer();

/** Observe one legacy cache row and media file for an unfinished private review.
 * No provider access or writes. Stamps detect ordinary changes, not independent
 * writers or byte-identical ABA; neither a row nor a file proves ownership.
 * @param {string} mediaItemId
 */
function observeGoogleReviewOwners(mediaItemId) {
  const id = requireLocalMediaId(mediaItemId);
  const raw = readBoundedRegularFile(CACHE_PATH, {fsImpl:fs,maxBytes:8 * 1024 * 1024,allowMissing:true});
  const rows = raw === null ? [] : JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw));
  if (!Array.isArray(rows) || rows.length > 40000) throw new Error('Google review owner unavailable.');
  const projected = projectCachedIdentityRows(rows,{includeSourceAliases:true});
  if (ambiguousManualIds(rows).has(id) || ambiguousManualIds(projected).has(id)
    || projected.some(row => row.id !== id && row.identitySourceUrls.some(url => getPossibleGoogleProxyId(url) === id))) {
    throw new Error('Google review owner unavailable.');
  }
  const index = projected.findIndex(item => item.id === id);
  // ponytail: review and downloader use the same safe file observation.
  const media = observeDownloadFile(id);
  if (media.status === 'unavailable') throw new Error('Google review owner unavailable.');
  return {cache:index < 0 ? null : rows[index],media};
}

// ponytail: Gallery and private comparison share the same bounded local-file read.
const readLocalImageBytes = mediaItemId => withLocalMediaFile(getLocalMediaFilePath(mediaItemId), fs.constants.O_RDONLY, fd => {
  const size = fs.fstatSync(fd).size;
  if (size <= 0 || size > 20 * 1024 * 1024) throw new Error('Cached image unavailable.');
  return fs.readFileSync(fd);
});
const isJpeg = input => input.length >= 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff;
// Only common raster headers reach Sharp; in particular, do not parse SVG/XML here.
const isReviewImage = input => isJpeg(input) || (input.length >= 8 && input.toString('hex',0,8) === '89504e470d0a1a0a')
  || (input.length >= 6 && ['GIF87a','GIF89a'].includes(input.toString('latin1',0,6)))
  || (input.length >= 12 && input.toString('latin1',0,4) === 'RIFF' && input.toString('latin1',8,12) === 'WEBP');

// ponytail: preview and new-item publication validate the same provider shape.
const reviewPickerImage = item => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Google review unavailable.');
  const id = requireLocalMediaId(item.id);
  if (item.type !== 'PHOTO') throw new Error('Google review unavailable.');
  const file = item.mediaFile === undefined ? item : item.mediaFile;
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error('Google review unavailable.');
  const hints = [item.mimeType,file.mimeType].filter(value => value !== undefined);
  if (hints.some(value => typeof value !== 'string' || value.length > 256)
    || new Set(hints.map(value => value.trim().toLowerCase()).filter(Boolean)).size > 1
    || hints.some(value => value.trim() && !/^image\//i.test(value.trim()))) throw new Error('Google review unavailable.');
  return {id,file};
};

// Known cache aliases and local/comment/feed IDs are conflicts, not identity proof.
function reviewOccupiedIds(rows, protectedIds) {
  const projected = projectCachedIdentityRows(rows,{includeSourceAliases:true});
  const aliases = projected.flatMap(row => row.identitySourceUrls.map(getPossibleGoogleProxyId)).filter(Boolean);
  return new Set([...projected.map(row => row.id),...aliases,...ambiguousManualIds(rows),...ambiguousManualIds(projected),...protectedIds]);
}
function pickerSelectionIsNew(ids, rows, protectedIds) {
  const occupied = reviewOccupiedIds(rows,protectedIds);
  for (const id of ids) {
    if (occupied.has(id)) return false;
    const media = observeDownloadFile(id);
    if (media.status === 'unavailable') throw new Error('Review owner unavailable.');
    if (media.status !== 'absent') return false;
  }
  return true;
}

/** Append selected items with no observed legacy owner in one cache publication.
 * `protectedIds` is the caller's synchronous inventory of known owners; an
 * unconfigured feed inventory is unknown and must be disclosed by the caller.
 * Existing rows/files and protected IDs are left for individual review. No
 * cleanup or download occurs here. Independent writers are not fenced.
 * @param {any[]} items @param {string} sessionId @param {number} ownerEpoch
 * @param {Set<string>} protectedIds
 */
function appendReviewedNewMediaItems(items, sessionId, ownerEpoch, protectedIds) {
  if (!Number.isSafeInteger(ownerEpoch) || ownerEpoch < 0 || !Array.isArray(items) || items.length > 2000
    || !(protectedIds instanceof Set) || [...protectedIds].some(id => typeof id !== 'string')) {
    throw new Error('Review publication unavailable.');
  }
  assertPickerOwner(ownerEpoch);
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 1024 || !sessionId.isWellFormed()) {
    throw new Error('Review publication unavailable.');
  }
  const selected = items.map(item => {
    if (item?.type === 'VIDEO') return {id:requireLocalMediaId(item.id),item,video:true};
    return {...reviewPickerImage(item),item,video:false};
  });
  const ids = selected.map(({id}) => id);
  if (ids.some(id => id.length > 1024) || new Set(ids).size !== ids.length) throw new Error('Review publication unavailable.');
  const read = () => readBoundedRegularFile(CACHE_PATH,{fsImpl:fs,maxBytes:8 * 1024 * 1024,allowMissing:true});
  const original = read();
  const text = original === null ? null : new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(original);
  const rows = text === null ? [] : JSON.parse(text);
  if (!Array.isArray(rows) || rows.length > 40000) throw new Error('Review publication unavailable.');
  const occupied = reviewOccupiedIds(rows,protectedIds);
  const reviewIndexes = [];
  // ponytail: one cache observation and one rename cover the entire selection.
  const additions = selected.filter(({id,video},index) => {
    if (video) return false;
    if (occupied.has(id)) { reviewIndexes.push(index); return false; }
    const media = observeDownloadFile(id);
    if (media.status === 'unavailable') throw new Error('Review publication unavailable.');
    if (media.status !== 'absent') { reviewIndexes.push(index); return false; }
    return true;
  }).map(({item}) => buildCachedMediaItem(item,sessionId));
  if (rows.length + additions.length > 40000 || additions.some(row => !isTrustedGoogleMediaUrl(row.googleBaseUrl))
    || Buffer.byteLength(JSON.stringify([...rows,...additions],null,2),'utf8') > 8 * 1024 * 1024) {
    throw new Error('Review publication unavailable.');
  }
  if (additions.length) {
    // ponytail: validate only when this review will actually rewrite the cache.
    if (text !== null && !safeCurationCache(text)) throw new Error('Review publication unavailable.');
    const current = read();
    if (original === null ? current !== null : current === null || !original.equals(current)) {
      throw new Error('Review cache changed.');
    }
    assertPickerOwner(ownerEpoch);
    writeCachedMediaItems([...rows,...additions]);
  }
  return {rows:additions,reviewIndexes,nonPhotos:selected.filter(({video}) => video).length};
}

// Reject malformed historical access fields before creating or consuming a receipt.
// This is not authenticity: the configured cache owner remains trusted.
const restorableGoogleSource = row => {
  if (!validStoredGoogleSource(row)) return false;
  const optional = (key,valid) => !Object.hasOwn(row,key) || row[key] === null || valid(row[key]);
  const session = value => typeof value === 'string' && value === value.trim()
    && ![...value].some(char => char === '/' || char === '\\' || char.codePointAt(0) < 32 || char.codePointAt(0) === 127);
  return optional('googleBaseUrl',value => value === '' || (typeof value === 'string'
      && value === value.trim() && isTrustedGoogleMediaUrl(value)))
    && optional('googlePickerSessionId',session);
};

// ponytail: compare bytes at the existing file owner, not a new recovery ledger.
const observeReviewImage = id => {
  const before = observeDownloadFile(id);
  if (before.status === 'absent') return {observation:before,digest:'absent'};
  if (before.status !== 'nonempty') throw new Error('Review publication unavailable.');
  const bytes = readLocalImageBytes(id), after = observeDownloadFile(id);
  if (!sameDownloadFile(before,after)) throw new Error('Review image changed.');
  return {observation:after,digest:createHash('sha256').update(bytes).digest('hex')};
};

/** Synchronous admission for a reviewed row or an explicitly observed absence.
 * The caller owns comment/feed/media revalidation and must keep its admission
 * synchronous. The final byte check is not a fence against independent writers.
 * @param {string} id @param {number} ownerEpoch @param {unknown} expectedRow
 * @param {(row:Record<string,any>|null, mediaDigest:string) => Record<string,any>|symbol|null} transform
 */
function mutateReviewedExistingRow(id, ownerEpoch, expectedRow, transform) {
  requireLocalMediaId(id);
  if (!Number.isSafeInteger(ownerEpoch) || ownerEpoch < 0 || typeof transform !== 'function') throw new Error('Review publication unavailable.');
  assertPickerOwner(ownerEpoch);
  const read = () => readBoundedRegularFile(CACHE_PATH,{fsImpl:fs,maxBytes:8 * 1024 * 1024,allowMissing:true});
  const original = read();
  const text = original === null ? null : new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(original);
  // ponytail: reuse curation's whole-cache admission before rewriting a reviewed source.
  if (text !== null && !safeCurationCache(text)) throw new Error('Review publication unavailable.');
  const rows = text === null ? [] : JSON.parse(text);
  if (!Array.isArray(rows) || rows.length > 40000) throw new Error('Review publication unavailable.');
  const projected = projectCachedIdentityRows(rows,{includeSourceAliases:true});
  if (ambiguousManualIds(rows).has(id) || ambiguousManualIds(projected).has(id)
    || projected.some(row => row.id !== id && row.identitySourceUrls.some(url => getPossibleGoogleProxyId(url) === id))) {
    throw new Error('Review publication unavailable.');
  }
  const index = projected.findIndex(row => row.id === id), row = index < 0 ? null : rows[index];
  if (expectedRow === null ? index >= 0 : index < 0 || row?.id !== id || !isDeepStrictEqual(row,expectedRow)
    || !sameGoogleSourceObservation(row,projected[index])) throw new Error('Review changed.');
  const image = observeReviewImage(id), replacement = transform(row,image.digest);
  if (replacement === REMOVE_REVIEWED_SOURCE_ROW && index < 0) throw new Error('Review publication unavailable.');
  if (replacement !== REMOVE_REVIEWED_SOURCE_ROW && (!replacement || replacement.id !== id)) throw new Error('Review publication unavailable.');
  const next = index < 0 ? [...rows,replacement] : replacement === REMOVE_REVIEWED_SOURCE_ROW
    ? rows.filter((_value,position) => position !== index) : rows.map((value,position) => position === index ? replacement : value);
  if (next.length > 40000 || Buffer.byteLength(JSON.stringify(next,null,2),'utf8') > 8 * 1024 * 1024) throw new Error('Review publication unavailable.');
  const current = read();
  if (original === null ? current !== null : current === null || !original.equals(current)) throw new Error('Review cache changed.');
  const finalImage = observeReviewImage(id);
  if (image.digest !== finalImage.digest || !sameDownloadFile(image.observation,finalImage.observation)) throw new Error('Review image changed.');
  assertPickerOwner(ownerEpoch);
  writeCachedMediaItems(next);
  return {id};
}

/** Store one explicitly reviewed access source without changing the old image.
 * No network or download occurs here; `expectedRow` is server-owned and null
 * only when that owner observed no existing cache row.
 * @param {any} item @param {string} sessionId @param {number} ownerEpoch @param {unknown} expectedRow
 * @param {string} expectedMediaDigest Digest of the local bytes used for comparison.
 * @param {{allowUnconfigured?: boolean}} [options] The caller has acknowledged unknown feed references. */
function associateReviewedExistingMediaItem(item, sessionId, ownerEpoch, expectedRow, expectedMediaDigest, {allowUnconfigured = false} = {}) {
  const {id,file} = reviewPickerImage(item), incomingBase = file.baseUrl;
  if ((!process.env.LUMINA_MANUAL_FEEDS_DIR && allowUnconfigured !== true) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 1024 || !sessionId.isWellFormed()
    || typeof incomingBase !== 'string' || incomingBase !== incomingBase.trim() || !isTrustedGoogleMediaUrl(incomingBase)
    || (expectedMediaDigest !== 'absent' && (typeof expectedMediaDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedMediaDigest)))) {
    throw new Error('Review publication unavailable.');
  }
  return mutateReviewedExistingRow(id,ownerEpoch,expectedRow,(row,mediaDigest) => {
    if (mediaDigest !== expectedMediaDigest || (row !== null && !restorableGoogleSource(row))) throw new Error('Review image changed.');
    const fresh = buildCachedMediaItem(item,sessionId,row ?? {});
    if (fresh.googleBaseUrl !== incomingBase || !restorableGoogleSource(fresh)) throw new Error('Review publication unavailable.');
    return associateReviewedGoogleSource(row ?? fresh,{googleBaseUrl:fresh.googleBaseUrl,
      googlePickerSessionId:fresh.googlePickerSessionId,googleBaseUrlFetchedAt:fresh.googleBaseUrlFetchedAt},mediaDigest,row === null);
  });
}

/** Resolve only while the compared image and reviewed source remain unchanged.
 * The caller must supply a fresh server-owned row and explicit user intent.
 * @param {string} id @param {number} ownerEpoch @param {unknown} expectedRow @param {boolean} keep */
function resolveReviewedExistingMediaItem(id, ownerEpoch, expectedRow, keep) {
  return mutateReviewedExistingRow(id,ownerEpoch,expectedRow,(row,mediaDigest) => {
    if (row[GOOGLE_SOURCE_UNDO]?.mediaDigest !== mediaDigest) return null;
    const resolved = keep ? keepReviewedGoogleSource(row) : undoReviewedGoogleSource(row);
    return resolved === REMOVE_REVIEWED_SOURCE_ROW || restorableGoogleSource(resolved) ? resolved : null;
  });
}
const undoReviewedExistingMediaItem = (id,ownerEpoch,expectedRow) => resolveReviewedExistingMediaItem(id,ownerEpoch,expectedRow,false);
const keepReviewedExistingMediaItem = (id,ownerEpoch,expectedRow) => resolveReviewedExistingMediaItem(id,ownerEpoch,expectedRow,true);

/** Read a pending decision entirely from its existing cache row and local bytes.
 * The revision is a freshness precondition, not authorization or an ABA fence.
 * @param {string} id */
function observePendingSourceReview(id) {
  const {cache:row} = observeGoogleReviewOwners(id);
  if (!hasGoogleSourceUndo(row)) return {pending:false};
  const kept = keepReviewedGoogleSource(row), restored = undoReviewedGoogleSource(row);
  if (!restorableGoogleSource(row) || !restorableGoogleSource(kept)) throw new Error('Review unavailable.');
  const image = observeReviewImage(id);
  if (row[GOOGLE_SOURCE_UNDO].mediaDigest !== image.digest) throw new Error('Review image changed.');
  const revision = createHash('sha256').update(JSON.stringify(row)).update('\0').update(image.digest).digest('hex');
  const created = row[GOOGLE_SOURCE_UNDO].before === null;
  return {pending:true,revision,row,missing:image.digest === 'absent',created,undoAvailable:restored !== null};
}
/** @param {string} id */
function getPendingSourceReview(id) {
  const observed = observePendingSourceReview(id);
  return observed.pending ? {pending:true,revision:observed.revision,...(observed.missing ? {missing:true} : {}),
    ...(observed.created ? {created:true,undoAvailable:observed.undoAvailable} : {})} : {pending:false};
}
/** @param {string} id @param {number} ownerEpoch @param {string} revision @param {'keep'|'undo'} choice */
function resolvePendingSourceReview(id,ownerEpoch,revision,choice) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || !['keep','undo'].includes(choice)) {
    throw new Error('Review unavailable.');
  }
  const observed = observePendingSourceReview(id);
  if (!observed.pending || observed.revision !== revision) throw new Error('Review changed.');
  const result = resolveReviewedExistingMediaItem(id,ownerEpoch,observed.row,choice === 'keep');
  return {...result,...(observed.created ? {needsRefresh:true} : {}),
    ...(choice === 'keep' && observed.missing ? {needsDownload:true} : {})};
}

/** Build a Gallery-sized JPEG only from a validated local JPEG.
 * A miss or invalid image rejects without contacting Google or modifying bytes.
 * @param {unknown} mediaItemId
 * @returns {Promise<Buffer>}
 */
async function fetchLocalThumbnail(mediaItemId) {
  const input = readLocalImageBytes(mediaItemId);
  // Gallery keeps animated and alpha-bearing non-JPEG formats unchanged.
  if (!isJpeg(input)) throw new Error('Cached JPEG unavailable.');
  return toSmallJpeg(input);
}

/**
 * Publish complete content without truncating the visible cache entry.
 * Exclusive same-directory staging is private and never a valid media-id path.
 * No await occurs between staging and rename: same-process orphan cleanup cannot
 * interleave. Competing completed requests publish whole files, last rename wins.
 * Configured ancestry/local staging remains trusted; no fsync/power-loss guarantee.
 * @param {string} filePath @param {Buffer} buffer
 */
const writeLocalMediaFile = (filePath, buffer) => {
  assertLocalMediaPath(filePath);
  const stagedPath = path.join(MEDIA_DIR, `.lumina-media-${randomUUID()}.tmp`);
  let fd;
  let ownsStage = false;
  try {
    // ponytail: one exclusive staged file, not a cache transaction/retry store.
    fd = fs.openSync(stagedPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    ownsStage = true;
    if (!isSingleMediaFile(fs.fstatSync(fd))) throw unsafeLocalMediaPath();
    fs.writeFileSync(fd, buffer);
    const completedFd = fd;
    fd = undefined;
    fs.closeSync(completedFd);
    assertLocalMediaPath(stagedPath);
    assertLocalMediaPath(filePath);
    fs.renameSync(stagedPath, filePath);
    ownsStage = false;
    return true;
  } catch (error) {
    if (mediaErrorCode(error) === 'ELOOP') throw unsafeLocalMediaPath();
    throw error;
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } finally {
      if (ownsStage) fs.rmSync(stagedPath, { force: true });
    }
  }
};

/** Publish an absent file through a complete single-link stage and a
 * native-required no-replace move. Uncertain stages remain for later fresh
 * cleanup; a target is never removed on an error. This does not fence writers
 * that ignore the configured advisory lock or guarantee power-loss durability. */
const writeNewLocalMediaFile = async (filePath, buffer, assertCurrent) => {
  activeExclusiveMediaWrites++;
  let fd;
  try {
    assertLocalMediaPath(filePath);
    const safe = require('@openclaw/fs-safe');
    safe.configureFsSafeNative({ mode: 'require' });
    const mediaRoot = await safe.root(MEDIA_DIR, { hardlinks: 'reject', symlinks: 'reject' });
    const stagePath = path.join(MEDIA_DIR, '.lumina-media-' + randomUUID() + '.tmp');
    assertLocalMediaPath(stagePath);
    fd = fs.openSync(stagePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    if (!isSingleMediaFile(fs.fstatSync(fd))) throw unsafeLocalMediaPath();
    fs.writeFileSync(fd, buffer);
    const expected = fs.fstatSync(fd, { bigint: true });
    if (!expected.isFile() || expected.nlink !== 1n || expected.size !== BigInt(buffer.length)) {
      throw new Error('Untrusted staged media.');
    }
    const assertStage = () => {
      assertLocalMediaPath(stagePath);
      const held = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(stagePath, { bigint: true });
      const matches = stat => stat.isFile() && stat.nlink === 1n &&
        ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => stat[key] === expected[key]);
      if (!matches(held) || !matches(named)) throw new Error('Untrusted staged media.');
    };
    await mediaRoot.move(path.basename(stagePath), path.basename(filePath), {
      assertBeforeMutation: () => { assertStage(); assertLocalMediaPath(filePath); assertCurrent(); }
    });
    return true;
  } catch (error) {
    if (mediaErrorCode(error) === 'already-exists') return false;
    throw new Error('Exclusive local media publication unavailable.');
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); }
    finally { activeExclusiveMediaWrites--; }
  }
};

/**
 * Remove locally cached files that are not represented by the supplied items.
 * A missing media directory and test mode are no-ops. Otherwise this reads the
 * directory, delegates orphan selection to `getOrphanedFiles(...)`, and
 * synchronously unlinks each result. Abandoned staging names are also orphans;
 * active staging cannot interleave with this synchronous same-process cleanup.
 * Listing, projection, and unlink failures
 * are caught and warned; cleanup is best-effort and does not propagate them.
 *
 * With an indexed-ID set, only canonical JPGs observed in that pre-sync index
 * may be removed; already-unindexed files are retained for deliberate recovery.
 * An omitted set preserves the explicit caller's previous cleanup contract.
 * An invalid retained-item inventory refuses cleanup rather than dropping files.
 * @param {ReadonlyArray<unknown>} newItems Media items whose ids remain cached.
 * @param {Set<string>} [indexedIds] Prior sync-owner IDs eligible for cleanup.
 * @returns {void}
 */
const cleanOrphanedMediaFiles = (newItems, indexedIds) => {
  // ponytail: skip the stale inventory, rather than queue or replay it.
  if (activeExclusiveMediaWrites > 0) return;
  if (!fs.existsSync(MEDIA_DIR) || process.env.NODE_ENV === 'test') {
    return;
  }
  try {
    assertLocalMediaDirectory();
    const files = fs.readdirSync(MEDIA_DIR);
    const activeIds = newItems.map(item => {
      if (!item || typeof item !== 'object' || !('id' in item)) throw new Error('Invalid retained media inventory.');
      const id = item.id;
      if (typeof id !== 'string' || !id) throw new Error('Invalid retained media inventory.');
      return id;
    });
    const orphans = getOrphanedFiles(files, activeIds);
    const eligible = indexedIds instanceof Set
      ? orphans.filter(file => file.endsWith('.jpg') && indexedIds.has(file.slice(0,-4)))
      : orphans;
    eligible.forEach(file => {
      fs.unlinkSync(path.join(MEDIA_DIR, file));
      console.log('Google Photos Service: Deleted an orphaned local file.');
    });
  } catch {
    console.warn('Google Photos Service: Failed to clean up orphaned media files.');
  }
};

/** A local comparison preview is request-scoped and never downloads media.
 * It is a small still JPEG, not proof of identity or a view of all animation frames.
 * Cancellation suppresses the result; an already-started image decode may finish.
 * @param {string} mediaItemId
 * @param {{signal?: AbortSignal, observeInput?: (digest:string) => unknown}} [options]
 * @returns {Promise<Buffer>}
 */
async function fetchLocalReviewThumbnail(mediaItemId, {signal,observeInput} = {}) {
  try {
    if (observeInput !== undefined && typeof observeInput !== 'function') throw new Error('Local comparison unavailable.');
    return await withReviewDeadline(signal, async active => {
      const input = readLocalImageBytes(mediaItemId);
      if (!isReviewImage(input)) throw new Error('Local comparison unavailable.');
      const digest = createHash('sha256').update(input).digest('hex'), preview = await toSmallJpeg(input);
      active.throwIfAborted();
      const observed = observeInput?.(digest);
      if (observed && typeof observed.then === 'function') {
        Promise.resolve(observed).catch(() => {}); throw new Error('Local comparison unavailable.');
      }
      return preview;
    });
  } catch { throw new Error('Local comparison unavailable.'); }
}

const MEDIA_CONTENT_TIMEOUT_MS = 15_000;
const PICKER_REVIEW_LIST_TIMEOUT_MS = 60_000;

// Content only: existing token/Picker control-plane calls retain their contracts.
// Race bounds abort-ignoring transports; late reads have no file/cache effects.
/** @typedef {{ok: false, status: number} | {ok: true, buffer: Buffer, response: Response}} MediaContentResult */
// Only send Google OAuth credentials to the Picker image-serving hosts.
function isTrustedGoogleMediaUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^lh[0-9]+\.googleusercontent\.com$/i.test(url.hostname)
      && !url.username && !url.password && !url.port && !url.hash;
  } catch {
    return false;
  }
}

/** @param {string} url @param {Record<string, string>} [headers] @returns {Promise<MediaContentResult>} */
async function fetchMediaContent(url, headers = {}) {
  const credentialed = Boolean(headers.Authorization);
  if (credentialed && !isTrustedGoogleMediaUrl(url)) {
    throw new Error('Untrusted Google Photos media host');
  }
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    /** @type {Promise<never>} */
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Google Photos media content deadline exceeded'));
        controller.abort();
      }, MEDIA_CONTENT_TIMEOUT_MS);
    });
    /** @returns {Promise<MediaContentResult>} */
    const read = async () => {
      const response = await fetch(url, { headers, signal: controller.signal, ...(credentialed ? { redirect: 'error' } : {}) });
      controller.signal.throwIfAborted();
      if (!response.ok) return { ok: false, status: response.status };
      const buffer = Buffer.from(await response.arrayBuffer());
      controller.signal.throwIfAborted();
      if (!buffer.length) throw new Error('Empty Google Photos media content');
      return { ok: true, buffer, response };
    };
    return await Promise.race([read(), deadline]);
  } finally {
    clearTimeout(timer);
    // ponytail: this attempt owns cancellation; no retry queue or shared controller.
    controller.abort();
  }
}

// ponytail: one request-scoped deadline for private listing and preview; no retry store.
async function withReviewDeadline(signal, action, timeoutMs = MEDIA_CONTENT_TIMEOUT_MS) {
  const controller = new AbortController(), relay = () => controller.abort();
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(new Error('Google review unavailable.'));
    controller.signal.addEventListener('abort', onAbort, {once:true});
  });
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', relay, {once:true});
  const timer = setTimeout(relay, timeoutMs);
  try {
    const work = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return action(controller.signal);
    });
    return await Promise.race([work, cancelled]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', relay);
    controller.signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

/** Read bounded response bytes without trusting Content-Length. */
async function readReviewBody(response, limit, signal) {
  if (!response.ok || !response.body?.getReader) {
    try { Promise.resolve(response.body?.cancel()).catch(() => {}); } catch { /* best effort */ }
    throw new Error('Google review unavailable.');
  }
  const reader = response.body.getReader(), chunks = [];
  let size = 0, reads = 0, complete = false;
  const cancel = () => { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ } };
  signal.addEventListener('abort', cancel, {once:true});
  try {
    for (;;) {
      const {done,value} = await reader.read();
      signal.throwIfAborted();
      if (done) { complete = true; break; }
      if (++reads > 4096 || !(value instanceof Uint8Array) || value.byteLength > limit - size) {
        throw new Error('Google review unavailable.');
      }
      size += value.byteLength;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    try { reader.releaseLock(); } catch { /* a pending read retains its lock */ }
  }
}

/** List a private Picker selection without unbounded pages or response bodies.
 * The caller owns the session and must not expose provider rows or base URLs.
 * @param {string} sessionId
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{mediaItems: Array<Record<string, unknown>>}>}
 */
async function listPickerReviewMediaItems(sessionId, {signal} = {}) {
  const epoch = googleAuthorizationEpoch;
  assertPickerOwner(epoch);
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 1024 || !sessionId.isWellFormed()) {
    throw new Error('Google review unavailable.');
  }
  try {
    return await withReviewDeadline(signal, async active => {
      const token = await getValidToken();
      active.throwIfAborted(); assertPickerOwner(epoch);
      if (typeof token !== 'string' || !token) throw new Error('Google review unavailable.');
      const mediaItems = [], seen = new Set();
      let pageToken = '', total = 0;
      for (let page = 0; page < 64; page++) {
        let url = `https://photospicker.googleapis.com/v1/mediaItems?sessionId=${encodeURIComponent(sessionId)}&pageSize=100`;
        if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
        const response = await fetch(url, {headers:{Authorization:`Bearer ${token}`,Accept:'application/json'},redirect:'error',signal:active});
        active.throwIfAborted(); assertPickerOwner(epoch);
        const bytes = await readReviewBody(response, Math.min(1024 * 1024, 8 * 1024 * 1024 - total), active);
        active.throwIfAborted(); assertPickerOwner(epoch);
        total += bytes.length;
        const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Google review unavailable.');
        // Google may omit the repeated field on an empty page; the token still governs continuation.
        const rows = data.mediaItems === undefined ? [] : data.mediaItems;
        if (!Array.isArray(rows) || rows.some(item => !item || typeof item !== 'object' || Array.isArray(item))
          || mediaItems.length + rows.length > 2000) throw new Error('Google review unavailable.');
        mediaItems.push(...rows);
        const next = data.nextPageToken;
        if (next === undefined || next === '') return {mediaItems};
        if (typeof next !== 'string' || next.length > 2048 || !next.isWellFormed() || seen.has(next)) {
          throw new Error('Google review unavailable.');
        }
        seen.add(next); pageToken = next;
      }
      throw new Error('Google review unavailable.');
    }, PICKER_REVIEW_LIST_TIMEOUT_MS);
  } catch { throw new Error('Google review unavailable.'); }
}

/** Fetch a small comparison JPEG from a server-owned Picker observation.
 * This is not a media-cache lookup or publication, and the caller must bind the
 * observation to the initiating review and current authorization. A cancelled,
 * stale, oversized or unsupported preview is unavailable rather than retried.
 * Aborting prevents delivery; an already-running bounded image decode may finish.
 * @param {string} baseUrl Private Picker base URL, never sent to a client.
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<Buffer>}
 */
async function fetchPickerPreview(baseUrl, {signal} = {}) {
  const epoch = googleAuthorizationEpoch;
  assertPickerOwner(epoch);
  if (typeof baseUrl !== 'string' || !baseUrl || baseUrl.length > 8192) throw new Error('Google preview unavailable.');
  const url = buildGooglePhotoContentUrl(baseUrl, {width:512,height:512});
  if (!isTrustedGoogleMediaUrl(url)) throw new Error('Google preview unavailable.');
  try {
    return await withReviewDeadline(signal, async active => {
      const token = await getValidToken();
      active.throwIfAborted(); assertPickerOwner(epoch);
      if (typeof token !== 'string' || !token) throw new Error('Google preview unavailable.');
      const response = await fetch(url, {headers:{Authorization:`Bearer ${token}`},redirect:'error',signal:active});
      active.throwIfAborted(); assertPickerOwner(epoch);
      const input = await readReviewBody(response, 2 * 1024 * 1024, active);
      active.throwIfAborted(); assertPickerOwner(epoch);
      const jpeg = input.length >= 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff;
      const png = input.length >= 8 && input.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      const webp = input.length >= 12 && input.toString('ascii',0,4) === 'RIFF' && input.toString('ascii',8,12) === 'WEBP';
      const gif = input.length >= 6 && ['GIF87a','GIF89a'].includes(input.toString('ascii',0,6));
      if (!(jpeg || png || webp || gif)) throw new Error('Google preview unavailable.');
      const preview = await toSmallJpeg(input);
      active.throwIfAborted(); assertPickerOwner(epoch);
      return preview;
    });
  } catch { throw new Error('Google preview unavailable.'); }
}

// Shared boundary: malformed or duplicate selection IDs are never partially used.
const validatePickerReviewItems = items => {
  const ids = items.map(item => item.id);
  if (ids.some(id => typeof id !== 'string' || !id || id.length > 1024 || id !== id.trim() || !id.isWellFormed())
    || new Set(ids).size !== ids.length) throw new Error('Google review unavailable.');
};

/** One bounded provider listing, consumed only by a trusted synchronous callback.
 * Provider rows and IDs remain server-side; callback effects belong to its owner.
 * @param {string} sessionId
 * @param {{signal?: AbortSignal, observeSelected: (items: Array<Record<string,unknown>>) => unknown}} options
 */
async function withPickerReviewItems(sessionId, {signal,observeSelected}) {
  const epoch = googleAuthorizationEpoch;
  assertPickerOwner(epoch);
  if (typeof observeSelected !== 'function') throw new Error('Google review unavailable.');
  try {
    const {mediaItems} = await listPickerReviewMediaItems(sessionId,{signal});
    signal?.throwIfAborted(); assertPickerOwner(epoch);
    validatePickerReviewItems(mediaItems);
    const result = observeSelected(mediaItems);
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new Error('Google review unavailable.');
    }
    signal?.throwIfAborted(); assertPickerOwner(epoch);
    return result;
  } catch { throw new Error('Google review unavailable.'); }
}

/** Prepare a private preview for one index in a Picker selection.
 * This service shell does not write the cache, but its trusted synchronous callback
 * may perform effects; the caller owns its admission and must never expose the item.
 * The caller owns the session and must not allow a client to supply its ID.
 * Returned bytes are only a visual aid, not proof of identity or authority to write.
 * @param {string} sessionId
 * @param {number} index Zero-based provider order.
 * @param {{signal?: AbortSignal, observeSelected?: (selection:{id:string,providerDigest:string,previewDigest:string}, item:Record<string,unknown>, preview:Buffer) => unknown}} [options]
 * @returns {Promise<{index:number,total:number,preview:Buffer}>}
 */
async function getPickerReviewPreview(sessionId, index, {signal,observeSelected} = {}) {
  const epoch = googleAuthorizationEpoch;
  assertPickerOwner(epoch);
  if (!Number.isInteger(index) || index < 0 || index >= 2000
    || (observeSelected !== undefined && typeof observeSelected !== 'function')) throw new Error('Google review unavailable.');
  try {
    const {mediaItems} = await listPickerReviewMediaItems(sessionId, {signal});
    signal?.throwIfAborted(); assertPickerOwner(epoch);
    validatePickerReviewItems(mediaItems);
    if (index >= mediaItems.length) throw new Error('Google review unavailable.');
    const item = mediaItems[index], {id:selectedId,file} = reviewPickerImage(item);
    const preview = await fetchPickerPreview(file.baseUrl, {signal});
    signal?.throwIfAborted(); assertPickerOwner(epoch);
    // Retain only digests of the server-selected provider item and displayed bytes.
    // These bind a later recheck; they do not prove account or historical ownership.
    const receipt = {id:selectedId,
      providerDigest:createHash('sha256').update(JSON.stringify(item)).digest('hex'),
      previewDigest:createHash('sha256').update(preview).digest('hex')};
    // The selected item stays inside trusted server callbacks, never in the response.
    const observed = observeSelected?.(receipt,item,preview);
    if (observed && typeof observed.then === 'function') {
      Promise.resolve(observed).catch(() => {});
      throw new Error('Google review unavailable.');
    }
    signal?.throwIfAborted(); assertPickerOwner(epoch);
    return {index,total:mediaItems.length,preview};
  } catch { throw new Error('Google review unavailable.'); }
}

/**
 * Pre-download selected media into the local image cache, prioritizing fresh selections.
 *
 * Test mode is a no-op. Nonempty safe regular files are skipped; empty or missing files use the supplied base URL with the default render dimensions.
 * A missing base URL or non-OK response is silently skipped. URL construction,
 * fetching, body reads, and file writes are caught and warned per item so later
 * items still run. Id/path safety and existence checks are inside that catch;
 * initially rejected items perform no request and do not reject the batch.
 * Completion does not guarantee every item was saved.
 *
 * URL construction stays pure; sequential network requests, synchronous file
 * access, and logging remain in this service shell. No Picker refresh is attempted.
 * Authenticated requests use the existing token only for trusted Google media hosts.
 * A batch captures its authorization epoch; stale responses and later rows are
 * discarded after an account or credential change, without cancelling transport.
 * In manual-feed or preserve-existing mode, fresh source and local-file observations must still
 * match at publication; this relies on cooperating writers and is not cross-process CAS.
 *
 * @param {ReadonlyArray<{id?: unknown, googleBaseUrl?: string} | null | undefined>} items Untrusted selected media; valid later items still run.
 * @param {Set<unknown>} [priorityIds] Freshly selected IDs to attempt before older retained rows.
 * @param {{preserveExisting?: boolean}} [options] Never replace an existing file, including an empty one.
 * @returns {Promise<void>} Resolves after the sequential download attempts.
 */
const downloadSyncMediaItems = async (items, priorityIds = new Set(), { preserveExisting = false } = {}) => {
  if (process.env.NODE_ENV === 'test') {
    return;
  }
  console.log(`Google Photos Service: Starting background download of ${items.length} media items...`);
  // ponytail: prioritize fresh Picker URLs before they expire without a job queue.
  const mediaOwner = googleAuthorizationEpoch;
  // ponytail: reviewed additions reuse source checks without a second owner.
  const observesSource = Boolean(process.env.LUMINA_MANUAL_FEEDS_DIR) || preserveExisting;
  const queue = priorityIds.size ? [...items.filter(item => priorityIds.has(item?.id)), ...items.filter(item => !priorityIds.has(item?.id))] : items;
  for (const item of queue) {
    try {
      if (hasGoogleSourceUndo(item)) continue;
      const id = item?.id;
      const filePath = getLocalMediaFilePath(id);
      assertLocalMediaPath(filePath);
      const file = observesSource ? observeDownloadFile(id) : null;
      if (observesSource) {
        if (file.status === 'unavailable' || file.status === 'nonempty' || (preserveExisting && file.status !== 'absent')) continue;
      } else if (fs.existsSync(filePath) && (preserveExisting || withLocalMediaFile(filePath, fs.constants.O_RDONLY, fd => fs.fstatSync(fd).size > 0))) continue;
      const source = observesSource ? readDownloadSource(id) : null;
      if (observesSource && (!source || hasGoogleSourceUndo(source) || !sameCachedSource(source, item))) continue;
      const stillOwned = () => {
        const current = readDownloadSource(id);
        return current && !hasGoogleSourceUndo(current) && sameCachedSource(source, current) && sameDownloadFile(file, observeDownloadFile(id));
      };
      const url = buildGooglePhotoContentUrl(observesSource ? source.googleBaseUrl : item?.googleBaseUrl);
      if (!url) continue;
      const requiresAuth = !id.startsWith('MOCK_');
      if (requiresAuth && !isTrustedGoogleMediaUrl(url)) continue;
      if (requiresAuth) assertMediaOwner(mediaOwner);
      const token = requiresAuth ? await getValidToken() : null;
      if (requiresAuth) assertMediaOwner(mediaOwner);
      if (observesSource && !stillOwned()) continue;
      const media = await fetchMediaContent(url, requiresAuth ? { Authorization: `Bearer ${token}` } : {});
      if (requiresAuth) assertMediaOwner(mediaOwner);
      if (!media.ok || (observesSource && !stillOwned())) continue;
      const assertCurrent = () => {
        if (requiresAuth) assertMediaOwner(mediaOwner);
        if (observesSource && !stillOwned()) throw new Error('Google media source or local file changed.');
      };
      const exclusive = preserveExisting || (observesSource && file.status === 'absent');
      if (exclusive) await writeNewLocalMediaFile(filePath, media.buffer, assertCurrent);
      else writeLocalMediaFile(filePath, media.buffer);
    } catch {
      // Keep each failure private and continue with the next item.
      console.warn('Google Photos Service: Failed to pre-download a media item.');
    }
  }
};

/** Project already-observed rows without another file read or write.
 * @param {any} rawItems
 * @param {{includeUnavailable?:boolean,preserveMembership?:boolean}} [options]
 */
function projectCachedMediaItems(rawItems, { includeUnavailable = false, preserveMembership = false } = {}) {
  return dedupeMediaItemsById(rawItems
    .map(/** @param {Parameters<typeof normalizeCachedMediaItem>[0]} item */ item => {
      const normalized = normalizeCachedMediaItem(item);
      // Gallery-only read projection; default repair/playback normalization is unchanged.
      return normalized && preserveMembership ? { ...normalized, loved: item?.loved } : normalized;
    })
    .filter(Boolean)
    .filter(item => includeUnavailable || isUsableCachedMediaItem(item)));
}

/**
 * Read and normalize the persistent Google Photos cache for rendering.
 *
 * The pure map/filter/dedupe pipeline preserves open metadata, removes rows
 * without an id or usable base URL/Picker session (mock ids are exempt), and
 * retains the first usable row for each stable id in input order. This is
 * structural eligibility, not a network or local-file availability check;
 * retention and pool caps are not applied here.
 *
 * A missing file or caught read/JSON-parse failure returns an empty array.
 * Valid JSON is expected to contain an array; non-array shapes still throw.
 * Serialization changes trigger a synchronous cache write outside test mode;
 * readOnly suppresses repair writes; includeUnavailable retains normalized rows
 * lacking refresh metadata for inspection (not playback). Existing callers retain
 * their filtering/repair behavior. Neither option contacts a provider.
 * preserveMembership is honored only with readOnly: retain saved loved metadata
 * for strict gallery true/false/unknown classification, never for persistence.
 * Unchanged rows and test-mode reads never write. Existence-check and write
 * failures propagate. File access and warnings remain in this service shell.
 *
 * A bounded private observation is opt-in, read-only, and refuses unsafe
 * raw documents instead of using the ordinary missing/unreadable empty fallback.
 *
 * @param {{readOnly?:boolean,includeUnavailable?:boolean,preserveMembership?:boolean}} [options]
 * @param {{bounded?:boolean,uniqueId?:string}} [readPolicy]
 * @returns {Array<import('./googlePhotosCache.js').GooglePhotoMediaItem & {id: string; url: string}>}
 * Newly projected, source-local render rows with stable ids and proxy URLs.
 */
function getCachedMediaItems({ readOnly = false, includeUnavailable = false, preserveMembership = false } = {}, { bounded = false, uniqueId } = {}) {
  if (bounded && !readOnly) throw new Error('A bounded cache observation must be read-only.');
  if (uniqueId !== undefined && (!bounded || typeof uniqueId !== 'string' || !uniqueId || uniqueId !== uniqueId.trim())) throw new Error('A bounded identity is required.');
  const rawItems = bounded ? JSON.parse(readBoundedCacheText()) : readCachedMediaItemsRaw();
  if (uniqueId && ambiguousManualIds(rawItems).has(uniqueId)) throw new Error('Google photo cache unavailable.');
  const normalizedItems = projectCachedMediaItems(rawItems, {includeUnavailable, preserveMembership:readOnly && preserveMembership});

  if (!readOnly && JSON.stringify(rawItems) !== JSON.stringify(normalizedItems) && process.env.NODE_ENV !== 'test') {
    writeCachedMediaItems(normalizedItems);
  }

  return normalizedItems;
}

// A legacy base can be a conservative veto only if normalization retained
// the raw source query, including a bare '?'. It never establishes ownership.
/** @param {string} key */
const sourceQuery = key => /^[^?#]*(\?[^#]*)/.exec(key)?.[1] ?? '';
/** @param {{url?:unknown,googleBaseUrl?:unknown}} raw @param {unknown} base */
const identityBaseVetoKey = (raw,base) => {
  const key = googleSourceKey(base);
  return !key || raw.googleBaseUrl || sourceQuery(googleSourceKey(raw.url)) === sourceQuery(key) ? key : '';
};

/** Project one already-read, non-deduplicating identity snapshot.
 * @param {unknown} raw
 * @param {{preserveMembership?: boolean, includeSourceAliases?: boolean}} [options]
 */
function projectCachedIdentityRows(raw, { preserveMembership = false, includeSourceAliases = false } = {}) {
  if (!Array.isArray(raw)) throw new Error('Google photo cache unavailable.');
  const rows = raw.map(item => {
    const normalized = normalizeCachedMediaItem(item);
    if (!normalized) return normalized;
    // Preserve the strict reader's existing malformed legacy-URL behavior.
    extractLegacyBaseUrl(item?.url);
    if (includeSourceAliases && item?.mediaFile != null
      && (typeof item.mediaFile !== 'object' || Array.isArray(item.mediaFile))) throw new Error('Google photo cache unavailable.');
    const sources = [item?.url, item?.googleBaseUrl, item?.baseUrl, item?.mediaFile?.baseUrl]
      .filter(value => value !== undefined && value !== null && value !== '');
    if (includeSourceAliases && sources.some(value => typeof value !== 'string')) throw new Error('Google photo cache unavailable.');
    const projected = { ...normalized, ...(preserveMembership ? {loved:item?.loved} : {}),
      ...(includeSourceAliases ? {identitySourceUrls:[...new Set(sources)]} : {}) };
    return includeSourceAliases
      ? Object.defineProperty(projected,GOOGLE_IDENTITY_BASE_VETO,{value:identityBaseVetoKey(item,normalized.googleBaseUrl)})
      : projected;
  });
  if (rows.some(item => !item || typeof item.id !== 'string' || !item.id
    || typeof item.url !== 'string' || !item.url)) throw new Error('Google photo cache unavailable.');
  return rows;
}

// Native JSON.parse owns syntax; only alias-significant property names are inspected.
/** @type {Readonly<Record<string, number>>} */
const ALIAS_IDENTITY_KEY_BITS = Object.freeze({id:1,url:2,googleBaseUrl:4,baseUrl:8,mediaFile:16});
const MAX_ALIAS_KEY_SOURCE_LENGTH = 6 * 'googleBaseUrl'.length;
/** @param {string} text @returns {boolean} */
function hasDistinctAliasIdentityKeys(text) {
  if (typeof createScanner !== 'function') return false;
  const scanner = createScanner(text,true);
  let depth=0, row=false, media=false, rowSeen=0, mediaSeen=false, rowKey='';
  /** @param {number} position */
  const skipWhitespace = position => {
    let code=text.charCodeAt(position);
    while (code===0x20 || code===0x09 || code===0x0a || code===0x0d) code=text.charCodeAt(++position);
    return position;
  };
  /** @param {number} start */
  const closingQuote = start => {
    let end=text.indexOf('"',start+1);
    while(end!==-1){
      let previous=end-1;
      while(previous>start && text.charCodeAt(previous)===0x5c)previous--;
      if((end-previous-1)%2===0)return end;
      end=text.indexOf('"',end+1);
    }
    return -1;
  };
  while(true){
    const position=skipWhitespace(scanner.getPosition());
    if(text.charCodeAt(position)===0x22){
      // ponytail: skip already-validated opaque strings without decoding them.
      const end=closingQuote(position);
      if(end<0)return false;
      if(text.charCodeAt(skipWhitespace(end+1))===0x3a){
        if(row && depth===2){
          rowKey=end-position-1<=MAX_ALIAS_KEY_SOURCE_LENGTH ? JSON.parse(text.slice(position,end+1)) : '';
          if(Object.hasOwn(ALIAS_IDENTITY_KEY_BITS,rowKey)){
            const bit=ALIAS_IDENTITY_KEY_BITS[rowKey];
            if(rowSeen & bit)return false;
            rowSeen|=bit;
          }
        }else if(media && depth===3 && end-position-1<=MAX_ALIAS_KEY_SOURCE_LENGTH
          && JSON.parse(text.slice(position,end+1))==='baseUrl'){
          if(mediaSeen)return false;
          mediaSeen=true;
        }
      }
      scanner.setPosition(end+1);
      continue;
    }
    if(position!==scanner.getPosition())scanner.setPosition(position);
    const token=scanner.scan();
    if(scanner.getTokenError()!==ScanError.None)return false;
    if(token===SyntaxKind.EOF)return position===text.length && scanner.getPosition()===text.length && depth===0;
    if(scanner.getPosition()<=position)return false;
    if(token===SyntaxKind.OpenBraceToken){
      if(depth===1){row=true;rowSeen=0;rowKey='';}
      else if(depth===2 && row && rowKey==='mediaFile'){media=true;mediaSeen=false;}
      depth++;
    }else if(token===SyntaxKind.OpenBracketToken){
      depth++;
    }else if(token===SyntaxKind.CloseBraceToken || token===SyntaxKind.CloseBracketToken){
      if(depth===3 && media && token===SyntaxKind.CloseBraceToken)media=false;
      if(depth===2 && row && token===SyntaxKind.CloseBraceToken)row=false;
      if(--depth<0)return false;
    }
  }
}

/** Strict, non-deduplicating identity observation for explicit manual-feed
 * selection. Missing/unreadable cache, non-array input and unnormalizable rows
 * are errors; no repair write or provider request occurs. Duplicate IDs remain
 * for the caller to reject; an observed row is not proof of cached bytes.
 * Private note admission may request bounded, unambiguous raw JSON without
 * changing the existing observation used by other callers.
 * @param {{preserveMembership?: boolean, includeSourceAliases?: boolean, requireUnambiguousDocument?: boolean, requireDistinctIdentityKeys?: boolean}} [options]
 */
function getCachedMediaItemsForIdentity(options = {}) {
  if (!options.requireUnambiguousDocument) {
    // ponytail: identity admission rejects malformed UTF-8 instead of substituting characters.
    if (options.includeSourceAliases || options.requireDistinctIdentityKeys) {
      try {
        const bytes = fs.readFileSync(CACHE_PATH);
        const text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
        const rows = JSON.parse(text);
        if (options.requireDistinctIdentityKeys && !hasDistinctAliasIdentityKeys(text)) throw new Error('Google photo cache unavailable.');
        return projectCachedIdentityRows(rows, options);
      } catch {
        throw new Error('Google photo cache unavailable.');
      }
    }
    return projectCachedIdentityRows(JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')), options);
  }
  return projectCachedIdentityRows(JSON.parse(readBoundedCacheText()), options);
}

// Both note-owner projections must observe the same raw-JSON safety rules.
function readBoundedCacheText() {
  const bytes = readBoundedRegularFile(CACHE_PATH, {fsImpl:fs, maxBytes:8 * 1024 * 1024});
  if (bytes === null) throw new Error('Google photo cache unavailable.');
  const text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
  // ponytail: reuse the curation writer's admission; never repair this owner here.
  if (!safeCurationCache(text)) throw new Error('Google photo cache unavailable.');
  return text;
}

/** Bounded saved IDs for a private recovery hint; this does not prove identity. */
function getRecoveryReviewCacheIds() {
  const raw = readBoundedRegularFile(CACHE_PATH,{fsImpl:fs,maxBytes:8 * 1024 * 1024});
  const rows = JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw));
  if (!Array.isArray(rows) || rows.length > 40000) throw new Error('Google review unavailable.');
  return new Set(projectCachedIdentityRows(rows).map(row => row.id));
}

/**
 * Report whether the service currently holds a truthy access token.
 *
 * This is a synchronous presence check, not token validation: expired,
 * synthetic, and malformed truthy values still return true. A refresh token
 * alone returns false; expiry and credentials are not inspected.
 * Reads current service-owned state on each call without coercion hooks,
 * mutation, clock reads, refresh, requests, persistence, or logging.
 * The boolean projection is deterministic for fixed state, but this zero-arg
 * service-state reader is not a pure function of explicit inputs.
 *
 * @returns {boolean} Native truthiness of the current access token.
 */
function isAuthenticated() {
  return !!tokens.accessToken;
}

module.exports = {
  observeCachedPhotoCuration,
  commitCachedPhotoCuration,
  applyCachedMediaItemMetadataToState,
  buildGooglePhotoMetadataPatch,
  saveGoogleCredentials,
  getGoogleAuthUrl,
  getGoogleAuthorizationEpoch: () => googleAuthorizationEpoch,
  exchangeGoogleCode,
  retryGoogleRefreshTokenSave,
  syncGoogleAlbum,
  recoverSelectedGooglePhotosMedia,
  createPickerSession,
  createPickerSessionUsingSavedAuthorization,
  getPickerSession,
  listPickerMediaItems,
  deletePickerSession,
  deletePickerReviewSession,
  refreshMediaItemUrl,
  fetchMediaItemBytes,
  fetchLocalThumbnail,
  fetchLocalReviewThumbnail,
  getPickerReviewPreview,
  withPickerReviewItems,
  observeGoogleReviewOwners,
  appendReviewedNewMediaItems,
  associateReviewedExistingMediaItem,
  undoReviewedExistingMediaItem,
  keepReviewedExistingMediaItem,
  getPendingSourceReview,
  resolvePendingSourceReview,
  getCachedMediaItems,
  getCachedMediaItemsForIdentity,
  getRecoveryReviewCacheIds,
  getGooglePhotoMediaItemId,
  isAuthenticated,
  isGooglePhotoProxyUrl,
  buildGooglePhotoProxyUrl,
  buildCachedMediaItem,
  mergeCachedMediaItemMetadata,
  normalizeCachedMediaItem,
  isUsableCachedMediaItem,
  dedupeMediaItemsById,
  mergeSyncedMediaItems,
  updateCachedMediaItemMetadata,
  commitCachedMediaItemMetadata,
  difference,
  getOrphanedFiles,
  getLocalMediaFilePath,
  inspectLocalMedia,
  cleanOrphanedMediaFiles,
  downloadSyncMediaItems
};
