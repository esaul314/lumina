// @ts-check
const { createHash } = require('node:crypto');
const { isManualFeedId, isManualReference, isRecord, resolveManualMembers } = require('./manualFeedIdentity.js');
const { createLocalOccurrenceSetObserver, observeGoogleSourceSet } = require('./occurrenceCuration.js');
const { getPossibleGoogleProxyId } = require('./googlePhotoProxy.js');
const { savedScore, scoreState } = require('./photoCuration.js');

/** @typedef {{id:string, local:{source:'local',id:string}, google:{source:'google',id:string}, sourcePairFingerprint:string}} PhotoLink */
/** @typedef {{version:1, revision:string|null, links:PhotoLink[]}} PhotoLinks */

const PHOTO_LINK_LIMIT = 10000;
/** @param {unknown} value @returns {value is string} */
const isFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
/** @param {unknown} value @returns {value is string|null} */
const isRevision = value => value === null || isManualFeedId(value);
/** @param {unknown} value @param {string[]} keys @returns {value is Record<string, unknown>} */
const hasKeys = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));
/** @returns {never} */
const invalid = () => { throw new Error('Photo links are unavailable or invalid.'); };

/** Decode one private assertion, not a shared photo ID.
 * @param {unknown} value @returns {PhotoLink} */
const readLink = value => {
  if (!hasKeys(value, ['id', 'local', 'google', 'sourcePairFingerprint']) || !isManualFeedId(value.id)
    || !isManualReference(value.local) || value.local.source !== 'local' || !isManualFeedId(value.local.id)
    || !isManualReference(value.google) || value.google.source !== 'google' || !isFingerprint(value.sourcePairFingerprint)) return invalid();
  return {
    id: value.id,
    local: { source: 'local', id: value.local.id },
    google: { source: 'google', id: value.google.id },
    sourcePairFingerprint: value.sourcePairFingerprint
  };
};
/** @param {PhotoLink} link */
const pairKey = link => JSON.stringify([link.local.id, link.google.id]);
/** @param {PhotoLink} left @param {PhotoLink} right */
const sameLink = (left, right) => left.id === right.id && pairKey(left) === pairKey(right)
  && left.sourcePairFingerprint === right.sourcePairFingerprint;

/** Read a versioned private link document; absence means no links, not migration.
 * @param {unknown} value @returns {PhotoLinks} */
const readPhotoLinks = value => {
  if (value === undefined) return { version: 1, revision: null, links: [] };
  if (!hasKeys(value, ['version', 'revision', 'links']) || value.version !== 1
    || !isRevision(value.revision) || !Array.isArray(value.links) || value.links.length > PHOTO_LINK_LIMIT
    || (value.revision === null && value.links.length)) return invalid();
  const links = Array.from(value.links, readLink);
  if (new Set(links.map(link => link.id)).size !== links.length
    || new Set(links.map(pairKey)).size !== links.length) return invalid();
  return { version: 1, revision: value.revision, links };
};

/** Plan one explicit assertion; never merge metadata or infer transitivity.
 * @param {unknown} value @param {unknown} expected @param {unknown} nextRevision @param {unknown} valueDocument */
const planPhotoLink = (value, expected, nextRevision, valueDocument) => {
  const link = readLink(value), document = readPhotoLinks(valueDocument);
  if (!isRevision(expected) || !isManualFeedId(nextRevision) || nextRevision === document.revision) return invalid();
  const existing = document.links.find(item => item.id === link.id);
  if (existing) return { status: sameLink(existing, link) ? 'existing' : 'conflict', document, link: existing };
  if (expected !== document.revision) return { status: 'conflict', document };
  const duplicate = document.links.find(item => pairKey(item) === pairKey(link));
  if (duplicate) return { status: 'duplicate', document, link: duplicate };
  if (document.links.length >= PHOTO_LINK_LIMIT) return { status: 'full', document };
  return {
    status: 'created',
    document: { version: 1, revision: nextRevision, links: [...document.links, link] },
    link
  };
};

