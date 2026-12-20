// @ts-check

import {
  getSelectedCategories,
  serializeCategorySelection
} from './categorySelection.js';
import { parseConsentRevision } from './consentRevision.js';

// A full state must be usable before it can replace the current view.
/** @param {any} value */
export const hasCompletePhotoSnapshot = value => Boolean(
  parseConsentRevision(value?.fallbackConsentRevision) && Array.isArray(value?.photosList)
  && typeof value.slideshowRevision === 'string' && value.slideshowRevision
  && ['activePhoto', 'activeSecondPhoto'].every(key => Object.hasOwn(value, key))
  && value.currentFrame && ['layout', 'primary', 'secondary', 'crop', 'context']
    .every(key => Object.hasOwn(value.currentFrame, key))
);
/** @param {any} value */
export const hasRequiredViewSnapshot = value => typeof value?.theme === 'string'
  && value.widgets && typeof value.widgets === 'object' && !Array.isArray(value.widgets);

/**
 * @typedef {object} ClientPhoto
 * @property {string} url
 * @property {string=} title
 * @property {string=} author
 * @property {string=} category
 * @property {number=} cropPercent
 * @property {number=} cropPositionY
 * @property {string=} orientation
 * @property {boolean=} loved
 * @property {boolean=} preventPairing
 * @property {(number | null)=} rating
 */

/**
 * @typedef {object} ClientFrame
 * @property {ClientPhoto|null} primary
 * @property {ClientPhoto|null} secondary
 * @property {'single'|'split'} layout
 * @property {{primaryPercent?: number|null, primaryPositionY?: number|null, secondaryPercent?: number|null, secondaryPositionY?: number|null}} crop
 * @property {{category?: string|null, categories: string[], photoCount?: number, orientation?: string, splitEligible?: boolean}} context
 */

/**
 * The client accepts the server snapshot plus a small set of legacy aliases
 * while the REST and Socket.IO envelopes converge on the same frame shape.
 *
 * @typedef {Record<string, unknown> & {
 *   activePhoto?: ClientPhoto|null,
 *   activeSecondPhoto?: ClientPhoto|null,
 *   currentCategory?: string,
 *   currentFrame?: ClientFrame|null,
 *   playback?: {selectedCategories?: string[]}|null,
 *   photosList?: ClientPhoto[]|null,
 *   splitCropPercent?: number
 * }} ClientSnapshot
 */

/** @typedef {'primary'|'secondary'} PhotoEventSide */

/** @param {ClientSnapshot} snapshot @returns {ClientFrame} */
function buildFallbackFrame(snapshot) {
  const categories = getSelectedCategories(snapshot);
  const primary = snapshot?.activePhoto || null;
  const secondary = snapshot?.activeSecondPhoto || null;
  const layout = secondary ? 'split' : 'single';

  return {
    primary,
    secondary,
    layout,
    crop: {
      primaryPercent: primary?.cropPercent ?? null,
      primaryPositionY: primary?.cropPositionY ?? null,
      secondaryPercent: secondary?.cropPercent ?? snapshot?.splitCropPercent ?? 50,
      secondaryPositionY: secondary?.cropPositionY ?? null
    },
    context: {
      category: primary?.category || null,
      categories,
      photoCount: Array.isArray(snapshot?.photosList) ? snapshot.photosList.length : 0,
      orientation: primary?.orientation || 'unknown',
      splitEligible: Boolean(secondary)
    }
  };
}

/**
 * Normalize a legacy or canonical client snapshot into the shared frame
 * vocabulary without mutating the input value.
 *
 * @param {ClientSnapshot|null|undefined} snapshot
 * @returns {ClientSnapshot|null|undefined}
 */
