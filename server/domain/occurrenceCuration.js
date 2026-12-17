// @ts-check
const { createHmac, randomBytes } = require('node:crypto');
const { types } = require('node:util');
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

/** Accept only unambiguous JSON-like data before hashing a local owner. Accessors,
 * exotic objects, aliases and values lost by JSON serialization are refused.
 * This cannot recover numeric precision already lost while parsing saved JSON.
 * @param {unknown} root */
const observableJsonTree = root => {
  const pending = /** @type {Array<[unknown, number]>} */ ([[root, 0]]), seen = new WeakSet();
  let visited = 0, characters = 0;
  try {
    while (pending.length) {
      if (++visited > 1000000) return false;
      const entry = pending.pop();
      if (!entry) return false;
      const [value, depth] = entry;
      if (depth > 256) return false;
      if (value === null || typeof value === 'boolean') continue;
      if (typeof value === 'string') { characters += value.length; if (characters > 16000000) return false; continue; }
      if (typeof value === 'number') {
        if (!Number.isFinite(value) || Object.is(value, -0) || Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
        continue;
      }
      if (typeof value !== 'object' || types.isProxy(value) || seen.has(value)) return false;
      seen.add(value);
      const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
      if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
      if (array && value.length > 1000000) return false;
      const keys = Reflect.ownKeys(value);
      if (keys.length > 1000001) return false;
      if (array && keys.length !== value.length + 1) return false;
      for (const key of keys) {
        if (array && key === 'length') continue;
        if (typeof key !== 'string' || array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) return false;
        characters += key.length; if (characters > 16000000) return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return false;
        pending.push([descriptor.value, depth + 1]);
      }
    }
    return true;
  } catch { return false; }
};

/** Create one full-feed observation for an ordered membership containing local rows.
 * The opaque result detects changes, not ABA, durable identity or disk custody.
 * @param {unknown} feeds */
const createLocalOccurrenceSetObserver = feeds => {
  if (types.isProxy(feeds) || !record(feeds) || !observableJsonTree(feeds)) return null;
  let observe;
  try { observe = createOccurrenceObserver(feeds); } catch { return null; }
  return (/** @type {any[]} */ members) => {
    if (!Array.isArray(members) || !members.length || members.length > 200
      || !members.some(member => member?.reference?.source === 'local')) return null;
    const observations = members.map(member => {
      const {reference, observation} = member || {};
      if (member?.status !== 'resolved' || typeof reference?.id !== 'string') return null;
      if (reference.source === 'google') return ['google', reference.id];
      if (reference.source !== 'local' || typeof observation?.pool !== 'string'
        || !Number.isSafeInteger(observation.position)) return null;
      const rows = feeds[observation.pool];
      const row = Array.isArray(rows) ? rows[observation.position] : null;
      if (!record(row) || row.localReferenceId !== reference.id || typeof row.url !== 'string') return null;
      const token = observe({pool:observation.pool, index:observation.position, url:row.url});
      return token ? ['local', reference.id, token] : null;
    });
    if (observations.some(value => value === null)) return null;
    return createHmac('sha256', observationKey).update('manual-local-preview-v1\0').update(JSON.stringify(observations)).digest('hex');
  };
};

// Observe only known Google source fields; this is not account identity or an ABA fence.
/** @param {any[]} members @param {unknown} items @returns {string|null} */
const observeGoogleSourceSet = (members, items) => {
  try {
    if (!Array.isArray(members) || !members.length || members.length > 200
      || !Array.isArray(items) || types.isProxy(items)) return null;
    const selected = members.filter(member => member?.reference?.source === 'google');
    if (!selected.length) return null;
    const fields = ['id','url','googlePickerSessionId','googleBaseUrl','googleBaseUrlFetchedAt','baseUrl','mediaFile'];
    const observations = selected.map(member => {
      const index = member?.observation?.position, id = member?.reference?.id;
      if (member?.status !== 'resolved' || typeof id !== 'string' || !Number.isSafeInteger(index) || index < 0) return null;
      const row = items[index];
      if (types.isProxy(row) || !record(row)) return null;
      const values = fields.map(field => {
        const descriptor = Object.getOwnPropertyDescriptor(row, field);
        if (!descriptor) return ['absent'];
        if (!descriptor.enumerable || !Object.hasOwn(descriptor,'value')) return null;
        return descriptor.value === undefined ? ['undefined'] : ['value',descriptor.value];
      });
      return values.some(value => value === null) || values[0]?.[1] !== id ? null : [id,values];
    });
    if (observations.some(value => value === null) || !observableJsonTree(observations)) return null;
    return createHmac('sha256', observationKey).update('manual-google-preview-v1\0').update(JSON.stringify(observations)).digest('hex');
  } catch { return null; }
};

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

module.exports = { observeOccurrence, observeSavedDocument, createOccurrenceObserver, createLocalOccurrenceSetObserver, observeGoogleSourceSet, planOccurrenceCuration };
