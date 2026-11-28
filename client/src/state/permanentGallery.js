// @ts-check
// Pure read plan and response boundary; no slideshow command/fallback transport.
/** @param {number} page @param {{scope?: string, q?: string, sort?: string, score?: string, membership?: string, exclusion?: string}} context */
export const permanentGalleryRequest = (page, context = {}) => ({
  path: `/api/admin/permanent-gallery?page=${page}&pageSize=24${Object.entries(context).map(([key, value]) => `&${key}=${encodeURIComponent(value)}`).join('')}`,
  options: { method: 'GET', cache: 'no-store' }
});

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @returns {value is number} */
const positive = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
/** @typedef {{url: string, title: string, pool: string, author?: string|null, savedScore?: number|null, scoreState?: string, membership?: string, exclusions: string[]}} GalleryPhoto */
/** @typedef {GalleryPhoto & {observedScope: string}} GalleryObservation */
/** @typedef {{items: ReadonlyArray<GalleryObservation>, notice: string}} GallerySelection */
/** @param {unknown} photo @returns {photo is GalleryPhoto} */
const isGalleryPhoto = photo => isRecord(photo) && typeof photo.url === 'string' && Boolean(photo.url.trim())
  && typeof photo.title === 'string' && typeof photo.pool === 'string'
  && (photo.author === undefined || photo.author === null || typeof photo.author === 'string')
  && (photo.savedScore === undefined || photo.savedScore === null || (typeof photo.savedScore === 'number'
    && Number.isInteger(photo.savedScore) && photo.savedScore >= 1 && photo.savedScore <= 10))
  && (photo.scoreState === undefined || typeof photo.scoreState === 'string' && ['scored', 'unrated', 'unknown'].includes(photo.scoreState))
  && (photo.membership === undefined || typeof photo.membership === 'string' && ['true', 'false', 'unknown'].includes(photo.membership))
  && Array.isArray(photo.exclusions) && photo.exclusions.every(label => typeof label === 'string');

/** @param {unknown} data */
export const readPermanentGallery = data => {
  const count = isRecord(data) ? data.matching ?? data.total : null;
  if (!isRecord(data) || !positive(data.page) || data.pageSize !== 24 || !positive(data.pages)
    || typeof data.total !== 'number' || !Number.isSafeInteger(data.total) || data.total < 0 || data.page > data.pages
    || data.pages !== Math.max(1, Math.ceil(Number(count) / data.pageSize))
    || !Array.isArray(data.photos) || data.photos.length > data.pageSize
    || data.photos.length !== Math.min(24, Math.max(0, Number(count) - (data.page - 1) * 24))
    || (data.matching !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > data.total))
    || (data.scopes !== undefined && (!Array.isArray(data.scopes) || !data.scopes.every(item => isRecord(item)
      && typeof item.id === 'string' && typeof item.label === 'string' && ['available', 'unavailable', 'unknown'].includes(String(item.status)))))
    || (data.status !== undefined && !['available', 'unavailable', 'unknown'].includes(String(data.status)))
    || new Set(data.photos.map(photo => photo?.url)).size !== data.photos.length
    || !data.photos.every(isGalleryPhoto)) {
    throw new Error('Invalid permanent collection response.');
  }
  return data;
};


// Pure bounded observation transitions; never a durable media identity or writer.
export const GALLERY_SELECTION_LIMIT = 200;
/** @returns {GallerySelection} */
export const emptyGallerySelection = () => ({ items: [], notice: '' });
/**
 * @param {GallerySelection} selection
 * @param {{type:'add', photos:ReadonlyArray<unknown>, scope:string}|{type:'remove', url:string}|{type:'clear'}} action
 * @returns {GallerySelection}
 */
export const updateGallerySelection = (selection, action) => {
  if (action.type === 'clear') return { items: [], notice: 'Temporary selection cleared.' };
  if (action.type === 'remove') return {
    items: selection.items.filter(photo => photo.url !== action.url), notice: 'Observation removed from temporary selection.'
  };
  if (!action.photos.every(isGalleryPhoto)) return { ...selection, notice: 'Cannot select an invalid observed page. Selection unchanged.' };
  const seen = new Set(selection.items.map(photo => photo.url));
  const additions = action.photos.filter(photo => seen.has(photo.url) ? false : (seen.add(photo.url), true))
    .map(({ url, title, pool, author, savedScore, scoreState, membership, exclusions }) => ({
      url, title, pool, author, savedScore, scoreState, membership, exclusions: [...exclusions], observedScope: action.scope
    }));
  if (selection.items.length + additions.length > GALLERY_SELECTION_LIMIT) return {
    ...selection, notice: `Cannot add ${additions.length} images: limit ${GALLERY_SELECTION_LIMIT}. Selection unchanged.`
  };
  return {
    items: additions.length ? [...selection.items, ...additions] : selection.items,
    notice: additions.length ? `Added ${additions.length} observed images to temporary selection.` : 'No new observations added.'
  };
};
