// @ts-check

import { normalizeSnapshot } from './frameSelectors.js';
import {
  getSelectedCategories,
  isCategorySelected,
  normalizeCategorySelection,
  serializeCategorySelection,
  toggleCategorySelection
} from './categorySelection.js';

/** @typedef {Record<string, Record<string, Record<string, unknown>|undefined>|undefined>} FeedConfigs */
/** @typedef {{selectedCategories?: string[], [key: string]: unknown}} PlaybackSlice */
/** @typedef {{categories?: string[], [key: string]: unknown}} FrameContext */
/** @typedef {{context?: FrameContext|null, [key: string]: unknown}} MutationFrame */
/** @typedef {{feedConfigs?: FeedConfigs|null, [key: string]: unknown}} SnapshotConfig */

/**
 * The mutation helpers accept the normalized browser snapshot plus the
 * legacy aliases that the server still returns. The shape is intentionally
 * client-owned so a later TypeScript migration does not import server types.
 *
 * @typedef {Record<string, unknown> & {
 *   currentCategory?: string,
 *   playback?: PlaybackSlice|null,
 *   currentFrame?: MutationFrame|null,
 *   feedConfigs?: FeedConfigs|null,
 *   config?: SnapshotConfig|null
 * }} ClientMutationSnapshot
 */

/** @param {unknown} value @returns {string} */
const trim = (value) => String(value ?? '').trim();
/** @template T @param {T} value @returns {T} */
const identity = (value) => value;

/**
 * Update one optional snapshot slice without mutating the source snapshot.
 *
 * @param {ClientMutationSnapshot|null|undefined} snapshot
 * @param {string} key
 * @param {(slice: Record<string, unknown>) => Record<string, unknown>} [updater]
 * @returns {unknown}
 */
const updateSnapshotSlice = (snapshot, key, updater = identity) => (
  snapshot?.[key]
    ? {
        ...snapshot[key],
        ...updater(/** @type {Record<string, unknown>} */ (snapshot[key]))
      }
    : snapshot?.[key]
);

/**
 * Project a category selection into the canonical snapshot aliases.
 *
 * @param {ClientMutationSnapshot|null|undefined} snapshot
 * @param {unknown} selection
 * @returns {ClientMutationSnapshot|null|undefined}
 */
export function applyCategorySelection(snapshot, selection) {
  if (!snapshot) {
    return snapshot;
  }

  const categories = normalizeCategorySelection(
    selection && typeof selection === 'object' && !Array.isArray(selection)
      ? getSelectedCategories(selection)
      : selection
  );
  const currentCategory = categories.join(',');

  return normalizeSnapshot({
    ...snapshot,
    currentCategory,
    playback: updateSnapshotSlice(snapshot, 'playback', () => ({
      selectedCategories: categories
    })),
    currentFrame: snapshot.currentFrame
      ? {
          ...snapshot.currentFrame,
          context: {
            ...snapshot.currentFrame.context,
            categories
          }
        }
      : snapshot.currentFrame
  });
}

export {
  getSelectedCategories,
  isCategorySelected,
  normalizeCategorySelection,
  serializeCategorySelection,
  toggleCategorySelection
};

/**
 * Merge one source patch into a category's feed configuration.
 *
 * @param {FeedConfigs|null|undefined} feedConfigs
 * @param {string} source
 * @param {Record<string, unknown>|null|undefined} configPatch
 * @param {boolean} [replace]
 * @returns {FeedConfigs}
 */
const mergeFeedSourceConfig = (feedConfigs, source, configPatch, replace = false) => ({
  ...(feedConfigs || {}),
  [source]: {
    ...(replace ? {} : ((feedConfigs || {})[source] || {})),
    ...(configPatch || {})
  }
});

/**
 * Project a feed-source edit into both canonical and legacy snapshot paths.
 * Invalid boundary inputs are identity-preserving no-ops.
 *
 * @param {ClientMutationSnapshot|null|undefined} snapshot
 * @param {unknown} category
 * @param {unknown} source
 * @param {unknown} configPatch
 * @param {{replace?: boolean}} [options]
 * @returns {ClientMutationSnapshot|null|undefined}
 */
export function applyFeedSourceConfigPatch(snapshot, category, source, configPatch, { replace = false } = {}) {
  if (!snapshot || !trim(category) || !trim(source) || !configPatch || typeof configPatch !== 'object') {
    return snapshot;
  }

  const nextCategory = trim(category);
  const nextSource = trim(source);
  const nextFeedConfigs = {
    ...(snapshot.feedConfigs || {}),
    [nextCategory]: mergeFeedSourceConfig(snapshot.feedConfigs?.[nextCategory], nextSource, configPatch, replace)
  };

  return normalizeSnapshot({
    ...snapshot,
    feedConfigs: nextFeedConfigs,
    config: updateSnapshotSlice(snapshot, 'config', (config) => ({
      feedConfigs: {
        ...(config.feedConfigs || {}),
        [nextCategory]: mergeFeedSourceConfig(config.feedConfigs?.[nextCategory], nextSource, configPatch, replace)
      }
    }))
  });
}


