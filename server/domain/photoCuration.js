// @ts-check
const { createHash } = require('node:crypto');
const { normalizeReliablePhotoAddedAt } = require('./photoTimestamps.js');
const { isManualReference } = require('./manualFeedIdentity.js');
/** Classify saved metadata without coercion or a claim of human provenance. @param {unknown} value */
const savedScore = value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10 ? value : null;
/** @param {unknown} value */
const scoreState = value => value === null || value === undefined ? 'unrated' : savedScore(value) !== null ? 'scored' : 'unknown';
/** @param {unknown} value */
const membershipState = value => value === true ? 'true' : value === false ? 'false' : 'unknown';
// Saved-field fingerprints are observations, not media identities or durable revisions.
/** @typedef {{rating?:number|null,loved?:boolean,isBroken?:false}} CurationPatch */
/** @typedef {{url:string,patch:CurationPatch,expected:{revision:string,owners:string,generation?:string},capability:string}} CurationPayload */
/** @typedef {{pool:string,index:number,row:Record<string,unknown>}} CurationRow */
/** @param {unknown} value */
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {Record<string,unknown>} collections @param {string} url @returns {CurationRow[]} */
const curationRows = (collections, url) => Object.entries(collections).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  .flatMap(([pool, rows]) => Array.isArray(rows) ? rows.flatMap((row,index) => row?.url === url ? [{pool,index,row}] : []) : []);
/** @param {Record<string,unknown>} row */
const observedFields = row => [scoreState(row.rating), savedScore(row.rating), membershipState(row.loved),
  scoreState(row.rating) === 'unknown' ? fingerprint(row.rating) : null,
  membershipState(row.loved) === 'unknown' ? fingerprint(row.loved ?? null) : null];
// Invalid reference values must not be serialized or treated as identity.
/** @param {Record<string,unknown>} row */
const referenceObservation = row => typeof row.localReferenceId === 'string'
  && isManualReference({source:'local',id:row.localReferenceId}) ? row.localReferenceId : null;
/** @param {CurationRow} occurrence */
const hasInvalidReference = ({row}) => Object.prototype.hasOwnProperty.call(row,'localReferenceId') && referenceObservation(row) === null;
/** @param {CurationRow[]} rows @param {string} url */
const curationRevision = (rows,url,recovery = false) => fingerprint([url,...(recovery ? ['recovery'] : []),rows.map(({pool,index,row}) => [pool,index,...observedFields(row),...(recovery ? [membershipState(row.isBroken),fingerprint(referenceObservation(row))] : [])])]);
/** Observe recorded occurrence clues, not durable cross-source identity. @param {CurationRow} occurrence */
// ponytail: one current observation shape; in-flight old reviews can refresh.
const ownerObservation = ({pool,index,row}) =>
  [pool,index,normalizeReliablePhotoAddedAt(row.addedAt),referenceObservation(row)];
/** @param {CurationRow[]} rows @param {string} url */
const curationOwners = (rows,url) => fingerprint([url,rows.map(ownerObservation)]);
/** @param {unknown} patch @returns {patch is CurationPatch} */
const curationPatchValid = patch => record(patch) && Object.keys(patch).length > 0
  && Object.keys(patch).every(key => key === 'rating' ? patch.rating === null || savedScore(patch.rating) !== null
    : key === 'loved' ? typeof patch.loved === 'boolean' : key === 'isBroken' && patch.isBroken === false);
/** @param {unknown} value */
const token = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const GENERATION_CAPABILITY = 'curated-fields-generation-v1';
/** @param {unknown} input @returns {CurationPayload|null} */
const curationPatchRequest = input => record(input) && typeof input.url === 'string' && input.url.trim() && input.url.length <= 8192
  && curationPatchValid(input.patch)
  && record(input.expected) && token(input.expected.revision) && token(input.expected.owners)
  && (input.capability === 'curated-fields-v1' || input.capability === GENERATION_CAPABILITY
    && token(input.expected.generation) && Object.keys(input.patch).length === 1
    && ['rating','loved'].includes(Object.keys(input.patch)[0]))
  && (input.patch.isBroken !== false || token(input.expected.generation))
  && Object.keys(input.expected).every(key => ['revision','owners','generation'].includes(key))
  && Object.keys(input).every(key => ['url', 'patch', 'expected', 'capability'].includes(key))
  ? {url:input.url, patch:{...input.patch}, expected:{revision:/** @type {string} */(input.expected.revision), owners:/** @type {string} */(input.expected.owners), ...(input.patch.isBroken === false || input.capability === GENERATION_CAPABILITY ? {generation:/** @type {string} */(input.expected.generation)} : {})}, capability:input.capability} : null;

/** Pure readiness and allowlisted confirmation; raw private/provider fields never leave this boundary.
 * @param {{url:string,collections:Record<string,unknown>,persisted:Record<string,unknown>,externalCollections?:Record<string,unknown>,possibleGoogleAlias?:boolean,googleProxy?:boolean,recovery?:boolean,recoveryGeneration?:string}} input */
