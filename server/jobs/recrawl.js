// @ts-check

const { curry } = require('../utils/fn.js');
const { captureCrawlRows, resolveCrawlResult } = require('../domain/crawlRebase.js');
const {
  JOB_STATUS_EVENT,
  createAsyncJobService,
  createJobFailure,
  normalizeScopeCategories
} = require('./jobService.js');

const LEGACY_RECRAWL_COMPLETE_EVENT = 'recrawl-complete';
const mapCategoryPhoto = curry((category, photo) => ({ ...photo, category }));
const tagCategoryPhotos = curry((category, photos = []) => photos.map(mapCategoryPhoto(category)));
const pickRecord = curry((keys, record = {}) => keys.reduce((picked, key) => {
  if (record[key] !== undefined) {
    picked[key] = record[key];
  }
  return picked;
}, {}));

function mergeUpdatedCollections(collections, updatedCollections) {
  Object.entries(updatedCollections).forEach(([category, photos]) => {
    collections[category] = tagCategoryPhotos(category, photos);
  });
}

function buildCategoryCounts(categories, collections) {
  return categories.map((category) => ({
    name: category,
    photoCount: Array.isArray(collections[category]) ? collections[category].length : 0
  }));
}


// A completed pass can be degraded without inventing another lifecycle state.
const buildRecrawlCompleteMessage = ({ providerFailures = [], updatedAny } = {}) => {
  const summary = providerFailures.length
    ? 'Feed recrawl completed with warnings: ' + providerFailures
        .map(({ provider, kind, status }) => `${provider} (${kind}${status ? `, HTTP ${status}` : ''})`)
        .join('; ') + '. Cached photos remain available.'
    : 'Feed recrawl completed successfully.';
  // ponytail: a no-update pass does not rewrite the snapshot or confirm earlier saves.
  return updatedAny === false ? summary + ' No new photos; the in-memory feed was not saved by this pass.' : summary;
};

async function executeRecrawlPass({
  state,
  collections,
  crawlCollections,
  persistCollections,
  buildActiveFeed,
  getActiveCategories,
  broadcastStateSync,
  triggerImageAnalysisBackground,
  categories,
  emitProgress = () => {},
  broadcast = true,
  isActive = () => true
}) {
  if (!isActive()) throw new Error('Recrawl stopped before completion.');
  const activeCategories = getActiveCategories();
  const scopedCategories = normalizeScopeCategories(categories, collections, activeCategories);
  const scopedCollections = pickRecord(scopedCategories, collections);
  const observedCollections = structuredClone(scopedCollections);
  const originalRows = captureCrawlRows(scopedCollections);
  const scopedFeedConfigs = pickRecord(scopedCategories, state.feedConfigs || {});
  const scopedKeywords = pickRecord(scopedCategories, state.searchKeywords || {});

  emitProgress({
    phase: 'crawling',
    message: `Recrawling ${scopedCategories.length} feed pool${scopedCategories.length === 1 ? '' : 's'}...`
  });

  const { updatedCollections: crawledCollections, updatedAny, providerFailures = [] } = await crawlCollections(
    scopedCollections,
    scopedFeedConfigs,
    scopedKeywords,
    state.excludedKeywords,
    state.poolPolicies
  );

  // ponytail: a disposed owner must not publish an asynchronous result.
  if (!isActive()) throw new Error('Recrawl stopped before completion.');
  // ponytail: only rebase proven playback metadata; otherwise reject stale results.
  const current = pickRecord(scopedCategories, collections);
  const updatedCollections = resolveCrawlResult(observedCollections, originalRows, current, crawledCollections);
  if (!updatedCollections) throw createJobFailure('recrawlConflict');

  emitProgress({
    phase: 'persisting',
    message: updatedAny
      ? 'Persisting refreshed collection data...'
      : 'No new photos found. Refreshing the live snapshot...'
  });

  if (updatedAny) {
    mergeUpdatedCollections(collections, updatedCollections);
    persistCollections(collections, state);
  }

  // ponytail: scope is fixed at start; playback follows the current selection.
  const currentCategories = getActiveCategories();
  const affectsActiveFeed = currentCategories.some((category) => scopedCategories.includes(category));
  if (affectsActiveFeed) {
    emitProgress({
      phase: 'syncing',
      message: 'Refreshing the active balanced feed...'
    });
    state.photosList = buildActiveFeed(currentCategories, collections);
  }

  if (broadcast) {
    emitProgress({
      phase: 'broadcasting',
      message: 'Broadcasting refreshed state to connected displays...'
    });
    broadcastStateSync();
  }

  emitProgress({
    phase: 'analyzing',
    message: 'Scheduling background image analysis for new photos...'
  });
  triggerImageAnalysisBackground({ categories: scopedCategories }).catch(() => {
    console.error('Error in background image analysis.');
  });

  return {
    categories: scopedCategories,
    ...(providerFailures.length ? { providerFailures } : {}),
    updatedAny,
    visibleCount: Array.isArray(state.photosList) ? state.photosList.length : 0,
    categoryCounts: buildCategoryCounts(scopedCategories, collections)
  };
}

function createRecrawlJobService({
  state,
  collections,
  io,
  crawlCollections,
  persistCollections,
  buildActiveFeed,
  getActiveCategories,
  broadcastStateSync,
  triggerImageAnalysisBackground,
  isActive = () => true,
  now,
  createJobId
}) {
  return createAsyncJobService({
    type: 'recrawl',
    collections,
    io,
    getActiveCategories,
    now,
    createJobId,
    queuedMessage: 'Feed recrawl queued.',
    startingMessage: 'Starting feed recrawl job...',
    completeMessage: buildRecrawlCompleteMessage,
    failureMessage: 'Feed recrawl failed.',
    emitTerminal: (job) => {
      if (job.status === 'succeeded') {
        io.emit(LEGACY_RECRAWL_COMPLETE_EVENT, {
          success: true,
          count: job.result?.visibleCount || 0,
          ...(job.result?.providerFailures?.length || job.result?.updatedAny === false ? { message: job.progress.message } : {})
        });
      }

      if (job.status === 'failed') {
        io.emit(LEGACY_RECRAWL_COMPLETE_EVENT, {
          success: false,
          error: job.error || 'Recrawl failed.'
        });
      }
    },
    execute: (job, emitProgress) => executeRecrawlPass({
      state,
      collections,
      crawlCollections,
      persistCollections,
      buildActiveFeed,
      getActiveCategories,
      broadcastStateSync,
      triggerImageAnalysisBackground,
      categories: job.scope.categories,
      emitProgress,
      isActive
    })
  });
}

module.exports = {
  JOB_STATUS_EVENT,
  LEGACY_RECRAWL_COMPLETE_EVENT,
  createRecrawlJobService,
  executeRecrawlPass,
  normalizeScopeCategories
};