/** @param {unknown} value @returns {value is Record<string, unknown>} */
const sourceRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** JSON observations only; changed key order conservatively requires another observation. @param {unknown} a @param {unknown} b */
export const sameFeedSourceConfig = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** @param {ClientMutationSnapshot|null|undefined} snapshot @param {string} category @param {string} source @returns {Record<string, unknown>|null} */
export const getFeedSourceConfig = (snapshot, category, source) => {
  const configs = snapshot?.config?.feedConfigs ?? snapshot?.feedConfigs;
  if (configs === undefined || configs === null) return {};
  if (!sourceRecord(configs)) return null;
  const pool = configs[category];
  if (pool !== undefined && !sourceRecord(pool)) return null;
  const value = sourceRecord(pool) ? pool[source] : undefined;
  return value === undefined ? {} : sourceRecord(value) ? value : null;
};

/** Consume only the existing narrow PATCH receipt, never its full-state envelope.
 * @param {unknown} value @param {string} category @param {string} source @param {Record<string, unknown>} patch
 * @returns {Record<string, unknown>}
 */
export const readFeedSourceReceipt = (value, category, source, patch) => {
  const pool = sourceRecord(value) && sourceRecord(value.pool) ? value.pool : null;
  const configs = pool && sourceRecord(pool.feedConfigs) ? pool.feedConfigs : null;
  const config = configs?.[source];
  if (!sourceRecord(value) || value.feedSource !== source || pool?.name !== category || !sourceRecord(config)
    || !Object.entries(patch).every(([key, entry]) => sameFeedSourceConfig(config[key], entry))) {
    throw new Error('Source update was not confirmed for the requested pool and source.');
  }
  return { ...config };
};

/** Existing read-only snapshot recovery; not disk verification or a write retry.
 * @param {unknown} value @param {string} category @param {string} source @returns {Record<string, unknown>}
 */
export const readFeedSourceSnapshot = (value, category, source) => {
  const root = sourceRecord(value) && sourceRecord(value.state) ? value.state : value;
  const config = sourceRecord(root) && sourceRecord(root.config) ? root.config : root;
  const keywords = sourceRecord(config) ? config.searchKeywords ?? (sourceRecord(root) ? root.searchKeywords : null) : null;
  if (!sourceRecord(root) || !sourceRecord(keywords) || !Object.hasOwn(keywords, category)) {
    throw new Error('Current pool settings are unavailable.');
  }
  const sourceConfig = getFeedSourceConfig(/** @type {ClientMutationSnapshot} */ (root), category, source);
  if (sourceConfig === null) throw new Error('Current source settings are invalid.');
  return { ...sourceConfig };
};

/** Admit one observation only if no newer different source is already visible.
 * This is a client observation guard, not server CAS or durable persistence.
 * @param {ClientMutationSnapshot|null|undefined} snapshot @param {string} category @param {string} source
 * @param {Record<string, unknown>} expected @param {Record<string, unknown>} observed
 * @returns {ClientMutationSnapshot|null|undefined}
 */
export const applyObservedFeedSource = (snapshot, category, source, expected, observed) => {
  const keywords = snapshot?.config?.searchKeywords ?? snapshot?.searchKeywords;
  const current = getFeedSourceConfig(snapshot, category, source);
  if (!sourceRecord(keywords) || !Object.hasOwn(keywords, category) || current === null
    || !sameFeedSourceConfig(current, expected)) return snapshot;
  return applyFeedSourceConfigPatch(snapshot, category, source, observed, { replace: true });
};

/** @typedef {{pool: string, source: string, valid: boolean, revision: number, clearInput: boolean}} SourceSetupRequest */
/** @typedef {{text: string, revision: number, request?: SourceSetupRequest, receipt?: Record<string, unknown>, observation?: Record<string, unknown>, reading?: boolean, outcome?: string, error?: string, notice?: string}} SourceSetupEntry */

/** Settle against the committed projection and latest session entry together, never the HTTP receipt alone.
 * @param {ClientMutationSnapshot|null|undefined} snapshot @param {string} category @param {string} source
 * @param {SourceSetupEntry} entry @returns {SourceSetupEntry}
 */