const projectPhotoCuration = ({url, collections, persisted, externalCollections = {}, possibleGoogleAlias = false, googleProxy = false, recovery = false, recoveryGeneration = ''}) => {
  const rows = curationRows(persisted, url), runtime = curationRows(collections, url);
  const external = curationRows(externalCollections, url).length > 0;
  const reason = googleProxy ? 'Google proxy rows are read-only in this editor.'
    : possibleGoogleAlias && (rows.length || runtime.length) ? 'Possible mixed local/Google ownership is read-only.'
      : external ? (runtime.length ? 'Mixed local/external ownership is read-only.' : 'External rows are read-only.')
      : !rows.length || !runtime.length ? 'Image is no longer present in both local runtime and saved collections.'
        : recovery && (rows.length !== 1 || runtime.length !== 1) ? 'Recovery requires exactly one saved local occurrence.'
          : rows.some(hasInvalidReference) || runtime.some(hasInvalidReference) ? 'A local reference is invalid; review the saved collection before editing.'
            : curationOwners(rows,url) !== curationOwners(runtime,url) ? 'Runtime and saved photo observations differ. Refresh the admin after resolving the existing writer.'
              : curationRevision(rows,url,recovery) !== curationRevision(runtime,url,recovery) ? 'Runtime and saved curation differ. Refresh the admin after resolving the existing writer.' : '';
  return {url, capability:'curated-fields-v1', editable:!reason, reason,
    legacyEditable: !rows.length && !runtime.length && external, count:rows.length,
    expected:{revision:curationRevision(rows,url,recovery), owners:curationOwners(rows,url), ...(recovery ? {generation:recoveryGeneration} : {})},
    occurrences:rows.slice(0, 20).map(({pool, index, row}) => ({pool:pool.slice(0,200), position:index + 1, savedScore:savedScore(row.rating), scoreState:scoreState(row.rating), membership:membershipState(row.loved)}))};
};
/** CAS decision protects owner changes; identical retry confirms actual current disk, not a prior echo.
 * @param {ReturnType<typeof projectPhotoCuration>} current @param {Record<string,unknown>} persisted @param {CurationPayload} payload */
const decidePhotoCuration = (current, persisted, {url, expected, patch}) => {
  if (!current.editable || current.expected.owners !== expected.owners) return 'conflict';
  const persistedMatches = curationRows(persisted, url)
    .every(({row}) => Object.entries(patch).every(([key, value]) => row[key] === value));
  if (persistedMatches) return 'confirmed';
  return current.expected.revision === expected.revision ? 'write' : 'conflict';
};
/** A retained Google cache row is its own local owner; hashes are observations,
 * not proof of account identity or a cross-process revision.
 * @param {string} url @param {Record<string,unknown>} row
 */
const projectGooglePhotoCuration = (url, row) => {
  const source = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'rating' && key !== 'loved'));
  return {url, capability:'curated-fields-v1', owner:'google', editable:true, reason:'', count:1,
    expected:{revision:fingerprint([url,row]), owners:fingerprint([url,source])},
    occurrences:[{pool:'Google Photos',savedScore:savedScore(row.rating),
      scoreState:scoreState(row.rating),membership:membershipState(row.loved)}]};
};

/** Confirm only current values; an identical result is not proof of who wrote it.
 * @param {ReturnType<typeof projectGooglePhotoCuration>} current
 * @param {Record<string,unknown>} row @param {CurationPayload} payload
 */
const decideGooglePhotoCuration = (current, row, payload) => {
  if (!curationPatchRequest(payload) || Object.hasOwn(payload.patch,'isBroken')
    || !current.editable || current.expected.owners !== payload.expected.owners
    || payload.capability === GENERATION_CAPABILITY && current.expected.revision !== payload.expected.revision) return 'conflict';
  if (Object.entries(payload.patch).every(([key,value]) => row[key] === value)) return 'confirmed';
  return current.expected.revision === payload.expected.revision ? 'write' : 'conflict';
};

/** @param {Record<string,unknown>} collections @param {string} url @param {CurationPatch} patch */
const patchCuratedRows = (collections, url, patch) => Object.fromEntries(Object.entries(collections)
  .map(([pool, rows]) => [pool, Array.isArray(rows) ? rows.map(row => row?.url === url ? {...row, ...patch} : row) : rows]));

/** Only the original runtime observation can prove an uncertain rename committed this patch.
 * Compare every saved field/occurrence position after the patch; never repair arbitrary divergence.
 * Other metadata/private sections are neither restored nor rewritten.
 * @param {Parameters<typeof projectPhotoCuration>[0]} context @param {CurationPayload} payload
 */
const confirmCommittedPhotoCuration = (context, {url,expected,patch}) => {
  const original = projectPhotoCuration({...context,url,persisted:context.collections});
  const confirmed = projectPhotoCuration({...context,url,collections:patchCuratedRows(context.collections,url,patch)});
  return original.editable && original.expected.owners === expected.owners
    && original.expected.revision === expected.revision && confirmed.editable
    && confirmed.expected.owners === expected.owners ? confirmed : null;
};

module.exports = { GENERATION_CAPABILITY, savedScore, scoreState, membershipState, curationPatchRequest, projectPhotoCuration, decidePhotoCuration, projectGooglePhotoCuration, decideGooglePhotoCuration, patchCuratedRows, confirmCommittedPhotoCuration };