/** Unlink only the reviewed edge. An empty document keeps its new revision.
 * @param {unknown} id @param {unknown} expected @param {unknown} nextRevision @param {unknown} valueDocument */
const planPhotoUnlink = (id, expected, nextRevision, valueDocument) => {
  const document = readPhotoLinks(valueDocument);
  if (!isManualFeedId(id) || !isRevision(expected) || !isManualFeedId(nextRevision)
    || nextRevision === document.revision) return invalid();
  if (!document.links.some(link => link.id === id)) return { status: 'missing', document };
  if (expected !== document.revision) return { status: 'conflict', document };
  return {
    status: 'removed',
    document: { version: 1, revision: nextRevision, links: document.links.filter(link => link.id !== id) }
  };
};

/** Observe both sources without persisting source data or claiming identity.
 * Preview tokens are process-local. The saved Google-source digest is bound to
 * the local URL and detects known changes, not account identity or image bytes.
 * @param {unknown} local @param {unknown} google @param {unknown} owners @param {boolean} [includeScores] */
const inspectPhotoLinkDetails = (local, google, owners, includeScores = false) => {
  try {
    if (!isManualReference(local) || local.source !== 'local' || !isManualFeedId(local.id)
      || !isManualReference(google) || google.source !== 'google' || !isRecord(owners)
      || !isRecord(owners.local) || !isRecord(owners.google) || !Array.isArray(owners.google.items)) return null;
    const [localMember, googleMember] = resolveManualMembers([local, google], owners);
    if (localMember?.status !== 'resolved' || googleMember?.status !== 'resolved') return null;
    const observeLocal = createLocalOccurrenceSetObserver(owners.local.collections);
    const localExpected = observeLocal?.([localMember]);
    const googleObservation = observeGoogleSourceSet([googleMember], owners.google.items);
    const position = 'observation' in googleMember ? googleMember.observation?.position : null;
    const localPosition = 'observation' in localMember ? localMember.observation?.position : null;
    const pool = 'observation' in localMember ? localMember.observation?.pool : null;
    if (!localExpected || !googleObservation || typeof position !== 'number' || typeof localPosition !== 'number'
      || typeof pool !== 'string' || !isRecord(owners.local.collections)) return null;
    const row = owners.google.items[position], localRows = owners.local.collections[pool];
    const localRow = Array.isArray(localRows) ? localRows[localPosition] : null;
    if (!isRecord(row) || !isRecord(localRow) || typeof localRow.url !== 'string') return null;
    // The strict cache reader supplies these raw aliases before URL normalization.
    const aliases = owners.google.items.map(item => {
      if (!isRecord(item)) return null;
      const field = Object.getOwnPropertyDescriptor(item, 'identitySourceUrls');
      return field?.enumerable && Object.hasOwn(field, 'value') && Array.isArray(field.value)
        && field.value.length <= 4 && Object.keys(field.value).length === field.value.length
        && field.value.every(value => typeof value === 'string') ? field.value : null;
    });
    if (aliases.some(value => !value)) return null;
    const knownAliases = /** @type {string[][]} */ (aliases);
    if (knownAliases.some((values,index) => values.some(value => {
      const possible = getPossibleGoogleProxyId(value);
      return possible && (index === position ? possible !== google.id : possible === google.id);
    }))) return null;
    const googleExpected = createHash('sha256').update('lumina-photo-link-google-aliases-v1\0')
      .update(JSON.stringify([googleObservation,knownAliases[position]])).digest('hex');
    const session = Object.getOwnPropertyDescriptor(row, 'googlePickerSessionId');
    if (!session?.enumerable || !Object.hasOwn(session, 'value') || typeof session.value !== 'string'
      || !session.value || session.value.length > 4096 || session.value.trim() !== session.value) return null;
    const sourcePairFingerprint = createHash('sha256').update('lumina-photo-link-source-v1\0')
      .update(JSON.stringify([local.id, localRow.url, google.id, session.value])).digest('hex');
    /** @param {Record<string,unknown>} value */
    const title = value => {
      const field = Object.getOwnPropertyDescriptor(value, 'title');
      const text = field?.enumerable && Object.hasOwn(field, 'value') ? field.value : null;
      return typeof text === 'string' && text.trim() ? Array.from(text.trim()).slice(0,200).join('') : 'Untitled photo';
    };
    return {
      observation:{ localExpected, googleExpected, sourcePairFingerprint },
      descriptions:{local:{title:title(localRow),pool:Array.from(pool.trim()).slice(0,200).join('') || 'Unknown pool'},google:{title:title(row)}},
      previewCandidates:{local:localRow.url,google:row.url},
      ...(includeScores ? {scores:{local:projectSavedScore(localRow.rating),google:projectSavedScore(row.rating)}} : {})
    };
  } catch { return null; }
};

