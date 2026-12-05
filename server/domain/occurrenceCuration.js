// @ts-check
const { createHmac, randomBytes } = require('node:crypto');
const { curationPatchRequest } = require('./photoCuration.js');

// Tokens are process-local observations, not durable IDs. Keying the digest also
// prevents an exposed token from being a plain hash of private feed metadata.
const observationKey = randomBytes(32);
// Byte-level saved observation is distinct from parsed occurrence observations.
/** @param {Buffer} raw */
const observeSavedDocument = raw => Buffer.isBuffer(raw)
  ? createHmac('sha256', observationKey).update('saved-json-v1\0').update(raw).digest('hex') : null;
/** @param {string} feedToken @param {string} pool @param {number} index @param {string} url */
const occurrenceToken = (feedToken, pool, index, url) => createHmac('sha256', observationKey)
  .update(JSON.stringify([feedToken, pool, index, url])).digest('hex');

/** @param {unknown} value @returns {value is Record<string,unknown>} */
const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Validate a selector without treating an observed position as identity.
 * @param {unknown} value
 * @returns {value is {url:string,pool:string,index:number,expected?:unknown,patch?:unknown}} */
const validOccurrence = value => Boolean(record(value)
  && typeof value.url === 'string' && value.url.trim() && value.url.length <= 8192
  && typeof value.pool === 'string' && value.pool.length > 0 && value.pool.length <= 1024
  && typeof value.index === 'number' && Number.isSafeInteger(value.index) && value.index >= 0);

/** Full-feed observation deliberately rejects even unrelated feed changes. It is
 * conservative until writers share an inter-process lock and durable identity.
 * @param {Record<string,unknown>} feeds */
const createOccurrenceObserver = feeds => {
  const feedToken = createHmac('sha256', observationKey).update(JSON.stringify(feeds)).digest('hex');
  return (/** @type {{url:string,pool:string,index:number}} */ target) => {
    if (!validOccurrence(target) || !Object.hasOwn(feeds, target.pool)) return null;
    const rows = feeds[target.pool];
    return Array.isArray(rows) && rows[target.index]?.url === target.url
      ? occurrenceToken(feedToken, target.pool, target.index, target.url) : null;
  };
};
/** @param {Record<string,unknown>} feeds @param {{url:string,pool:string,index:number}} target */
const observeOccurrence = (feeds, target) => createOccurrenceObserver(feeds)(target);

/** Return a one-row patch only while the complete observation still matches.
 * No persistence or runtime/playback publication occurs here.
 * @param {Record<string,unknown>} feeds @param {unknown} request */
const planOccurrenceCuration = (feeds, request) => {
  if (!validOccurrence(request) || typeof request.expected !== 'string'
    || !/^[a-f0-9]{64}$/.test(request.expected)
    || Object.keys(request).some(key => !['url','pool','index','expected','patch'].includes(key))) return null;
  // Reuse the existing strict field allowlist without broadening the public API.
  const decoded = curationPatchRequest({url:request.url,patch:request.patch,capability:'curated-fields-v1',
    expected:{revision:request.expected,owners:request.expected}});
  if (!decoded || observeOccurrence(feeds, request) !== request.expected) return null;
  const rows = /** @type {Record<string,unknown>[]} */ (feeds[request.pool]);
  return {...feeds, [request.pool]:rows.map((row,index) => index === request.index ? {...row,...decoded.patch} : row)};
};

module.exports = { observeOccurrence, observeSavedDocument, createOccurrenceObserver, planOccurrenceCuration };
