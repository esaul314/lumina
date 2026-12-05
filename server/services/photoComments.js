// @ts-check
const fs = require('node:fs');
const { writeCollectionsFile, serializeWithOpaqueExtensions } = require('../config/collectionsCodec.js');
const { photoCommentKey, normalizePhotoComment, comparePhotoComment, readPhotoComments, withPhotoComment } = require('../domain/photoComments.js');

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

  return {
    // ponytail: load the existing private store once; expose only membership keys internally.
    keys() { return new Set(Object.keys(readPhotoComments(readSnapshot().privatePhotoComments).entries)); },
    // Internal-only snapshot for private search; never attach these values to a response.
    entries() { return new Map(Object.entries(readPhotoComments(readSnapshot().privatePhotoComments).entries)); },
    /** @param {{url?: unknown} | null | undefined} photo */
    read(photo) {
      const key = requireKey(photo);
      const comments = readPhotoComments(readSnapshot().privatePhotoComments);
      return { key, comment: comments.entries[key] ?? '', precondition: 'exact-comment-v1' };
    },
    /** @param {{url?: unknown} | null | undefined} photo @param {unknown} value @param {unknown} expected */
    write(photo, value, expected) {
      const key = requireKey(photo);
      const comment = normalizePhotoComment(value);
      if (comment === null) throw new Error('Invalid photo comment.');
      if (typeof expected !== 'string' || normalizePhotoComment(expected) !== expected) throw new Error('A last-read comment precondition is required.');
      const { snapshot, raw } = readDocument();
      const previous = readPhotoComments(snapshot.privatePhotoComments);
      const current = previous.entries[key] ?? '';
      const decision = comparePhotoComment(expected, comment, current);
      if (decision === 'unchanged') return { key, comment, precondition: 'exact-comment-v1' };
      if (decision === 'conflict') return { key, comment: current, precondition: 'exact-comment-v1', conflict: true };
      const next = { ...snapshot, privatePhotoComments: withPhotoComment(key, comment, previous) };
      writeCollectionsFile(jsonPath, `${serializeWithOpaqueExtensions(raw, snapshot, next)}\n`, fsImpl);
      return { key, comment, precondition: 'exact-comment-v1' };
    }
  };
}

module.exports = { createPhotoCommentStore };