export const settleFeedSourceEntry = (snapshot, category, source, entry) => {
  const current = getFeedSourceConfig(snapshot, category, source);
  if (!entry.request) {
    return entry.observation && !sameFeedSourceConfig(current, entry.observation)
      ? { ...entry, observation: undefined, outcome: '' } : entry;
  }
  if (!entry.receipt) return entry;
  const keywords = snapshot?.config?.searchKeywords ?? snapshot?.searchKeywords;
  const admitted = entry.request.valid && entry.request.pool === category && entry.request.source === source
    && sourceRecord(keywords) && Object.hasOwn(keywords, category) && sameFeedSourceConfig(current, entry.receipt);
  const clear = admitted && entry.request.clearInput && entry.revision === entry.request.revision;
  return {
    ...entry, request: undefined, receipt: undefined,
    observation: admitted ? entry.receipt : undefined,
    outcome: admitted ? entry.reading ? 'observed' : 'accepted' : '', error: admitted ? '' : 'changed',
    ...(clear ? { text: '', revision: entry.revision + 1 } : {})
  };
};

/** @typedef {{name: string, keywords: string[], feedConfigs: Record<string, Record<string, unknown>>}} PoolObservation */

/** Read only the existing narrow pool projection, never its accompanying state.
 * @param {unknown} value @returns {PoolObservation}
 */
export function readPoolObservation(value) {
  if (!sourceRecord(value) || typeof value.name !== 'string' || !value.name
    || !Array.isArray(value.keywords) || !value.keywords.every(word => typeof word === 'string')
    || !sourceRecord(value.feedConfigs) || !Object.values(value.feedConfigs).every(sourceRecord)) {
    throw new Error('Pool observation unavailable.');
  }
  return { name: value.name, keywords: [...value.keywords], feedConfigs: /** @type {Record<string, Record<string, unknown>>} */ ({ ...value.feedConfigs }) };
}

/** Decode the whole existing catalogue before using a missing match as absence.
 * Unknown rows or duplicate identities make even an apparent match ambiguous.
 * @param {unknown} value @returns {PoolObservation[]}
 */
export function readPoolCatalogue(value) {
  if (!Array.isArray(value)) throw new Error('Pool catalogue unavailable.');
  const pools = Array.from(value, readPoolObservation);
  const names = pools.map(pool => pool.name);
  if (names.some(name => !name.trim()) || new Set(names).size !== names.length) {
    throw new Error('Pool catalogue identities unavailable.');
  }
  return pools;
}

/** Admit a missing pool only against the unchanged observed catalogue.
 * Newer canonical observations (including deletion) refuse an obsolete receipt.
 * This is a local observation guard, not server CAS or disk verification.
 * @param {ClientMutationSnapshot|null|undefined} snapshot
 * @param {ClientMutationSnapshot|null|undefined} expected
 * @param {PoolObservation} pool
 * @returns {ClientMutationSnapshot|null|undefined}
 */
export function applyPoolObservation(snapshot, expected, pool) {
  if (!snapshot || !expected || snapshot.searchKeywords !== expected.searchKeywords
    || snapshot.config?.searchKeywords !== expected.config?.searchKeywords) return snapshot;
  if (snapshot.config != null && !sourceRecord(snapshot.config)) return snapshot;
  const maps = [snapshot.searchKeywords, snapshot.config?.searchKeywords, snapshot.feedConfigs, snapshot.config?.feedConfigs];
  if (maps.some(value => value != null && !sourceRecord(value))) return snapshot;
  const keywords = snapshot.config?.searchKeywords ?? snapshot.searchKeywords;
  if (!sourceRecord(keywords) || Object.hasOwn(keywords, pool.name)
    || (sourceRecord(snapshot.searchKeywords) && Object.hasOwn(snapshot.searchKeywords, pool.name))
    || Object.hasOwn(snapshot.feedConfigs ?? {}, pool.name)
    || Object.hasOwn(snapshot.config?.feedConfigs ?? {}, pool.name)) return snapshot;
  return {
    ...snapshot,
    searchKeywords: { ...(sourceRecord(snapshot.searchKeywords) ? snapshot.searchKeywords : keywords), [pool.name]: [...pool.keywords] },
    feedConfigs: { ...(snapshot.feedConfigs ?? snapshot.config?.feedConfigs ?? {}), [pool.name]: pool.feedConfigs },
    config: snapshot.config ? {
      ...snapshot.config,
      searchKeywords: { ...(sourceRecord(snapshot.config.searchKeywords) ? snapshot.config.searchKeywords : keywords), [pool.name]: [...pool.keywords] },
      feedConfigs: { ...(snapshot.config.feedConfigs ?? snapshot.feedConfigs ?? {}), [pool.name]: pool.feedConfigs }
    } : snapshot.config
  };
}
