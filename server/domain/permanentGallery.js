// @ts-check
const { photoCommentKey } = require('./photoComments.js');
const { hasGoogleSourceUndo } = require('./googleSourceReview.js');
const { matchesExcludedKeywords } = require('./selectors.js');
const { isDisallowedUnsplashPhoto } = require('../utils/photoPolicy.js');
const { normalizePhotoAddedAt, normalizeReliablePhotoAddedAt } = require('./photoTimestamps.js');

/** @param {unknown} value @param {number} fallback @returns {number|null} */
const pageInteger = (value, fallback) => value === undefined ? fallback
  : typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0
    ? Number(value) : null;
/** @param {string} value */
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
/** Search folds Latin diacritics only; preserve marks in other writing systems.
 * @param {string} value */
const searchKey = value => normalize(value).normalize('NFD')
  .replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC');

const sorts = ['stored', 'title', 'title-desc', 'author', 'author-desc', 'pool', 'pool-desc', 'score', 'score-desc', 'captured', 'captured-desc', 'added', 'added-desc', 'review'];

const { savedScore, scoreState, membershipState } = require('./photoCuration.js');
const exclusionLabels = { banned: 'Banned rating', broken: 'Marked broken', keyword: 'Excluded keyword',
  'unsplash-plus': 'Unsplash Plus restriction' };
const recordedSources = ['curated','google_photos','unsplash','wallhaven','reddit','picsum','bing','tumblr','tumblr_tagged','metmuseum','artic','nasa_apod','midjourney_useapi','lexica'];
const filterOptions = {
  score: ['any', 'scored', 'unrated', 'unknown', ...Array.from({ length: 10 }, (_, i) => String(i + 1))],
  scoreMin: ['any', ...Array.from({ length: 10 }, (_, i) => String(i + 1))],
  scoreMax: ['any', ...Array.from({ length: 10 }, (_, i) => String(i + 1))],
  membership: ['any', 'true', 'false', 'unknown'],
  orientation: ['any', 'portrait', 'landscape', 'unknown'],
  source: ['any', ...recordedSources, 'ai', 'other', 'unknown'],
  exclusion: ['all', 'any', 'none', ...Object.keys(exclusionLabels)],
  commentPresence: ['any', 'present', 'absent', 'unknown']
};
/** @param {Record<string, unknown>} query */
const decodeFilters = query => {
  const filters = Object.fromEntries(Object.entries(filterOptions).map(([key, values]) => [key, query[key] === undefined ? values[0] : query[key]]));
  return Object.entries(filters).every(([key, value]) => typeof value === 'string'
    && filterOptions[/** @type {keyof typeof filterOptions} */ (key)].includes(value)) ? filters : null;
};

/** Accept only a real ISO calendar day, not a normalized invalid date. @param {unknown} value */
const isUtcDay = value => {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value;
};

/** Validate bounded lexical queries, never regex or private fields. @param {Record<string, unknown>} query */
const galleryPageRequest = query => {
  const page = pageInteger(query.page, 1), pageSize = pageInteger(query.pageSize, 24);
  const { scope = 'permanent', q = '', sort = 'stored', creationYear = 'any', addedYear = 'any' } = query;
  const filters = decodeFilters(query);
  if (!filters || page === null || pageSize === null || pageSize > 60 || typeof scope !== 'string' || scope.length > 1024
    || typeof q !== 'string' || q.length > 200 || normalize(q).length > 200
    || normalize(q).split(' ').length > 12 || typeof sort !== 'string' || !sorts.includes(sort)
    || typeof creationYear !== 'string' || !/^(?:any|[0-9]{4})$/.test(creationYear)
    || (query.creationDay !== undefined && !isUtcDay(query.creationDay))
    || typeof addedYear !== 'string' || !/^(?:any|unknown|[0-9]{4})$/.test(addedYear)) return null;
  if (filters.scoreMin !== 'any' && filters.scoreMax !== 'any' && Number(filters.scoreMin) > Number(filters.scoreMax)) return null;
  if (query.localFile !== undefined && (query.localFile !== 'missing' || scope !== 'google-cache')) return null;
  if (query.inSlideshow !== undefined && (query.inSlideshow !== 'only' || scope !== 'google-cache' || query.localFile !== 'missing')) return null;
  return { page, pageSize, scope, q: normalize(q), sort, creationYear, addedYear, ...filters, ...(query.creationDay ? {creationDay: query.creationDay} : {}), ...(query.localFile === 'missing' ? {localFile: 'missing'} : {}), ...(query.inSlideshow === 'only' ? {inSlideshow:'only'} : {}) };
};

