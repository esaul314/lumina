// @ts-check
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { types: { isPromise } } = require('node:util');
const { readPrivatePhotoLinkSnapshot, serializePhotoLinks, writeCollectionsFile } = require('../config/collectionsCodec.js');
const { readPhotoLink, readPhotoLinks, planPhotoLink, planPhotoUnlink, inspectPhotoLinkSources, inspectPhotoLinkPreviews, inspectPhotoLinkScores } = require('../domain/photoLinks.js');
const { getMutationGeneration } = require('../config/atomicFile.js');
const { isRecord, isManualFeedId } = require('../domain/manualFeedIdentity.js');

// A mistaken async adapter must not become a truthy custody confirmation.
/** @param {unknown} value */
const synchronousValue = value => {
  if (value && (typeof value === 'object' || typeof value === 'function')
    && (isPromise(value) || ('then' in value && typeof value.then === 'function'))) {
    // Native promises may already reject; never invoke a lazy thenable to reject it.
    if (isPromise(value)) Promise.prototype.then.call(value, () => {}, () => {});
    return undefined;
  }
  return value;
};

/** Store only explicit relationships; source admission belongs to the caller.
 * Requires the application's cooperating writer owner and a synchronous,
 * non-reentrant filesystem adapter. No independent-writer lock is acquired here.
 * @param {{jsonPath:string, fsImpl?:typeof fs}} options */
function createPhotoLinksStore({ jsonPath, fsImpl = fs }) {
  const readDocument = () => {
    const raw = fsImpl.readFileSync(jsonPath);
    const snapshot = readPrivatePhotoLinkSnapshot(raw);
    const document = readPhotoLinks(snapshot.privateObservationLinks);
    // Only an absent owner represents first use. Once written, its revision survives unlink.
    if (Object.hasOwn(snapshot, 'privateObservationLinks') && document.revision === null) {
      throw new Error('Private photo links have an invalid revision.');
    }
    return { raw, snapshot, document };
  };

  /** @param {(document: ReturnType<typeof readPhotoLinks>) => ReturnType<typeof planPhotoLink>|ReturnType<typeof planPhotoUnlink>} plan
   * @param {(link:ReturnType<typeof readPhotoLink>)=>unknown} [confirmSource] */
  const apply = (plan, confirmSource) => {
    const generation = getMutationGeneration();
    const { raw, snapshot, document } = readDocument();
    const result = plan(document);
    if (result.status === 'created') {
      if (typeof confirmSource !== 'function' || !('link' in result) || !result.link) throw new Error('Source confirmation is required.');
      if (synchronousValue(confirmSource(readPhotoLink(result.link))) !== true) return { status: 'source-changed' };
    }
    if (result.status === 'created' || result.status === 'removed') {
      // ponytail: a re-entrant in-process writer invalidates the original snapshot.
      if (generation !== getMutationGeneration()) return { status: 'conflict', document: readDocument().document };
      const next = { ...snapshot, privateObservationLinks: result.document };
      writeCollectionsFile(jsonPath, `${serializePhotoLinks(raw, snapshot, next)}\n`, fsImpl);
    }
    return result;
  };

  return {
    read() { return readDocument().document; },
    localIds() { return new Set(readDocument().document.links.map(link => link.local.id)); },
    /** @param {unknown} link @param {unknown} expected @param {(link:ReturnType<typeof readPhotoLink>)=>unknown} [confirmSource] */
    link(link, expected, confirmSource) {
      return apply(document => planPhotoLink(link, expected, randomUUID(), document), confirmSource);
    },
    /** @param {unknown} id @param {unknown} expected */
    unlink(id, expected) { return apply(document => planPhotoUnlink(id, expected, randomUUID(), document)); }
  };
}

/** Recheck reviewed source observations before a new assertion.
 * Existing links and removals do not require either source to be available.
 * @param {{store:ReturnType<typeof createPhotoLinksStore>, observeOwners:()=>unknown, confirmLocalCollection:()=>unknown}} options */