// A saved score is a source-local observation, not proof of human authorship.
/** @param {unknown} value */
const projectSavedScore = value => ({state:scoreState(value), value:savedScore(value)});

// The ordinary source/status projection intentionally never exposes image addresses.
/** @param {unknown} local @param {unknown} google @param {unknown} owners */
const inspectPhotoLinkSources = (local, google, owners) => {
  const details = inspectPhotoLinkDetails(local, google, owners);
  return details ? {observation:details.observation, descriptions:details.descriptions} : null;
};

// Only an explicit preview may receive supported source addresses; it performs no I/O.
/** @param {unknown} value @returns {string|null} */
const externalPreviewCandidate = value => {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)
    || /[\s\\]/u.test(value) || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  try {
    const url = new URL(value);
    return ['http:','https:'].includes(url.protocol) && !url.username && !url.password ? value : null;
  } catch { return null; }
};
/** @param {unknown} value */
const googlePreviewMatch = value => typeof value === 'string' && value.length <= 8192
  ? /^\/api\/google-photos\/media\/([A-Za-z0-9_-]+)\?w=2560&h=1440(?![\s\S])/.exec(value) : null;
/** @param {unknown} value @returns {value is {local:string|null,google:string|null}} */
const validPhotoLinkPreviews = value => hasKeys(value,['local','google'])
  && (value.local === null || (typeof value.local === 'string' && externalPreviewCandidate(value.local) === value.local))
  && (value.google === null || Boolean(googlePreviewMatch(value.google)));
/** @param {unknown} local @param {unknown} google @param {unknown} owners */
const inspectPhotoLinkPreviews = (local, google, owners) => {
  const details = inspectPhotoLinkDetails(local, google, owners);
  if (!details || !isManualReference(google)) return null;
  const candidate = details.previewCandidates.google;
  const match = googlePreviewMatch(candidate);
  return {observation:details.observation, descriptions:details.descriptions,
    previews:{local:externalPreviewCandidate(details.previewCandidates.local),google:match?.[1] === google.id ? candidate : null}};
};

// Scores are returned only for a separately requested comparison.
/** @param {unknown} local @param {unknown} google @param {unknown} owners */
const inspectPhotoLinkScores = (local, google, owners) => {
  const details = inspectPhotoLinkDetails(local, google, owners, true);
  return details?.scores ? {observation:details.observation, descriptions:details.descriptions, scores:details.scores} : null;
};

/** @param {unknown} local @param {unknown} google @param {unknown} owners */
const observePhotoLinkSources = (local, google, owners) => inspectPhotoLinkSources(local, google, owners)?.observation ?? null;

/** Missing or changed sources never remove or replace a saved assertion.
 * @param {unknown} value @param {unknown} owners */
const photoLinkSourceStatus = (value, owners) => {
  const link = readLink(value), current = observePhotoLinkSources(link.local, link.google, owners);
  return current && current.sourcePairFingerprint === link.sourcePairFingerprint ? 'observed' : 'needs-review';
};

module.exports = { PHOTO_LINK_LIMIT, readPhotoLink: readLink, readPhotoLinks, planPhotoLink, planPhotoUnlink,
  inspectPhotoLinkSources, inspectPhotoLinkPreviews, inspectPhotoLinkScores, validPhotoLinkPreviews, observePhotoLinkSources, photoLinkSourceStatus };