/** Explicit owner keys avoid collisions; zero Google rows do not prove an empty cache.
 * @param {Record<string, unknown>} collections @param {unknown[]} googlePhotos @param {{id:string,label:string,status:string}[]} [manualScopes] @param {unknown} [playbackPhotos] */
const galleryScopes = (collections, googlePhotos, manualScopes = [], playbackPhotos) => [
  { id: 'permanent', label: 'Permanent collection', status: 'available' },
  { id: 'all-saved', label: 'All saved sources · known rows', status: 'available' },
  ...(Array.isArray(playbackPhotos) ? [{ id: 'slideshow', label: 'Current slideshow · snapshot', status: 'available' }] : []),
  ...Object.entries(collections).map(([name, rows]) => ({
    id: 'local:' + name, label: name + ' · local pool', status: Array.isArray(rows) ? 'available' : 'unavailable'
  })),
  { id: 'google-cache', label: 'Google Photos · retained cache', status: googlePhotos.length ? 'available' : 'unknown' },
  ...manualScopes
];

/** @param {unknown} value @returns {string|null} */
const savedText = value => typeof value === 'string' && value.trim() ? value.trim() : null;
/** Classify only recorded values; never infer provider from a URL. @param {unknown} value */
const sourceClass = value => {
  const text=savedText(value);
  if (!text) return 'unknown';
  const key=normalize(text);
  return recordedSources.includes(key) ? key : 'other';
};
/** @param {string} a @param {string} b */
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** Resolve each Gallery scope to its existing source rows without changing them.
 * @param {{scope:string,status:string,collections:Record<string,unknown>,googlePhotos:unknown[],playbackPhotos?:unknown,manualGallery:{scopes:{id:string,label:string,status:string}[],photos:unknown[],pool?:string,entries?:{pool:string,photo:unknown,source?:'local'|'google'}[]}}} input */
const galleryOwners = ({ scope, status, collections, googlePhotos, playbackPhotos, manualGallery }) => {
  if (scope === 'permanent' || scope === 'all-saved') return [
    ...Object.entries(collections).map(([pool,photos]) => [pool,photos,'local:' + pool]),
    ['Google Photos',googlePhotos,'google-cache']
  ];
  if (scope === 'google-cache') return [['Google Photos', googlePhotos, 'google-cache']];
  if (scope === 'slideshow') return [['Slideshow snapshot', playbackPhotos]];
  if (scope.startsWith('manual:') && status === 'available') {
    return Array.isArray(manualGallery.entries) ? manualGallery.entries.map(({pool,photo,source}) =>
      [pool,[photo],source === 'google' ? 'google-cache' : source === 'local' ? 'local:' + pool : undefined])
      : [[manualGallery.pool || 'Google Photos', manualGallery.photos]];
  }
  if (scope.startsWith('local:') && Object.prototype.hasOwnProperty.call(collections, scope.slice(6))) {
    return [[scope.slice(6), collections[scope.slice(6)], scope]];
  }
  return [];
};

/**
 * Shared scope/query projection; never playback filtering or durable identities.
 * @param {{collections: Record<string, unknown>, googlePhotos?: unknown[], playbackPhotos?: unknown, manualGallery?: {scopes:{id:string,label:string,status:string}[],photos:unknown[],pool?:string,entries?:{pool:string,photo:unknown,source?:'local'|'google'}[],unavailable?:boolean}, excludedKeywords?: unknown, page: number, pageSize: number, scope?: string, q?: string, sort?: string, score?: string, scoreMin?: string, scoreMax?: string, membership?: string, orientation?: string, source?: string, exclusion?: string, commentPresence?: string, creationYear?: string, creationDay?: string, addedYear?: string, commentKeys?: Set<string>, privateCommentEntries?: Map<string,string>, privateCrawlSearch?: boolean, localFile?: string, inSlideshow?: string, localMediaStatuses?: Map<string,string>}} input
 */
