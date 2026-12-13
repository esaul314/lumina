// @ts-check
// A single private receipt travels with an explicitly reviewed cache row.
// These pure transformations do not read, write, authenticate or prove identity.
const { isDeepStrictEqual } = require('node:util');
const GOOGLE_SOURCE_UNDO = '__luminaGoogleSourceUndoV1';
// An absent prior row can be removed only after its complete contents still match.
const REMOVE_REVIEWED_SOURCE_ROW = Symbol('remove reviewed source row');
const changedFields = ['googleBaseUrl','googlePickerSessionId','googleBaseUrlFetchedAt'];
const observedFields = [...changedFields,'id','source','url','baseUrl','mediaFile'];
/** @param {unknown} value @returns {value is Record<string,any>} */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {Record<string,any>} value @param {string[]} fields */
const pick = (value, fields) => Object.fromEntries(fields.filter(field => Object.hasOwn(value,field)).map(field => [field,value[field]]));
/** @param {any} value @returns {any} */
const copyJson = value => JSON.parse(JSON.stringify(value));
// Shape is not authenticity; the effect owner also validates trusted URL/session use.
/** @param {unknown} row @returns {row is Record<string,any>} */
const validStoredGoogleSource = row => {
  if (!record(row)) return false;
  /** @param {string} key @param {(value:any)=>boolean} valid */
  const optional = (key,valid) => !Object.hasOwn(row,key) || row[key] === null || valid(row[key]);
  /** @param {number} limit @returns {(value:unknown)=>boolean} */
  const text = limit => value => typeof value === 'string' && value.length <= limit && value.isWellFormed();
  /** @param {unknown} value */
  const timestamp = value => {
    const number = typeof value === 'number' ? value
      : typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(number) && number >= 0 && !Object.is(number,-0);
  };
  return optional('googleBaseUrl',text(8192)) && optional('googlePickerSessionId',text(1024))
    && optional('googleBaseUrlFetchedAt',timestamp);
};
/** @param {unknown} value */
const validSource = value => validStoredGoogleSource(value) && Object.keys(value).length === changedFields.length
  && changedFields.every(field => Object.hasOwn(value,field))
  && typeof value.googleBaseUrl === 'string' && Boolean(value.googleBaseUrl)
  && typeof value.googlePickerSessionId === 'string' && Boolean(value.googlePickerSessionId)
  && Number.isSafeInteger(value.googleBaseUrlFetchedAt) && value.googleBaseUrlFetchedAt >= 0;

// Unknown or malformed receipts are retained rather than silently discarded.
/** @param {unknown} row */
const hasGoogleSourceUndo = row => record(row) && Object.hasOwn(row,GOOGLE_SOURCE_UNDO);
/** @param {unknown} value */
const validMediaObservation = value => value === 'absent' || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
/** @param {unknown} left @param {unknown} right */
const sameGoogleSourceObservation = (left,right) => record(left) && record(right)
  && isDeepStrictEqual(pick(left,observedFields),pick(right,observedFields));

/** Preserve all unrelated JSON fields and remember the exact prior access fields.
 * The effect owner must validate the URL and prove the current row is the reviewed row.
 * @param {Record<string,any>} row @param {Record<string,any>} source @param {string} mediaDigest
 * @returns {Record<string,any>|null} */
const associateReviewedGoogleSource = (row, source, mediaDigest, created = false) => {
  if (typeof created !== 'boolean' || !validStoredGoogleSource(row) || typeof row.id !== 'string' || !row.id || hasGoogleSourceUndo(row) || !validSource(source)
    || !validMediaObservation(mediaDigest)) return null;
  try {
    const next = {...row,...source};
    const receipt = {version:1,before:created ? null : copyJson(pick(row,changedFields)),
      expected:copyJson(created ? next : pick(next,observedFields)),mediaDigest};
    return {...next,[GOOGLE_SOURCE_UNDO]:receipt};
  } catch { return null; }
};

// Validate the private receipt and current source without discarding later edits.
/** @param {Record<string,any>} row @returns {Record<string,any>|null} */
const currentReceipt = row => {
  if (!hasGoogleSourceUndo(row)) return null;
  const receipt = row[GOOGLE_SOURCE_UNDO];
  if (!record(receipt) || receipt.version !== 1 || Object.keys(receipt).sort().join(',') !== 'before,expected,mediaDigest,version'
    || !validMediaObservation(receipt.mediaDigest) || !record(receipt.expected)
    || !validSource(pick(receipt.expected,changedFields))) return null;
  if (receipt.before === null) {
    if (Object.hasOwn(receipt.expected,GOOGLE_SOURCE_UNDO)
      || !isDeepStrictEqual(pick(row,observedFields),pick(receipt.expected,observedFields))) return null;
  } else if (!validStoredGoogleSource(receipt.before) || Object.keys(receipt.before).some(key => !changedFields.includes(key))
    || Object.keys(receipt.expected).some(key => !observedFields.includes(key))
    || !isDeepStrictEqual(pick(row,observedFields),receipt.expected)) return null;
  return receipt;
};
/** @param {Record<string,any>} row */
const withoutReceipt = row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== GOOGLE_SOURCE_UNDO));

/** Restore the previous access fields, or remove an unchanged newly created row.
 * A changed newly created row is never removed because it may contain human work.
 * @param {Record<string,any>} row @returns {Record<string,any>|symbol|null} */
const undoReviewedGoogleSource = row => {
  const receipt = currentReceipt(row);
  if (!receipt) return null;
  if (receipt.before === null) {
    return isDeepStrictEqual(withoutReceipt(row),receipt.expected) ? REMOVE_REVIEWED_SOURCE_ROW : null;
  }
  try {
    const retained = Object.fromEntries(Object.entries(row).filter(([key]) => key !== GOOGLE_SOURCE_UNDO && !changedFields.includes(key)));
    return {...retained,...copyJson(receipt.before)};
  } catch { return null; }
};

/** Keep the reviewed source while preserving later unrelated row edits.
 * @param {Record<string,any>} row @returns {Record<string,any>|null} */
const keepReviewedGoogleSource = row => currentReceipt(row) ? withoutReceipt(row) : null;

module.exports = { GOOGLE_SOURCE_UNDO, REMOVE_REVIEWED_SOURCE_ROW, hasGoogleSourceUndo, sameGoogleSourceObservation, validStoredGoogleSource, associateReviewedGoogleSource, undoReviewedGoogleSource, keepReviewedGoogleSource };
