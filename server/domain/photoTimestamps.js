// @ts-check

/**
 * Persisted photo metadata remains open to source-specific fields, while the
 * timestamp boundary only owns the optional acquisition timestamp.
 *
 * @typedef {{[key: string]: unknown}} PhotoRecord
 */

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizePhotoAddedAt(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalize only an unambiguous, valid instant representable by a four-digit UTC year.
 * @param {unknown} value @returns {string | null} */
function normalizeReliablePhotoAddedAt(value) {
  if (typeof value === 'string') {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
    const local = dateOnly ? `${value}T00:00:00.000Z` : match && `${match[1]}.000Z`;
    if (!local || normalizePhotoAddedAt(local) !== local) return null;
  }
  const timestamp = normalizePhotoAddedAt(value);
  return timestamp && /^\d{4}-/.test(timestamp) ? timestamp : null;
}

/**
 * Stamp only photos that do not already carry a valid acquisition timestamp.
 * The returned list is immutable and legacy undated entries remain undated.
 *
 * @param {Date | string | number} addedAt
 * @returns {(photos?: PhotoRecord[]) => PhotoRecord[]}
 */
const stampNewPhotos = (addedAt) => {
  const normalizedAddedAt = normalizePhotoAddedAt(addedAt);

  return (photos = []) => photos.map((photo) => {
    if (
      !photo ||
      typeof photo !== 'object' ||
      normalizePhotoAddedAt(photo.addedAt) ||
      !normalizedAddedAt
    ) {
      return photo;
    }

    return {
      ...photo,
      addedAt: normalizedAddedAt
    };
  });
};

/**
 * Normalize persisted photo metadata without inventing dates for legacy rows.
 *
 * @param {PhotoRecord | null | undefined} photo
 * @returns {PhotoRecord | null | undefined}
 */
function normalizePhotoTimestamp(photo) {
  if (!photo || typeof photo !== 'object') {
    return photo;
  }

  const addedAt = normalizePhotoAddedAt(photo.addedAt);
  if (!addedAt) {
    const withoutTimestamp = { ...photo };
    delete withoutTimestamp.addedAt;
    return withoutTimestamp;
  }

  // Preserve parseable-but-ambiguous input; Gallery and public output classify it as unknown.
  return { ...photo, addedAt: normalizeReliablePhotoAddedAt(photo.addedAt) ?? photo.addedAt };
}

module.exports = {
  normalizePhotoAddedAt,
  normalizeReliablePhotoAddedAt,
  normalizePhotoTimestamp,
  stampNewPhotos
};