const projectPermanentGallery = ({ collections, googlePhotos = [], playbackPhotos, manualGallery = { scopes: [], photos: [] }, excludedKeywords, page, pageSize,
  scope = 'permanent', q = '', sort = 'stored', score = 'any', scoreMin = 'any', scoreMax = 'any', membership = 'any', orientation = 'any', source:sourceFilter = 'any', exclusion = 'all', commentPresence = 'any', creationYear = 'any', creationDay, addedYear = 'any', commentKeys, privateCommentEntries, privateCrawlSearch = false, localFile, inSlideshow, localMediaStatuses }) => {
  if (commentPresence !== 'any' && !(commentKeys instanceof Set)) throw new Error('Comment presence unavailable.');
  if (inSlideshow === 'only' && !Array.isArray(playbackPhotos)) throw new Error('Slideshow snapshot unavailable.');
  // Exact URL is a scoped observation, not durable photo identity.
  const slideshowUrls = inSlideshow === 'only' ? new Set((Array.isArray(playbackPhotos) ? playbackPhotos : [])
    .flatMap(photo => typeof photo?.url === 'string' ? [photo.url] : [])) : null;
  const scopes = galleryScopes(collections, googlePhotos, manualGallery.scopes, playbackPhotos);
  const source = scopes.find(item => item.id === scope);
  const status = source?.status ?? 'unavailable';
  const owners = galleryOwners({ scope, status, collections, googlePhotos, playbackPhotos, manualGallery });
  // ponytail: reflect known exact-URL restrictions in sources and the slideshow snapshot.
  const restrictedUrls = new Set([...Object.values(collections), googlePhotos, playbackPhotos]
    .flatMap(rows => Array.isArray(rows) ? rows : [])
    .filter(isDisallowedUnsplashPhoto).map(photo => photo.url));
  const seen = new Set();
  const rows = owners.flatMap(([pool, photos, sourceScopeId]) => Array.isArray(photos) ? photos
    .filter(photo => photo && typeof photo.url === 'string' && photo.url.trim()
      && (scope !== 'permanent' || photo.loved === true))
    .filter(photo => seen.has(photo.url) ? false : (seen.add(photo.url), true))
    .map(photo => ({
      url: photo.url, title: savedText(photo.title) ?? 'Untitled image', pool: String(pool),
      ...((scope === 'all-saved' || scope === 'permanent') && sourceScopeId ? {sourceScopeId} : {}),
      author: savedText(photo.author), savedScore: savedScore(photo.rating), scoreState: scoreState(photo.rating), membership: membershipState(photo.loved), sortTitle: savedText(photo.title),
      searchSource: savedText(photo.source), searchCrawl: privateCrawlSearch ? savedText(photo.queryKeyword) : null, recordedAddedAt: normalizeReliablePhotoAddedAt(photo.addedAt), rawCaptureTime: photo.createTime,
      sourceClass: sourceClass(photo.source),
      ...(sourceScopeId === 'google-cache' && hasGoogleSourceUndo(photo) ? {sourceReviewPending:true} : {}),
      ...(photo.orientation === 'portrait' || photo.orientation === 'landscape' ? { orientation: photo.orientation } : {}),
      exclusions: [photo.rating === 1 && 'Banned rating', photo.isBroken && 'Marked broken',
        matchesExcludedKeywords(excludedKeywords, photo) && 'Excluded keyword',
        (isDisallowedUnsplashPhoto(photo) || restrictedUrls.has(photo.url)) && 'Unsplash Plus restriction'].filter(Boolean)
    })) : []);
  // Google Picker documents createTime as media creation, not Lumina acquisition.
  /** @param {{sourceClass:string,rawCaptureTime:unknown}} row @returns {string|null} */
  const captureValue = row => row.sourceClass === 'google_photos' && typeof row.rawCaptureTime === 'string' && row.rawCaptureTime.trim()
    ? row.rawCaptureTime : null;
  /** @param {{sourceClass:string,rawCaptureTime:unknown}} row @returns {string|null} */
  const captureTime = row => normalizePhotoAddedAt(captureValue(row));
  // ponytail: exact UTC days require an explicit source timezone.
  /** @param {{sourceClass:string,rawCaptureTime:unknown}} row @returns {string|null} */
  const utcCaptureTime = row => {
    const value = captureValue(row);
    return value && /(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value) ? normalizeReliablePhotoAddedAt(value) : null;
  };
  // ponytail: suggest known years from this scope, independent of current filters.
  /** @param {(string|null)[]} timestamps */
  const years = timestamps => [...new Set(timestamps.map(value => value?.slice(0, 4))
    .filter(year => typeof year === 'string' && /^[0-9]{4}$/.test(year)))].sort().reverse();
  const creationYears = years(rows.map(captureTime));
  const addedYears = years(rows.map(row => row.recordedAddedAt));
  const tokens = searchKey(q).split(' ').filter(Boolean);
  const filtered = rows.filter(row => {
    // ponytail: avoid Unicode folding for the common unfiltered gallery.
    const commentKey = commentPresence !== 'any' || privateCommentEntries ? photoCommentKey(row) : null;
    const text = !tokens.length ? '' : privateCommentEntries
      ? searchKey(commentKey === null ? '' : privateCommentEntries.get(commentKey) ?? '')
      : privateCrawlSearch ? searchKey(row.searchCrawl ?? '')
        : searchKey([row.sortTitle, row.author, row.pool, row.searchSource].filter(Boolean).join(' '));
    const presence = commentKey === null ? 'unknown' : commentKeys?.has(commentKey) ? 'present' : 'absent';
    const addedAt = row.recordedAddedAt;
    return (localFile !== 'missing' || localMediaStatuses?.get(row.url) === 'missing')
      && (!slideshowUrls || slideshowUrls.has(row.url))
      && (creationYear === 'any' || captureTime(row)?.slice(0, 4) === creationYear)
      && (!creationDay || utcCaptureTime(row)?.slice(0, 10) === creationDay)
      && (addedYear === 'any' || (addedYear === 'unknown' ? addedAt === null : addedAt?.slice(0, 4) === addedYear))
      && (commentPresence === 'any' || commentPresence === presence)
      && tokens.every(token => text.includes(token))
      && (score === 'any' || score === row.scoreState || score === String(row.savedScore))
      && (scoreMin === 'any' && scoreMax === 'any' || row.savedScore !== null
        && (scoreMin === 'any' || row.savedScore >= Number(scoreMin))
        && (scoreMax === 'any' || row.savedScore <= Number(scoreMax)))
      && (membership === 'any' || membership === row.membership)
      && (orientation === 'any' || orientation === (row.orientation ?? 'unknown'))
      && (sourceFilter === 'any' || (sourceFilter === 'ai' ? row.sourceClass === 'midjourney_useapi' || row.sourceClass === 'lexica' : sourceFilter === row.sourceClass))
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
    : field === 'added' ? acquisitionTime(row.recordedAddedAt)
      : field === 'captured' ? acquisitionTime(captureTime(row))
      : field === 'title' ? row.sortTitle : field === 'author' ? row.author : row.pool;
  // ponytail: normalize each sort key once, rather than on every comparison.
  // ponytail: the existing cache observation owns pending decisions; no extra index.
  const sorted = sort === 'review' && scope === 'google-cache'
    ? [...filtered.filter(row => row.sourceReviewPending), ...filtered.filter(row => !row.sourceReviewPending)]
    : sort === 'stored' || sort === 'review' ? filtered : filtered.map(row => {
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
    ...(manualGallery.unavailable === true ? { manualFeedInventoryUnavailable: true } : {}),
    ...(localFile === 'missing' ? {localFile: 'missing'} : {}),
    ...(inSlideshow === 'only' ? {inSlideshow: 'only'} : {}),
    ...(creationDay ? {creationDay} : {}),
    scope, status, scopes, q, sort, creationYear, creationYears, addedYear, addedYears, score, scoreMin, scoreMax, membership, orientation, source:sourceFilter, exclusion, commentPresence, page: currentPage, pageSize, total, matching, pages,
    photos: sorted.slice((currentPage - 1) * pageSize, currentPage * pageSize)
      .map(({ sortTitle: _sortTitle, searchSource: _searchSource, searchCrawl: _searchCrawl, sourceClass, recordedAddedAt: addedAt, rawCaptureTime, ...photo }) => {
        const capturedAt = captureTime({sourceClass, rawCaptureTime});
        return { ...photo, ...(addedAt ? {addedAt} : {}), ...(capturedAt ? {capturedAt} : {}) };
      })
  };
};

module.exports = { galleryPageRequest, galleryScopes, projectPermanentGallery };
