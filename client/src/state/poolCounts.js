// @ts-check

/** @typedef {{name?: unknown, usablePhotosCount?: unknown, photosCount?: unknown}|null|undefined} PoolResponse */

/** Project valid counts from the existing pool response.
 * @param {unknown} response
 * @param {'usablePhotosCount'|'photosCount'} field
 * @returns {Record<string, number>}
 */
const buildPhotoCounts = (response, field) => {
  if (!Array.isArray(response)) return {};
  return Object.fromEntries(response.flatMap((/** @type {PoolResponse} */ pool) => {
    const count = pool?.[field];
    return pool && typeof pool.name === 'string' && typeof count === 'number'
      && Number.isInteger(count) && count >= 0 ? [[pool.name, count]] : [];
  }));
};

/** @param {unknown} response */
export const buildUsablePhotoCounts = (response) => buildPhotoCounts(response, 'usablePhotosCount');
/** @param {unknown} response */
export const buildStoredPhotoCounts = (response) => buildPhotoCounts(response, 'photosCount');

/** The target is the latest server observation, not an unsaved editor draft.
 * @param {unknown} count
 * @param {unknown} target
 * @returns {boolean}
 */
export const isPoolAtTarget = (count, target) => (
  typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
  && typeof target === 'number' && Number.isSafeInteger(target) && target >= 12 && target <= 10000
  && count >= target
);

/**
 * @param {unknown} count
 * @returns {string|null}
 */
export const formatUsableImageCount = (count) => (
  typeof count === 'number' && Number.isInteger(count) && count >= 0
    ? `${count} image${count === 1 ? '' : 's'}`
    : null
);

/**
 * @param {unknown} count
 * @returns {string|null}
 */
export const formatAccessibleUsableImageCount = (count) => (
  typeof count === 'number' && Number.isInteger(count) && count >= 0
    ? `${count} usable image${count === 1 ? '' : 's'}`
    : null
);
