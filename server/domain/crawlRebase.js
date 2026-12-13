// @ts-check
const { isDeepStrictEqual } = require('node:util');

/** @typedef {Record<string, unknown>} CrawlPhoto */
/** @typedef {Record<string, CrawlPhoto[]>} CrawlCollections */
const metadataFields = ['orientation', 'width', 'height'];
/** @param {CrawlPhoto} row */
const withoutMetadata = row => Object.fromEntries(Object.entries(row)
  .filter(([field]) => !metadataFields.includes(field)));
/** @param {CrawlCollections} left @param {CrawlCollections} right */
const sameKeys = (left, right) => left && right && Object.keys(left).length === Object.keys(right).length
  && Object.keys(left).every(key => Object.prototype.hasOwnProperty.call(right, key));

/** Capture object identity before an asynchronous crawl, without copying rows.
 * @param {CrawlCollections} collections @returns {CrawlCollections} */
const captureCrawlRows = collections => Object.fromEntries(Object.entries(collections)
  .map(([pool, rows]) => [pool, Array.isArray(rows) ? rows.slice() : rows]));

/** Rebase only proven metadata changes on retained, unambiguous old rows.
 * Unknown shapes, pruned/reordered/cloned rows, duplicate URLs or any other
 * concurrent edit fail closed; a null result means the caller must conflict.
 * @param {CrawlCollections} observed @param {CrawlCollections} originalRows
 * @param {CrawlCollections} current @param {CrawlCollections} updated
 * @returns {CrawlCollections | null} */
function rebaseCrawlMetadata(observed, originalRows, current, updated) {
  if (!sameKeys(observed, originalRows) || !sameKeys(observed, current) || !sameKeys(observed, updated)) return null;
  /** @type {Array<[string, CrawlPhoto[]]>} */
  const next = [];
  for (const [pool, base] of Object.entries(observed)) {
    const original = originalRows[pool], latest = current[pool], output = updated[pool];
    if (!Array.isArray(base) || !Array.isArray(original) || !Array.isArray(latest) || !Array.isArray(output)
      || base.length !== original.length || base.length !== latest.length || output.length < base.length) return null;
    const urls = new Set();
    const changed = new Set();
    for (let index = 0; index < base.length; index++) {
      const before = base[index], now = latest[index], result = output[index];
      if (!before || !now || !result || typeof before !== 'object' || typeof now !== 'object'
        || typeof result !== 'object' || Array.isArray(before) || Array.isArray(now) || Array.isArray(result)
        || typeof before.url !== 'string' || !before.url
        || urls.has(before.url) || before.url !== now.url || result !== original[index]) return null;
      const currentMatches = isDeepStrictEqual(before, now), resultMatches = isDeepStrictEqual(before, result);
      if ((!currentMatches && !isDeepStrictEqual(withoutMetadata(before), withoutMetadata(now)))
        || (!resultMatches && !isDeepStrictEqual(withoutMetadata(before), withoutMetadata(result)))) return null;
      if (!currentMatches || !resultMatches) changed.add(index);
      urls.add(before.url);
    }
    if (output.slice(base.length).some(photo => !photo || typeof photo !== 'object' || urls.has(photo.url))) return null;
    next.push([pool, output.map((photo, index) => {
      // ponytail: retain untouched rows instead of copying the entire library.
      if (index >= base.length || !changed.has(index)) return photo;
      const rebased = { ...photo };
      for (const field of metadataFields) {
        if (Object.prototype.hasOwnProperty.call(latest[index], field)) rebased[field] = latest[index][field];
        else delete rebased[field];
      }
      return rebased;
    })]);
  }
  return Object.fromEntries(next);
}

/** @param {CrawlCollections} observed @param {CrawlCollections} originalRows
 * @param {CrawlCollections} current @param {CrawlCollections} updated
 * @returns {CrawlCollections | null} */
const resolveCrawlResult = (observed, originalRows, current, updated) =>
  isDeepStrictEqual(observed, current) ? updated : rebaseCrawlMetadata(observed, originalRows, current, updated);

/** The preflight must see exactly the category-tagged rows the writer will publish.
 * @param {CrawlCollections} updated @returns {CrawlCollections} */
const tagCrawlCollections = updated => Object.fromEntries(Object.entries(updated)
  .map(([category, rows = []]) => [category, rows.map(row => ({...row, category}))]));

/** Refuse a crawl that drops, changes or ambiguously aliases a currently
 * referenced local occurrence. Only affected pools are compared; the reference
 * identity remains source-qualified and no row is reconstructed here.
 * @param {CrawlCollections} current @param {CrawlCollections} updated
 * @param {string[]} referenceIds @returns {boolean} */
const preservesReferencedCrawlRows = (current, updated, referenceIds) => {
  if (!current || !updated || !Array.isArray(referenceIds)
    || referenceIds.some(id => typeof id !== 'string' || !id || id.trim() !== id)) return false;
  const references = new Set(referenceIds), affected = new Map();
  for (const [pool, output] of Object.entries(updated)) {
    if (!Object.hasOwn(current, pool) || !Array.isArray(output) || !Array.isArray(current[pool])) return false;
    for (const row of current[pool]) {
      const id = row?.localReferenceId;
      if (typeof id !== 'string' || !references.has(id)) continue;
      if (affected.has(id)) return false;
      affected.set(id, {pool,row});
    }
  }
  const observed = new Set();
  for (const rows of Object.values(current)) {
    if (!Array.isArray(rows)) return false;
    for (const row of rows) {
      const id = row?.localReferenceId;
      if (!affected.has(id)) continue;
      if (observed.has(id)) return false;
      observed.add(id);
    }
  }
  const retained = new Map();
  for (const [pool, rows] of Object.entries(updated)) {
    for (const row of rows) {
      const id = row?.localReferenceId;
      if (!affected.has(id)) continue;
      if (retained.has(id)) return false;
      retained.set(id, {pool,row});
    }
  }
  return [...affected].every(([id, value]) => retained.has(id)
    && retained.get(id).pool === value.pool && isDeepStrictEqual(value.row, retained.get(id).row));
};

module.exports = { captureCrawlRows, rebaseCrawlMetadata, resolveCrawlResult, tagCrawlCollections, preservesReferencedCrawlRows };