export function normalizeSnapshot(snapshot) {
  if (!snapshot) {
    return snapshot;
  }

  const selectedCategories = getSelectedCategories(snapshot);
  const currentCategory = serializeCategorySelection(selectedCategories);
  const currentFrame = snapshot.currentFrame
    ? {
        ...snapshot.currentFrame,
        context: {
          ...snapshot.currentFrame.context,
          categories: selectedCategories
        }
      }
    : buildFallbackFrame({
        ...snapshot,
        currentCategory,
        playback: snapshot.playback
          ? { ...snapshot.playback, selectedCategories }
          : snapshot.playback
      });

  return {
    ...snapshot,
    currentCategory,
    playback: snapshot.playback
      ? { ...snapshot.playback, selectedCategories }
      : snapshot.playback,
    currentFrame,
    activePhoto: currentFrame.primary || snapshot.activePhoto || null,
    activeSecondPhoto: currentFrame.secondary || snapshot.activeSecondPhoto || null
  };
}

/**
 * Decode the current required photo, view and consent fields from a direct
 * response or mutation envelope. Other fields and durability are not verified.
 *
 * @param {unknown} response
 * @returns {ClientSnapshot|null}
 */
export const readCompleteSnapshot = (response) => {
  // ponytail: validate once before normalizing a server snapshot.
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
  const root = /** @type {Record<string, unknown>} */ (response);
  const value = root.state || root;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const snapshot = /** @type {ClientSnapshot} */ (value);
  if (typeof snapshot.allowOpenAiFallback !== 'boolean'
    || !hasCompletePhotoSnapshot(snapshot) || !hasRequiredViewSnapshot(snapshot)) return null;
  return normalizeSnapshot(snapshot) ?? null;
};

// Reuse only the last authoritative list carrying this exact server revision.
export function decodeCompactSnapshot(cache, packet) {
  const refresh = { cache: null, snapshot: null, needsRefresh: true };
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)
    || typeof packet.photoListRevision !== 'string' || !packet.photoListRevision) return refresh;
  const hasList = Array.isArray(packet.photosList);
  const hasMarker = Object.hasOwn(packet, 'photoListUnchanged');
  const frame = packet.currentFrame;
  // An update must not silently remove fields from the last full observation.
  if (cache && (cache.keys.some(key => !Object.hasOwn(packet, key))
    || cache.frameKeys.some(key => !frame || typeof frame !== 'object' || !Object.hasOwn(frame, key)))) return refresh;
  if (packet.photoListUnchanged === true) {
    if (Object.hasOwn(packet, 'photosList') || !cache || packet.photoListRevision !== cache.revision) {
      return refresh;
    }
    const snapshot = { ...packet, photosList: cache.photosList };
    delete snapshot.photoListRevision;
    delete snapshot.photoListUnchanged;
    return { cache, snapshot, needsRefresh: false };
  }
  if (hasMarker || !hasList) return refresh;
  const nextCache = {
    revision: packet.photoListRevision, photosList: packet.photosList,
    keys: Object.keys(packet).filter(key => key !== 'photosList' && key !== 'photoListRevision'),
    frameKeys: packet.currentFrame && typeof packet.currentFrame === 'object' ? Object.keys(packet.currentFrame) : []
  };
  const snapshot = { ...packet };
  delete snapshot.photoListRevision;
  delete snapshot.photoListUnchanged;
  return { cache: nextCache, snapshot, needsRefresh: false };
}

/**
 * Apply the primary photo-update without mutating the received snapshot.
 * Secondary photos are updated by the canonical state-sync snapshot.
 *
 * @param {ClientSnapshot|null|undefined} snapshot
 * @param {ClientPhoto} photo
 * @returns {ClientSnapshot|null|undefined}
 */
export function applyPhotoUpdate(snapshot, photo) {
  if (!snapshot) return snapshot;
  return normalizeSnapshot({
    ...snapshot,
    activePhoto: photo,
    currentFrame: snapshot.currentFrame
      ? { ...snapshot.currentFrame, primary: photo }
      : snapshot.currentFrame
  });
}

/**
 * Apply a confirmed photo metadata patch across all client snapshot aliases.
 *
 * @param {ClientSnapshot|null|undefined} snapshot
 * @param {string} url
 * @param {Record<string, unknown>} patch
 * @returns {ClientSnapshot|null|undefined}
 */
