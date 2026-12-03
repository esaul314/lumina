// @ts-check
const { matchesExcludedKeywords } = require('./selectors.js');
const { normalizePhotoAddedAt } = require('./photoTimestamps.js');

/** @param {unknown} value @param {number} fallback @returns {number|null} */
const pageInteger = (value, fallback) => value === undefined ? fallback
  : typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0
    ? Number(value) : null;
/** @param {string} value */
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const sorts = ['stored', 'title', 'title-desc', 'author', 'author-desc', 'pool', 'pool-desc', 'score', 'score-desc', 'added', 'added-desc'];

const { savedScore, scoreState, membershipState } = require('./photoCuration.js');
const exclusionLabels = { banned: 'Banned rating', broken: 'Marked broken', keyword: 'Excluded keyword' };
const filterOptions = {
  score: ['any', 'scored', 'unrated', 'unknown', ...Array.from({ length: 10 }, (_, i) => String(i + 1))],
  membership: ['any', 'true', 'false', 'unknown'],
  orientation: ['any', 'portrait', 'landscape', 'unknown'],
  exclusion: ['all', 'any', 'none', ...Object.keys(exclusionLabels)]
};
/** @param {Record<string, unknown>} query */
const decodeFilters = query => {
  const filters = Object.fromEntries(Object.entries(filterOptions).map(([key, values]) => [key, query[key] === undefined ? values[0] : query[key]]));
  return Object.entries(filters).every(([key, value]) => typeof value === 'string'
    && filterOptions[/** @type {keyof typeof filterOptions} */ (key)].includes(value)) ? filters : null;
};

/** Validate bounded lexical queries, never regex or private fields. @param {Record<string, unknown>} query */
const galleryPageRequest = query => {
  const page = pageInteger(query.page, 1), pageSize = pageInteger(query.pageSize, 24);
  const { scope = 'permanent', q = '', sort = 'stored' } = query;
  const filters = decodeFilters(query);
  if (!filters || page === null || pageSize === null || pageSize > 60 || typeof scope !== 'string' || scope.length > 1024
    || typeof q !== 'string' || q.length > 200 || normalize(q).length > 200
    || normalize(q).split(' ').length > 12 || typeof sort !== 'string' || !sorts.includes(sort)) return null;
  return { page, pageSize, scope, q: normalize(q), sort, ...filters };
};

/** Explicit owner keys avoid collisions; zero Google rows do not prove an empty cache.
 * @param {Record<string, unknown>} collections @param {unknown[]} googlePhotos */
const galleryScopes = (collections, googlePhotos) => [
  { id: 'permanent', label: 'Permanent collection', status: 'available' },
  ...Object.entries(collections).map(([name, rows]) => ({
    id: 'local:' + name, label: name + ' · local pool', status: Array.isArray(rows) ? 'available' : 'unavailable'
  })),
  { id: 'google-cache', label: 'Google Photos · retained cache', status: googlePhotos.length ? 'available' : 'unknown' }
];

/** @param {unknown} value @returns {string|null} */
const savedText = value => typeof value === 'string' && value.trim() ? value.trim() : null;
/** @param {string} a @param {string} b */
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Shared scope/query projection; never playback filtering or durable identities.
 * @param {{collections: Record<string, unknown>, googlePhotos?: unknown[], excludedKeywords?: unknown, page: number, pageSize: number, scope?: string, q?: string, sort?: string, score?: string, membership?: string, orientation?: string, exclusion?: string}} input
 */
