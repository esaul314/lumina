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

/** Group only observed references; unrelated rows do not become identity claims.
 * @param {Array<[string, CrawlPhoto[]]>} pools @param {Set<string>} ids */
const groupCrawlReferences = (pools, ids) => Map.groupBy(
  pools.flatMap(([pool, rows]) => rows.flatMap(row => {
    const id = row?.localReferenceId;
    return typeof id === 'string' && ids.has(id) ? [{id,pool,row}] : [];
  })),
  observation => observation.id
);

/** Refuse a crawl that drops, changes or ambiguously aliases a currently
 * referenced local occurrence. References introduced by an affected pool must
 * already occur in an affected input; no identity or row is reconstructed here.
 * @param {CrawlCollections} current @param {CrawlCollections} updated
 * @param {string[]} referenceIds @returns {boolean} */
const preservesReferencedCrawlRows = (current, updated, referenceIds) => {
  if (!current || !updated || !Array.isArray(referenceIds)
    || referenceIds.some(id => typeof id !== 'string' || !id || id.trim() !== id)) return false;
  const changes = Object.entries(updated);
  if (!Object.values(current).every(Array.isArray)
    || !changes.every(([pool, rows]) => Object.hasOwn(current, pool) && Array.isArray(rows))) return false;
  const references = new Set(referenceIds);
  const affected = groupCrawlReferences(changes.map(([pool]) => [pool, current[pool]]), references);
  const retained = groupCrawlReferences(changes, references);
  // ponytail: a crawl cannot adopt or alias a reference from an unaffected pool.
  if ([...retained.keys()].some(id => !affected.has(id))) return false;
  const present = groupCrawlReferences(Object.entries(current), new Set(affected.keys()));
  return [...affected].every(([id, rows]) => {
    const next = retained.get(id);
    return rows.length === 1 && present.get(id)?.length === 1 && next?.length === 1
      && next[0].pool === rows[0].pool && isDeepStrictEqual(next[0].row, rows[0].row);
  });
};

module.exports = { captureCrawlRows, rebaseCrawlMetadata, resolveCrawlResult, tagCrawlCollections, preservesReferencedCrawlRows };