export function patchPhotoInSnapshot(snapshot, url, patch) {
  if (!snapshot || !url || !patch || typeof patch !== 'object') {
    return snapshot;
  }

  const currentFrame = getCurrentFrame(snapshot);
  const nextPrimary = currentFrame.primary?.url === url
    ? { ...currentFrame.primary, ...patch }
    : currentFrame.primary;
  const nextSecondary = currentFrame.secondary?.url === url
    ? { ...currentFrame.secondary, ...patch }
    : currentFrame.secondary;

  const nextCrop = {
    ...currentFrame.crop,
    ...(currentFrame.primary?.url === url && patch.cropPercent !== undefined ? { primaryPercent: patch.cropPercent } : {}),
    ...(currentFrame.primary?.url === url && patch.cropPositionY !== undefined ? { primaryPositionY: patch.cropPositionY } : {}),
    ...(currentFrame.secondary?.url === url && patch.cropPercent !== undefined ? { secondaryPercent: patch.cropPercent } : {}),
    ...(currentFrame.secondary?.url === url && patch.cropPositionY !== undefined ? { secondaryPositionY: patch.cropPositionY } : {})
  };

  return normalizeSnapshot({
    ...snapshot,
    currentFrame: {
      ...currentFrame,
      primary: nextPrimary,
      secondary: nextSecondary,
      crop: nextCrop
    },
    activePhoto: snapshot.activePhoto?.url === url
      ? { ...snapshot.activePhoto, ...patch }
      : snapshot.activePhoto,
    activeSecondPhoto: snapshot.activeSecondPhoto?.url === url
      ? { ...snapshot.activeSecondPhoto, ...patch }
      : snapshot.activeSecondPhoto,
    photosList: Array.isArray(snapshot.photosList)
      ? snapshot.photosList.map((photo) => (photo?.url === url ? { ...photo, ...patch } : photo))
      : snapshot.photosList
  });
}

/**
 * Prefer the server's canonical photo identity and metadata after a mutation.
 * This matters for source-local photos such as Google Photos, whose durable
 * metadata is keyed by the proxy-backed photo returned by the server.
 *
 * @param {string} requestedUrl
 * @param {Record<string, unknown>} requestedPatch
 * @param {unknown} response
 * @returns {{url: string, patch: Record<string, unknown>}}
 */
export function getConfirmedPhotoPatch(requestedUrl, requestedPatch, response) {
  const confirmedPhoto = response?.photo;

  return {
    url: confirmedPhoto?.url || requestedUrl,
    patch: {
      ...requestedPatch,
      ...(confirmedPhoto?.loved !== undefined ? { loved: confirmedPhoto.loved } : {})
    }
  };
}

/**
 * Check every known alias before treating a newer snapshot as confirmation.
 * An absent photo or incomplete list is uncertain and needs a fresh read.
 * @param {ClientSnapshot|null|undefined} snapshot
 * @param {string} url
 * @param {Record<string, unknown>} patch
 * @returns {boolean}
 */
export function snapshotHasPhotoPatch(snapshot, url, patch) {
  if (!snapshot || !url || !patch || !Array.isArray(snapshot.photosList)) return false;
  const entries = Object.entries(patch);
  if (!entries.length) return false;
  const frame = getCurrentFrame(snapshot);
  /** @param {ClientPhoto|null|undefined} photo */
  const matches = photo => photo?.url !== url || entries.every(([key, value]) => Reflect.get(photo, key) === value);
  const aliases = [frame.primary, frame.secondary, snapshot.activePhoto, snapshot.activeSecondPhoto];
  const found = snapshot.photosList.some(photo => photo?.url === url);
  if (!found || !aliases.every(matches) || !snapshot.photosList.every(matches)) return false;
  const crop = frame.crop || {};
  /** @param {ClientPhoto|null|undefined} photo
   * @param {number|null|undefined} percent
   * @param {number|null|undefined} position */
  const cropMatches = (photo, percent, position) => photo?.url !== url
    || ((!Object.prototype.hasOwnProperty.call(patch, 'cropPercent') || percent === patch.cropPercent)
      && (!Object.prototype.hasOwnProperty.call(patch, 'cropPositionY') || position === patch.cropPositionY));
  return cropMatches(frame.primary, crop.primaryPercent, crop.primaryPositionY)
    && cropMatches(frame.secondary, crop.secondaryPercent, crop.secondaryPositionY);
}