const projectPermanentGallery = ({ collections, googlePhotos = [], excludedKeywords, page, pageSize,
  scope = 'permanent', q = '', sort = 'stored', score = 'any', membership = 'any', orientation = 'any', exclusion = 'all' }) => {
  const scopes = galleryScopes(collections, googlePhotos);
  const source = scopes.find(item => item.id === scope);
  const status = source?.status ?? 'unavailable';
  const owners = scope === 'permanent' ? Object.entries(collections).concat([['Google Photos', googlePhotos]])
    : scope === 'google-cache' ? [['Google Photos', googlePhotos]]
      : scope.startsWith('local:') && Object.prototype.hasOwnProperty.call(collections, scope.slice(6)) ? [[scope.slice(6), collections[scope.slice(6)]]] : [];
  const seen = new Set();
  const rows = owners.flatMap(([pool, photos]) => Array.isArray(photos) ? photos
    .filter(photo => photo && typeof photo.url === 'string' && photo.url.trim()
      && (scope !== 'permanent' || photo.loved === true))
    .filter(photo => seen.has(photo.url) ? false : (seen.add(photo.url), true))
    .map(photo => ({
      url: photo.url, title: savedText(photo.title) ?? 'Untitled image', pool: String(pool),
      author: savedText(photo.author), savedScore: savedScore(photo.rating), scoreState: scoreState(photo.rating), membership: membershipState(photo.loved), sortTitle: savedText(photo.title),
      searchSource: savedText(photo.source), rawAddedAt: photo.addedAt,
      ...(photo.orientation === 'portrait' || photo.orientation === 'landscape' ? { orientation: photo.orientation } : {}),
      exclusions: [photo.rating === 1 && 'Banned rating', photo.isBroken && 'Marked broken',
        matchesExcludedKeywords(excludedKeywords, photo) && 'Excluded keyword'].filter(Boolean)
    })) : []);
  const tokens = normalize(q).split(' ').filter(Boolean);
  const filtered = rows.filter(row => {
    const text = normalize([row.sortTitle, row.author, row.pool, row.searchSource].filter(Boolean).join(' '));
    return tokens.every(token => text.includes(token))
      && (score === 'any' || score === row.scoreState || score === String(row.savedScore))
      && (membership === 'any' || membership === row.membership)
      && (orientation === 'any' || orientation === (row.orientation ?? 'unknown'))
      && (exclusion === 'all' || (exclusion === 'any' ? row.exclusions.length > 0
        : exclusion === 'none' ? row.exclusions.length === 0
          : row.exclusions.includes(exclusionLabels[/** @type {keyof typeof exclusionLabels} */ (exclusion)])));
  });
  const field = sort.split('-')[0], direction = sort.endsWith('-desc') ? -1 : 1;
  /** @param {unknown} value */
  const acquisitionTime = value => {
    const addedAt = normalizePhotoAddedAt(value);
    return addedAt === null ? null : Date.parse(addedAt);
  };
  /** @param {typeof rows[number]} row */
  const sortValue = row => field === 'score' ? row.savedScore
    : field === 'added' ? acquisitionTime(row.rawAddedAt)
      : field === 'title' ? row.sortTitle : field === 'author' ? row.author : row.pool;
  // ponytail: normalize each sort key once, rather than on every comparison.
  const sorted = sort === 'stored' ? filtered : filtered.map(row => {
    const value = sortValue(row);
    return { row, key: value === null || typeof value === 'number' ? value : normalize(String(value)) };
  }).sort((a, b) => {
    const left = a.key, right = b.key;
    return left === null && right !== null ? 1 : right === null && left !== null ? -1
      : direction * (typeof left === 'number' && typeof right === 'number' ? left - right
        : lexical(String(left ?? ''), String(right ?? ''))) || lexical(a.row.url, b.row.url);
  }).map(({ row }) => row);
  const total = rows.length, matching = sorted.length, pages = Math.max(1, Math.ceil(matching / pageSize));
  const currentPage = Math.min(page, pages);
  return {
    scope, status, scopes, q, sort, score, membership, orientation, exclusion, page: currentPage, pageSize, total, matching, pages,
    photos: sorted.slice((currentPage - 1) * pageSize, currentPage * pageSize)
      .map(({ sortTitle: _sortTitle, searchSource: _searchSource, rawAddedAt, ...photo }) => {
        const addedAt = normalizePhotoAddedAt(rawAddedAt);
        return addedAt ? { ...photo, addedAt } : photo;
      })
  };
};

module.exports = { galleryPageRequest, galleryScopes, projectPermanentGallery };
