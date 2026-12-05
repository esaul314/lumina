// @ts-check
const fs = require('node:fs');
const { writeCollectionsFile } = require('../config/collectionsCodec.js');
const { photoCommentKey, normalizePhotoComment, comparePhotoComment, readPhotoComments, withPhotoComment } = require('../domain/photoComments.js');

/** Local-only metadata in the existing collection file, never live photo rows.
 * Synchronous read/merge/rename avoids interleaving with other in-process writers.
 * @param {{jsonPath: string, fsImpl?: typeof fs}} options
 */
function createPhotoCommentStore({ jsonPath, fsImpl = fs }) {
  const readSnapshot = () => {
    const raw = fsImpl.readFileSync(jsonPath, 'utf8');
    const snapshot = JSON.parse(raw);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('Collection snapshot is not a record.');
    }
    return snapshot;
  };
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
      const snapshot = readSnapshot();
      const previous = readPhotoComments(snapshot.privatePhotoComments);
      const current = previous.entries[key] ?? '';
      const decision = comparePhotoComment(expected, comment, current);
      if (decision === 'unchanged') return { key, comment, precondition: 'exact-comment-v1' };
      if (decision === 'conflict') return { key, comment: current, precondition: 'exact-comment-v1', conflict: true };
      const next = { ...snapshot, privatePhotoComments: withPhotoComment(key, comment, previous) };
      writeCollectionsFile(jsonPath, `${JSON.stringify(next, null, 2)}\n`, fsImpl);
      return { key, comment, precondition: 'exact-comment-v1' };
    }
  };
}

module.exports = { createPhotoCommentStore };
