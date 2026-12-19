// @ts-check
const fs = require('node:fs');
const { writeCollectionsFile, serializeWithOpaqueExtensions } = require('../config/collectionsCodec.js');
const { getMutationGeneration, invalidateMutationGeneration } = require('../config/atomicFile.js');
const { photoCommentKey, normalizePhotoComment, comparePhotoComment, readPhotoComments, withPhotoComment } = require('../domain/photoComments.js');
const { readBoundedRegularFile } = require('../utils/readBoundedRegularFile.js');

/** Local-only metadata in the existing collection file, never live photo rows.
 * Synchronous read/merge/rename avoids interleaving with other in-process writers.
 * @param {{jsonPath: string, fsImpl?: typeof fs}} options
 */
function createPhotoCommentStore({ jsonPath, fsImpl = fs }) {
  const readDocument = () => {
    const raw = fsImpl.readFileSync(jsonPath);
    const snapshot = JSON.parse(raw.toString('utf8'));
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('Collection snapshot is not a record.');
    }
    return { snapshot, raw };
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
    const snapshot = JSON.parse(new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes));
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Private comment owner unavailable.');
    return snapshot;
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

module.exports = { createPhotoCommentStore };
