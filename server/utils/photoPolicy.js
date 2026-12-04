// @ts-check

/**
 * Identify Unsplash premium/plus preview rows using both API metadata and the
 * durable CDN marker that survives persistence.
 * @param {Record<string, any> | null | undefined} photo
 */
function isDisallowedUnsplashPhoto(photo) {
  if (!photo || photo.source !== 'unsplash') return false;
  return Boolean(
    photo.premium || photo.plus || photo.isPremium || photo.isPlus ||
    photo.is_premium || photo.is_plus ||
    String(photo.url || '').includes('plus.unsplash.com')
  );
}

/** Reject a URL if any known alias or the supplied preview is premium. */
function isDisallowedPhotoSelection(url, photo, rows) {
  return isDisallowedUnsplashPhoto(photo) || rows.some(row => row?.url === url && isDisallowedUnsplashPhoto(row));
}

/** @param {unknown} value @returns {value is number} */
const isUnratedPlaybackWeight = value => typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= 10;
/** Compatibility default; never a stored photo score. @param {unknown} value @returns {number} */
const normalizeUnratedPlaybackWeight = value => isUnratedPlaybackWeight(value) ? value : 10;

module.exports = { isDisallowedPhotoSelection, isDisallowedUnsplashPhoto, isUnratedPlaybackWeight, normalizeUnratedPlaybackWeight };
