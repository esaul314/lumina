// @ts-check
const fs = require('node:fs');
const { writeCollectionsFile, serializeWithOpaqueExtensions, readPrivateCommentSnapshot } = require('../config/collectionsCodec.js');
const { getMutationGeneration, invalidateMutationGeneration } = require('../config/atomicFile.js');
const { photoCommentKey, normalizePhotoComment, comparePhotoComment, readPhotoComments, withPhotoComment } = require('../domain/photoComments.js');
const { readBoundedRegularFile } = require('../utils/readBoundedRegularFile.js');
const { getPhotoByUrl } = require('../domain/selectors.js');
const { getRootRelativeGoogleProxyId } = require('../domain/googlePhotoProxy.js');
const { ambiguousManualIds } = require('./googlePhotosCache.js');
const { isDeepStrictEqual } = require('node:util');

/** Observe the existing owners without changing notes, cache or source rows.
 * Google IDs must be canonical and unique in the later strict observation;
 * agreement does not establish account identity or fence independent writers.
 * @param {{collections: Record<string, Array<Record<string, unknown>>>, googlePhotos: typeof import('./googlePhotos.js')}} owners
 * @param {string} url
 */
function inspectPhotoCommentSource({ collections, googlePhotos }, url) {
  const missing = () => ({photo:null, status:'missing'});
  const unavailable = () => ({photo:null, status:'unavailable'});
  const local = getPhotoByUrl(collections, url), key = photoCommentKey({url});
  const id = key?.startsWith('google:') ? key.slice(7) : '';
  try {
    // Use the browser URL algorithm before classifying a same-origin proxy route.
    const origin = 'http://lumina.invalid', browserUrl = URL.canParse(url, origin) ? new URL(url, origin) : null;
    const routedId = browserUrl?.origin === origin ? getRootRelativeGoogleProxyId(browserUrl.pathname + browserUrl.search) : '';
    // ponytail: a local URL needs no Google cache unless its browser route is a Google proxy.
    if (local && !id) return routedId ? unavailable() : {photo:local, status:'available'};
    // Do not use codec trimming when the browser may interpret different characters.
    if (id && (id !== id.trim() || url !== url.trim() || id !== routedId)) return unavailable();
    const visible = googlePhotos.getCachedMediaItems({readOnly:true, includeUnavailable:true}, {bounded:true, ...(id ? {uniqueId:id} : {})});
    const photo = local ?? getPhotoByUrl({}, url, {'Google Photos':visible});
    if (!id) return photo ? {photo, status:'available'} : missing();
    // The browse projection hides duplicate IDs; the strict observation runs last.
    const identity = googlePhotos.getCachedMediaItemsForIdentity({requireUnambiguousDocument:true});
    if (ambiguousManualIds(identity).has(id)) return unavailable();
    const visibleRow = visible.find(row => row?.id === id);
    const identityRow = identity.find(row => row?.id === id);
    if (!visibleRow && !identityRow && !local) return missing();
    if (!visibleRow || !identityRow || !isDeepStrictEqual(visibleRow, identityRow)) return unavailable();
    return photo ? {photo, status:'available'} : missing();
  } catch { return unavailable(); }
}

/** Local-only metadata in the existing collection file, never live photo rows.
 * Synchronous read/merge/rename avoids interleaving with other in-process writers.
 * @param {{jsonPath: string, fsImpl?: typeof fs}} options
 */
function createPhotoCommentStore({ jsonPath, fsImpl = fs }) {
  const readDocument = () => {
    const raw = fsImpl.readFileSync(jsonPath);
    return { snapshot: readPrivateCommentSnapshot(raw), raw };
  };
  const readSnapshot = () => readDocument().snapshot;
  /** @param {{url?: unknown} | null | undefined} photo */
  const requireKey = (photo) => {
    const key = photoCommentKey(photo);
    if (!key) throw new Error('Photo identity unavailable.');
    return key;
  };

  const selectComment = (snapshot, key) => ({
    key, comment: readPhotoComments(snapshot.privatePhotoComments).entries[key] ?? '', precondition: 'exact-comment-v1'
  });

  // Read only one selected value for review; no independent-writer lock is implied.
  const readReviewSnapshot = () => {
    const bytes = readBoundedRegularFile(jsonPath, {fsImpl,maxBytes:8 * 1024 * 1024,allowMissing:true});
    if (bytes === null) return {};
    return readPrivateCommentSnapshot(bytes);
  };

  return {
    // ponytail: load the existing private store once; expose only membership keys internally.
    keys() { return new Set(Object.keys(readPhotoComments(readSnapshot().privatePhotoComments).entries)); },
    // One strict private observation for new-only batch classification.
    reviewKeys() { return new Set(Object.keys(readPhotoComments(readReviewSnapshot().privatePhotoComments).entries)); },
    // Internal-only snapshot for private search; never attach these values to a response.
    entries() { return new Map(Object.entries(readPhotoComments(readSnapshot().privatePhotoComments).entries)); },
    /** @param {{url?: unknown} | null | undefined} photo */
    read(photo) {
      const key = requireKey(photo);
      return { ...selectComment(readSnapshot(), key), generation: getMutationGeneration() };
    },
    /** Private, bounded selected-value observation; never expose the raw document.
     * @param {{url?: unknown} | null | undefined} photo */
    readForReview(photo) {
      const key = requireKey(photo);
      return selectComment(readReviewSnapshot(), key);
    },
    /** @param {{url?: unknown} | null | undefined} photo @param {unknown} value @param {unknown} expected @param {unknown} [generation] */
    write(photo, value, expected, generation) {
      const key = requireKey(photo);
      const comment = normalizePhotoComment(value);
      if (comment === null) throw new Error('Invalid photo comment.');
      if (typeof expected !== 'string' || normalizePhotoComment(expected) !== expected) throw new Error('A last-read comment precondition is required.');
      if (generation !== undefined && (typeof generation !== 'string' || !/^[a-f0-9]{64}$/.test(generation))) throw new Error('A valid comment observation is required.');
      const { snapshot, raw } = readDocument();
      const previous = readPhotoComments(snapshot.privatePhotoComments);
      const current = previous.entries[key] ?? '';
      const decision = comparePhotoComment(expected, comment, current);
      /** @param {string} text @param {boolean} [conflict] */
      const result = (text, conflict = false) => ({ key, comment: text, precondition: 'exact-comment-v1',
        ...(generation === undefined ? {} : {generation:getMutationGeneration()}), ...(conflict ? {conflict:true} : {}) });
      // ponytail: a matching value is an idempotent observation, not another write.
      if (decision === 'unchanged') { invalidateMutationGeneration(); return result(comment); }
      if (decision === 'conflict' || generation !== undefined && generation !== getMutationGeneration()) return result(current, true);
      const next = { ...snapshot, privatePhotoComments: { ...snapshot.privatePhotoComments, ...withPhotoComment(key, comment, previous) } };
      writeCollectionsFile(jsonPath, `${serializeWithOpaqueExtensions(raw, snapshot, next)}\n`, fsImpl);
      return result(comment);
    }
  };
}

module.exports = { createPhotoCommentStore, inspectPhotoCommentSource };
