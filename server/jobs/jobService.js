// @ts-check

const { normalizeCategorySelection } = require('../domain/selectors.js');

const JOB_STATUS_EVENT = 'job-status';
const DEFAULT_CATEGORY = 'Scenic Nature';

// Only failures created here may cross the public job-status boundary.
const publicFailures = new WeakMap();
const failureMessages = Object.freeze({
  visionRestricted: 'Vision analysis is temporarily unavailable pending a secure authentication boundary.',
  visionNotConfigured: 'Vision API is not configured.',
  visionUnavailable: 'Aborting background analysis after 3 consecutive API failures. The Vision API server is likely offline or misconfigured.',
  recrawlConflict: 'Collections changed during the crawl. Review and retry.',
  manualFeedInventoryUnavailable: 'Manual-feed references could not be checked; the crawl was not saved. Check manual feeds and retry.',
  manualFeedRetentionConflict: 'The crawl was not saved: a collection conflict, duplicate, or saved-feed reference needs review. Review collections and manual feeds, then retry.',
  duplicateCollections: 'Duplicate photo URLs prevented saving. Changes may be in memory and were not saved.',
  collectionsUnconfirmed: 'Collection changes may be in memory; saving could not be confirmed.'
});
const createJobFailure = (code) => {
  const message = Object.hasOwn(failureMessages, code) ? failureMessages[code] : undefined;
  if (!message) throw new Error('Unknown job failure code.');
  const error = new Error(message);
  publicFailures.set(error, message);
  return error;
};
const toIsoString = (value) => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function normalizeScopeCategories(requestedCategories, collections, fallbackCategories = []) {
  const availableCategories = Object.keys(collections);
  if (!Array.isArray(requestedCategories) || requestedCategories.length === 0) {
    return availableCategories.length > 0
      ? availableCategories
      : normalizeCategorySelection(
          fallbackCategories,
          availableCategories,
          fallbackCategories[0] || DEFAULT_CATEGORY
        );
  }

  return normalizeCategorySelection(
    requestedCategories,
    availableCategories,
    fallbackCategories[0] || availableCategories[0] || DEFAULT_CATEGORY
  );
}

/**
 * Create the shared async-job state machine. Job-specific execution remains a
 * callback so the lifecycle algebra does not know about crawling or analysis.
 *
 * @param {{
 *   type: string,
 *   collections: Record<string, any>,
 *   io: { emit: (event: string, payload: any) => void },
 *   getActiveCategories: () => string[],
 *   execute: (job: Record<string, any>, emitProgress: (progress: Record<string, any>) => void) => Promise<any>,
 *   now?: () => Date,
 *   createJobId?: () => string,
 *   queuedMessage: string,
 *   startingMessage: string,
 *   completeMessage: string | ((result: any) => string),
 *   failureMessage: string
 * }} options
 */
function createAsyncJobService({
  type,
  collections,
  io,
  getActiveCategories,
  execute,
  now = () => new Date(),
  createJobId = () => `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  queuedMessage,
  startingMessage,
  completeMessage,
  failureMessage
}) {
  /** @type {Map<string, Record<string, any>>} */
  const jobs = new Map();
  /** @type {Promise<void> | null} */
  let activeRun = null;
  let latestJobId = null;

  const emitJob = (job) => {
    io.emit(JOB_STATUS_EVENT, job);
  };

  const storeJob = (job) => {
    jobs.set(job.id, job);
    latestJobId = job.id;
    emitJob(job);
    return job;
  };

  const updateJob = (jobId, patch) => {
    const currentJob = jobs.get(jobId);
    if (!currentJob) {
      return null;
    }

    const nextJob = {
      ...currentJob,
      ...patch,
      progress: patch.progress
        ? {
            ...(currentJob.progress || {}),
            ...patch.progress
          }
        : currentJob.progress
    };

    return storeJob(nextJob);
  };

  const buildTerminalJob = (jobId, status, patch) => updateJob(jobId, {
    status,
    completedAt: toIsoString(now()),
    ...patch
  });

  const runJob = async (job) => {
    updateJob(job.id, {
      status: 'running',
      startedAt: toIsoString(now()),
      progress: {
        phase: 'starting',
        message: startingMessage
      }
    });

    try {
      const result = await execute(job, (progress) => {
        updateJob(job.id, { progress });
      });

      buildTerminalJob(job.id, 'succeeded', {
        progress: {
          phase: 'complete',
          message: typeof completeMessage === 'function' ? completeMessage(result) : completeMessage
        },
        result
      });
    } catch (error) {
      buildTerminalJob(job.id, 'failed', {
        progress: {
          phase: 'error',
          message: failureMessage
        },
        error: publicFailures.get(error) || failureMessage
      });
    }
  };

  async function submit({ categories = [], requestedBy = 'rest' } = {}) {
    const activeJob = latestJobId ? jobs.get(latestJobId) : null;
    if (activeJob && (activeJob.status === 'queued' || activeJob.status === 'running')) {
      return {
        job: activeJob,
        reused: true
      };
    }

    const scopedCategories = normalizeScopeCategories(categories, collections, getActiveCategories());
    const requestedAt = toIsoString(now());
    const job = storeJob({
      id: createJobId(),
      type,
      status: 'queued',
      requestedBy,
      requestedAt,
      startedAt: null,
      completedAt: null,
      scope: {
        categories: scopedCategories
      },
      progress: {
        phase: 'queued',
        message: queuedMessage
      },
      result: null,
      error: null
    });

    activeRun = runJob(job).finally(() => {
      activeRun = null;
    });

    return {
      job,
      reused: false
    };
  }

  return {
    getLatestJob: () => latestJobId ? jobs.get(latestJobId) || null : null,
    submit,
    waitForIdle: () => activeRun || Promise.resolve()
  };
}

module.exports = {
  JOB_STATUS_EVENT,
  createJobFailure,
  createAsyncJobService,
  normalizeScopeCategories,
  toIsoString
};