function createPhotoLinksService({ store, observeOwners, confirmLocalCollection }) {
  /** @param {unknown} local @param {unknown} google */
  const observe = (local, google) => {
    if (synchronousValue(confirmLocalCollection()) !== true) return null;
    const current = inspectPhotoLinkSources(local, google, synchronousValue(observeOwners()));
    return current ? {...current.observation, descriptions:current.descriptions} : null;
  };
  /** @param {unknown} token */
  const validToken = token => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);

  // Both explicit reads use the same saved-edge and current-source admission.
  let reviewing = false, reviewReentered = false;
  /** @param {unknown} id @param {unknown} expected
   * @param {typeof inspectPhotoLinkPreviews | typeof inspectPhotoLinkScores} inspect */
  const reviewSavedPair = (id, expected, inspect) => {
    if (!isManualFeedId(id) || !isManualFeedId(expected)) throw new Error('Invalid photo link review.');
    if (reviewing) { reviewReentered = true; return {status:'conflict'}; }
    reviewing = true; reviewReentered = false;
    try {
      const generation = getMutationGeneration(), document = store.read();
      const link = document.links.find(item => item.id === id);
      if (!link) return {status:'missing'};
      if (document.revision !== expected) return {status:'conflict'};
      const current = synchronousValue(confirmLocalCollection()) === true
        ? inspect(link.local, link.google, synchronousValue(observeOwners())) : null;
      if (reviewReentered || generation !== getMutationGeneration()) return {status:'conflict'};
      if (!current || current.observation.sourcePairFingerprint !== link.sourcePairFingerprint) return {status:'source-changed'};
      return 'previews' in current
        ? {status:'ready',descriptions:current.descriptions,previews:current.previews}
        : {status:'ready',descriptions:current.descriptions,scores:current.scores};
    } finally { reviewing = false; }
  };

  return {
    read: () => store.read(),
    /** @param {unknown} id */
    status(id) {
      if (!isManualFeedId(id)) throw new Error('Invalid photo link identifier.');
      const link = store.read().links.find(item => item.id === id);
      if (!link) return { status: 'missing' };
      try {
        const current = observe(link.local, link.google);
        return { status: current && current.sourcePairFingerprint === link.sourcePairFingerprint ? 'observed' : 'needs-review',
          descriptions: current?.descriptions ?? null };
      } catch { return { status: 'needs-review', descriptions:null }; }
    },
    // Explicit reads are fresh observations, not proof of identity.
    /** @param {unknown} id @param {unknown} expected */
    reviewSaved(id, expected) { return reviewSavedPair(id, expected, inspectPhotoLinkPreviews); },
    /** @param {unknown} id @param {unknown} expected */
    reviewScores(id, expected) { return reviewSavedPair(id, expected, inspectPhotoLinkScores); },
    /** @param {unknown} local @param {unknown} google */
    preview(local, google) {
      const document = store.read(), observation = observe(local, google);
      return observation ? { status: 'ready', revision: document.revision, ...observation } : { status: 'unavailable' };
    },
    /** @param {unknown} request */
    link(request) {
      if (!isRecord(request) || !isRecord(request.link)
        || Object.keys(request).some(key => !['link', 'expected', 'localExpected', 'googleExpected'].includes(key))
        || !validToken(request.localExpected) || !validToken(request.googleExpected)) {
        throw new Error('Invalid photo link request.');
      }
      const link = readPhotoLink(request.link);
      const { expected, localExpected, googleExpected } = request;
      // An existing assertion is an observation, not proof of who wrote it.
      return store.link(link, expected, planned => {
        const current = observe(planned.local, planned.google);
        return Boolean(current && current.localExpected === localExpected && current.googleExpected === googleExpected
          && current.sourcePairFingerprint === planned.sourcePairFingerprint);
      });
    },
    /** @param {unknown} id @param {unknown} expected */
    unlink(id, expected) { return store.unlink(id, expected); }
  };
}

module.exports = { createPhotoLinksStore, createPhotoLinksService };
