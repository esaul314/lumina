// @ts-check

const { createAsyncJobService, createJobFailure } = require('./jobService.js');
const { reduceAsyncSequentially } = require('../utils/asyncReduce.js');

const ANALYSIS_PROGRESS_INTERVAL = 25;
const isEligiblePhoto = (photo) => photo.rating !== 1 && !photo.isBroken;
const selectScopeCategories = (categories, collections) => Array.isArray(categories) && categories.length > 0
  ? categories.filter((category) => Array.isArray(collections[category]))
  : Object.keys(collections);
const photosInCategory = (category, collections) => Array.isArray(collections[category]) ? collections[category] : [];
const projectVisionTags = ({ isNight, isRain, isSunny, isCloudy, isSnowy }) => ({
  isNight, isRain, isSunny, isCloudy, isSnowy
});

/**
 * One sequential pass, shared by startup, daily refresh, recrawl and manual jobs.
 * Direct scopes deliberately retain duplicates (job submissions normalize theirs).
 * Inject effects here; tag projection stays pure, while in-place application keeps
 * feed references and unrelated human metadata intact. Tests opt in with doubles;
 * the default test guard prevents the application from invoking real analysis.
 */
function createImageAnalysisRunner({
  collections,
  analyzeImageContent,
  persistCollections,
  refreshActiveFeedIfIncluded,
  broadcastStateSync,
  getVisionConfig,
  analysisRestricted = false,
  isActive = () => true,
  isTestMode = () => process.env.NODE_ENV === 'test',
  log = console
}) {
  // A stopped lifetime must not apply a late provider result or save its snapshot.
  const ensureActive = () => { if (!isActive()) throw new Error('Vision analysis stopped before completion.'); };
  return async ({ categories = [], emitProgress = () => {}, requireConfigured = false } = {}) => {
    ensureActive();
    if (isTestMode()) return;
    if (analysisRestricted) {
      if (requireConfigured) throw createJobFailure('visionRestricted');
      log.warn('[Vision Service] Analysis temporarily disabled pending authentication.');
      return;
    }
    log.log('[Vision Service] Starting background content analysis for curated collections...');
    const scopedCategories = selectScopeCategories(categories, collections);
    if (!getVisionConfig()?.apiUrl) {
      const message = 'Vision API is not configured.';
      if (requireConfigured) throw createJobFailure('visionNotConfigured');
      log.warn(`[Vision Service] ${message} Skipping background content analysis.`);
      return { categories: scopedCategories, processedCount: 0, taggedCount: 0, changedCount: 0, categoryCounts: [] };
    }

    const categoryCounts = scopedCategories.map((name) => ({ name, photoCount: photosInCategory(name, collections).length }));
    const totalCandidates = scopedCategories.flatMap((category) => photosInCategory(category, collections))
      .filter(isEligiblePhoto).length;
    emitProgress({
      phase: 'scanning',
      message: totalCandidates > 0
        ? `Scanning ${totalCandidates} photo${totalCandidates === 1 ? '' : 's'} for vision analysis...`
        : 'No eligible photos found for vision analysis.',
      processedCount: 0,
      totalCount: totalCandidates
    });

    const analyzePhoto = async (counts, photo) => {
      ensureActive();
      const analysis = await analyzeImageContent(photo.url, photo.title);
      ensureActive();
      const patch = analysis ? projectVisionTags(analysis) : null;
      const changed = patch && Object.entries(patch).some(([key, value]) => photo[key] !== value);
      if (patch) Object.assign(photo, patch);
      const next = {
        processedCount: counts.processedCount + 1,
        taggedCount: counts.taggedCount + (analysis ? 1 : 0),
        changedCount: counts.changedCount + (changed ? 1 : 0),
        consecutiveFailures: analysis ? 0 : counts.consecutiveFailures + 1
      };
      if (next.consecutiveFailures >= 3) {
        const message = 'Aborting background analysis after 3 consecutive API failures. The Vision API server is likely offline or misconfigured.';
        log.warn(`[Vision Service] ${message}`);
        throw createJobFailure('visionUnavailable');
      }
      if (next.processedCount === totalCandidates || next.processedCount === 1 || next.processedCount % ANALYSIS_PROGRESS_INTERVAL === 0) {
        emitProgress({
          phase: 'analyzing',
          message: `Processed ${next.processedCount} of ${totalCandidates} photo${totalCandidates === 1 ? '' : 's'}...`,
          processedCount: next.processedCount,
          totalCount: totalCandidates,
          taggedCount: next.taggedCount,
          changedCount: next.changedCount
        });
      }
      return next;
    };

    // The category reducer reads later pools at visit time. Keep the native
    // photo iterator in the effect shell: a queued Array.reduce would snapshot
    // entries/length before awaits, losing in-flight edits, appends and holes.
    const analyzeCategory = async (counts, category) => {
      let next = counts;
      for (const photo of photosInCategory(category, collections)) {
        // Recheck flags at visit time; skipped rows introduce no extra await.
        if (isEligiblePhoto(photo)) next = await analyzePhoto(next, photo);
      }
      return next;
    };
    const { processedCount, taggedCount, changedCount } = await reduceAsyncSequentially(
      analyzeCategory,
      { processedCount: 0, taggedCount: 0, changedCount: 0, consecutiveFailures: 0 }
    )(scopedCategories);

    ensureActive();
    if (taggedCount > 0) {
      log.log(`[Vision Service] Finished background image analysis. Tagged ${taggedCount} images across ${scopedCategories.length} categories.`);
      persistCollections(collections);
      refreshActiveFeedIfIncluded(scopedCategories);
      emitProgress({ phase: 'persisting', message: 'Persisting refreshed vision metadata...' });
      broadcastStateSync();
    } else {
      log.log('[Vision Service] No metadata was returned; nothing was saved by this pass.');
    }
    return { categories: scopedCategories, processedCount, taggedCount, changedCount, categoryCounts };
  };
}

// ponytail: report the existing result counts; do not infer a provider failure cause.
const visionCompletionMessage = (result) => {
  const { processedCount, taggedCount } = result ?? {};
  if (!Number.isInteger(processedCount) || !Number.isInteger(taggedCount)) return 'Vision analysis completed successfully.';
  if (processedCount === 0) return 'No eligible photos were analyzed; metadata was not saved by this pass.';
  const missing = processedCount - taggedCount;
  if (missing > 0) return `Vision analysis completed with warnings: ${missing} of ${processedCount} photos returned no result.`
    + (taggedCount === 0 ? ' Metadata was not saved by this pass.' : '');
  return 'Vision analysis completed successfully.';
};

function createVisionAnalysisJobService({
  collections,
  io,
  getActiveCategories,
  triggerImageAnalysisBackground,
  now,
  createJobId
}) {
  return createAsyncJobService({
    type: 'vision-analysis',
    collections,
    io,
    getActiveCategories,
    now,
    createJobId,
    queuedMessage: 'Vision analysis queued.',
    startingMessage: 'Starting vision-analysis job...',
    completeMessage: visionCompletionMessage,
    failureMessage: 'Vision analysis failed.',
    execute: (job, emitProgress) => triggerImageAnalysisBackground({
      categories: job.scope.categories,
      requireConfigured: true,
      emitProgress
    })
  });
}

module.exports = {
  createImageAnalysisRunner,
  createVisionAnalysisJobService
};
