// @ts-check

const fs = require('fs');
const { normalizeCategorySelection } = require('../domain/selectors.js');
const { writeAtomicFile } = require('./atomicFile.js');

/**
 * Decode a persisted category choice against the collections available now.
 * Missing, stale, or malformed choices fall back to the configured default.
 *
 * @param {unknown} value
 * @param {string[]} availableCategories
 * @param {string} fallbackCategory
 * @param {(category: string) => boolean} [retainUnavailable]
 * @returns {string[]}
 */
const normalizeActiveCategories = (value, availableCategories, fallbackCategory, retainUnavailable) => {
  const categories = value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {{categories?: unknown}} */ (value).categories
    : value;
  const retained = typeof retainUnavailable === 'function'
    ? (Array.isArray(categories) ? categories : String(categories ?? '').split(','))
      .map(category => String(category ?? '').trim()).filter(retainUnavailable)
    : [];
  return normalizeCategorySelection(categories, [...availableCategories, ...retained], fallbackCategory);
};

/**
 * Read the saved selection, leaving file and warning effects at this boundary.
 *
 * @param {{path: string, availableCategories: string[], fallbackCategory: string, retainUnavailable?: (category:string) => boolean, fsImpl?: typeof fs, log?: Pick<Console, 'warn'>}} options
 * @returns {string[]}
 */
function loadActiveCategories({ path, availableCategories, fallbackCategory, retainUnavailable, fsImpl = fs, log = console }) {
  if (!fsImpl.existsSync(path)) {
    return [fallbackCategory];
  }

  try {
    return normalizeActiveCategories(
      JSON.parse(fsImpl.readFileSync(path, 'utf8')),
      availableCategories,
      fallbackCategory,
      retainUnavailable
    );
  } catch (error) {
    log.warn('[Active Categories] Could not restore saved selection:', error.message);
    return [fallbackCategory];
  }
}

/**
 * Persist a detached selection with an atomic same-directory rename.
 *
 * @param {{path: string, categories: string[], fsImpl?: typeof fs}} options
 * @returns {void}
 */
function saveActiveCategories({ path, categories, fsImpl = fs }) {
  // ponytail: one exclusive stage per write; the prior create mode honors umask.
  writeAtomicFile(path, `${JSON.stringify({ categories: [...categories] }, null, 2)}\n`, fsImpl, {mode:0o666});
}

/**
 * Persist completed explicit selections from their own dispatch snapshots.
 * Later-issued completed selections win even when acknowledgements arrive out
 * of order. Scheduler callers use the original dispatcher and never choose the
 * saved restart baseline. This orders one process only, not other writers.
 *
 * @param {{dispatchCommand: (command: any, env?: Record<string, unknown>) => Promise<unknown>, getCategories: () => string[], save: (categories: string[]) => void}} dependencies
 * @returns {(command: any, env?: Record<string, unknown>) => Promise<unknown>}
 */
const createActiveCategoryDispatcher = ({ dispatchCommand, getCategories, save }) => {
  let issued = 0n, latestCompleted = 0n;
  return async (command, env) => {
    const selection = command?.type === 'select-categories';
    const order = selection ? ++issued : 0n;
    const result = await dispatchCommand(command, env);
    if (selection && order > latestCompleted) {
      latestCompleted = order;
      const snapshot = /** @type {{snapshot?: {playback?: {selectedCategories?: unknown}}}|null} */ (result);
      const selected = snapshot?.snapshot?.playback?.selectedCategories;
      // ponytail: keep the legacy injected-dispatcher fallback, but real dispatch
      // persists its own snapshot, never a scheduler's intervening selection.
      save(Array.isArray(selected) && selected.every(value => typeof value === 'string')
        ? [...selected] : getCategories());
    }
    return result;
  };
};

module.exports = {
  createActiveCategoryDispatcher,
  loadActiveCategories,
  normalizeActiveCategories,
  saveActiveCategories
};
