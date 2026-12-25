// @ts-check

/** @typedef {'contain'|'cover'} PhotoScaleMode */
/** @typedef {number} PhotoCropPercent */

export const DEFAULT_CONTAIN_CROP_PERCENT = 0;
export const DEFAULT_COVER_CROP_PERCENT = 100;
export const MAX_PHOTO_CROP_PERCENT = 200;

/**
 * Resolve the crop baseline for the selected display mode. Unknown or absent
 * mode values intentionally retain the historical cover fallback.
 *
 * @param {PhotoScaleMode|null|undefined} scaleMode
 * @returns {PhotoCropPercent}
 */
export function getDefaultPhotoCropPercent(scaleMode) {
  return scaleMode === 'contain'
    ? DEFAULT_CONTAIN_CROP_PERCENT
    : DEFAULT_COVER_CROP_PERCENT;
}

/**
 * Convert the UI crop percentage into the interpolation weight used by the
 * preview projections.
 *
 * @param {PhotoCropPercent|undefined} cropPercent
 * @returns {number}
 */
export function getPhotoCropBlend(cropPercent) {
  return cropPercent === undefined ? NaN : cropPercent / DEFAULT_COVER_CROP_PERCENT;
}

/**
 * Interpolate the displayed image dimensions from contain to cover and beyond.
 * Callers supply their own frame dimensions, aspect ratio and crop defaults.
 *
 * @param {{imageRatio:number, frameWidth:number, frameHeight:number, cropPercent:number|undefined}} input
 * @returns {{width:number, height:number}}
 */
export function getPhotoCropDimensions({imageRatio, frameWidth, frameHeight, cropPercent}) {
  const frameRatio = frameWidth / frameHeight;
  if (imageRatio < frameRatio) {
    const height = frameHeight + (frameWidth / imageRatio - frameHeight) * getPhotoCropBlend(cropPercent);
    return {width: height * imageRatio, height};
  }
  const width = frameWidth + (frameHeight * imageRatio - frameWidth) * getPhotoCropBlend(cropPercent);
  return {width, height: width / imageRatio};
}
