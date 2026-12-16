// @ts-check

const { curry } = require('../utils/fn.js');
const { captureCrawlRows, resolveCrawlResult, tagCrawlCollections } = require('../domain/crawlRebase.js');
const {
  JOB_STATUS_EVENT,
  createAsyncJobService,
  createJobFailure,
  normalizeScopeCategories
} = require('./jobService.js');

const pickRecord = curry((keys, record = {}) => keys.reduce((picked, key) => {
  if (record[key] !== undefined) {
    picked[key] = record[key];
  }
  return picked;
}, {}));

function buildCategoryCounts(categories, collections) {
  return categories.map((category) => ({
    name: category,
    photoCount: Array.isArray(collections[category]) ? collections[category].length : 0
  }));
}


// A completed pass can be degraded without inventing another lifecycle state.
const buildRecrawlCompleteMessage = ({ providerFailures = [], sizeTargetBlockedPools = [], updatedAny } = {}) => {
  const summary = providerFailures.length
    ? 'Feed recrawl completed with warnings: ' + providerFailures
        .map(({ provider, kind, status }) => `${provider} (${kind}${status ? `, HTTP ${status}` : ''})`)
        .join('; ') + '. Cached photos remain available.'
    : sizeTargetBlockedPools.length ? 'Feed recrawl completed with size-target limits.' : 'Feed recrawl completed successfully.';
  const limited = sizeTargetBlockedPools.length
    ? ` At least one new source item was not added for ${sizeTargetBlockedPools.join(', ')} because a capped result did not grow.` : '';
  // ponytail: a no-update pass does not rewrite the snapshot or confirm earlier saves.
  return summary + limited + (updatedAny === false ? ' No collection changes; the in-memory feed was not saved by this pass.' : '');
};

async function executeRecrawlPass({
  state,
  collections,
  crawlCollections,
  persistCollections,
  withCrawlPublication = (_current, _updated, publish) => publish(),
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

  const { updatedCollections: crawledCollections, updatedAny, providerFailures = [], sizeTargetBlockedPools = [] } = await crawlCollections(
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
      : 'No collection updates to save. Refreshing the live snapshot...'
  });

  if (updatedAny) {
    const taggedCollections = tagCrawlCollections(updatedCollections);
    withCrawlPublication(collections, taggedCollections, () => {
      // ponytail: compare the old feeds and commit before publishing the candidate.
      persistCollections({ ...collections, ...taggedCollections }, state, { previousCollections: collections });
      Object.assign(collections, taggedCollections);
    });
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
    ...(sizeTargetBlockedPools.length ? { sizeTargetBlockedPools } : {}),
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
  withCrawlPublication = (_current, _updated, publish) => publish(),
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
    execute: (job, emitProgress) => executeRecrawlPass({
      state,
      collections,
      crawlCollections,
      persistCollections,
      withCrawlPublication,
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
  createRecrawlJobService,
  executeRecrawlPass,
  normalizeScopeCategories
};