/** @param {ClientSnapshot|null|undefined} state @returns {ClientFrame} */
export function getCurrentFrame(state) {
  return state?.currentFrame || buildFallbackFrame(state || /** @type {ClientSnapshot} */ ({}));
}

/**
 * @param {ClientSnapshot|null|undefined} state
 * @param {PhotoEventSide} [side='primary']
 * @returns {ClientPhoto|null}
 */
export function getFramePhoto(state, side = 'primary') {
  const frame = getCurrentFrame(state);
  return side === 'secondary' ? frame.secondary : frame.primary;
}

/** @param {ClientSnapshot|null|undefined} state @returns {boolean} */
export function isSplitFrameActive(state) {
  return getCurrentFrame(state).layout === 'split';
}

/** @param {ClientSnapshot|null|undefined} state @returns {string} */
export function getFrameOrientation(state) {
  return getCurrentFrame(state).context?.orientation || 'unknown';
}

/**
 * @param {ClientSnapshot|null|undefined} state
 * @param {string} url
 * @param {ClientPhoto|null} [fallback=null]
 * @returns {ClientPhoto|null}
 */
export function findPhotoByUrl(state, url, fallback = null) {
  if (!url) {
    return fallback;
  }

  const frame = getCurrentFrame(state);
  const matchesUrl = (photo) => photo?.url === url;
  // ponytail: check current aliases before copying the larger fallback list.
  return [
    frame.primary,
    frame.secondary,
    state?.activePhoto,
    state?.activeSecondPhoto
  ].find(matchesUrl) || [...(state?.photosList || [])].find(matchesUrl) || fallback;
}

/**
 * @param {ClientSnapshot|null|undefined} state
 * @param {string} url
 * @param {number} [fallbackPercent]
 * @param {number} [fallbackPositionY]
 * @returns {{cropPercent: number|undefined, cropPositionY: number|undefined}}
 */
export function getPhotoCropState(state, url, fallbackPercent = undefined, fallbackPositionY = undefined) {
  const frame = getCurrentFrame(state);

  if (frame.primary?.url === url) {
    return {
      cropPercent: frame.crop?.primaryPercent ?? frame.primary?.cropPercent ?? fallbackPercent,
      cropPositionY: frame.crop?.primaryPositionY ?? frame.primary?.cropPositionY ?? fallbackPositionY
    };
  }

  if (frame.secondary?.url === url) {
    return {
      cropPercent: frame.crop?.secondaryPercent ?? frame.secondary?.cropPercent ?? fallbackPercent,
      cropPositionY: frame.crop?.secondaryPositionY ?? frame.secondary?.cropPositionY ?? fallbackPositionY
    };
  }

  const photo = findPhotoByUrl(state, url);
  return {
    cropPercent: photo?.cropPercent ?? fallbackPercent,
    cropPositionY: photo?.cropPositionY ?? fallbackPositionY
  };
}


/**
 * One observed URL anchors the deck; removal keeps the nearest valid position.
 * Duplicates remain occurrences, not a new identity or deduplication scheme.
 * @param {ClientPhoto[]|null|undefined} photos
 * @param {{url:string|null,index:number}} cursor
 */
export const projectRatingDeck = (photos, cursor) => {
  const list = photos ?? [];
  const position = Math.min(Math.max(Number.isSafeInteger(cursor.index) ? cursor.index : 0, 0), Math.max(0, list.length - 1));
  const retained = list[position]?.url === cursor.url ? position : list.findIndex(photo => photo.url === cursor.url);
  const index = retained >= 0 ? retained : position;
  return { index, photo: list[index] ?? null };
};
