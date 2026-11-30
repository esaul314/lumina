// @ts-check

/** @typedef {'recrawl'|'vision-analysis'} JobType */
/** @typedef {{loadingMessage: string, successMessage: string, failureMessage: string, countKey: 'visibleCount'|'taggedCount'}} JobStatusSpec */
/** @typedef {{message?: string}} JobProgress */
/** @typedef {Record<string, unknown> & {visibleCount?: number, taggedCount?: number}} JobResult */

/**
 * The server job envelope is deliberately local to the client boundary. The
 * transport may still deliver a legacy or partially populated payload, while
 * the projection below gives both supported job types one stable vocabulary.
 *
 * @typedef {object} JobStatusEvent
 * @property {JobType=} type
 * @property {string=} status
 * @property {JobProgress=} progress
 * @property {JobResult=} result
 * @property {string=} error
 */

/** @typedef {{success?: boolean, count?: number, error?: string, message?: string}} LegacyRecrawlCompletion */
/** @typedef {{status: 'loading'|'success'|'error', message: string, count?: number, reset?: boolean}} JobStatusUpdate */
/** @typedef {{type: JobType|undefined, update: JobStatusUpdate|null}} JobEventProjection */

/** @type {Readonly<Record<JobType, JobStatusSpec>>} */
const JOB_STATUS_SPECS = Object.freeze({
  recrawl: Object.freeze({
    loadingMessage: 'Crawling web feeds & self-healing links...',
    successMessage: 'Feed recrawl completed successfully.',
    failureMessage: 'Recrawl failed.',
    countKey: 'visibleCount'
  }),
  'vision-analysis': Object.freeze({
    loadingMessage: 'Analyzing photo metadata...',
    successMessage: 'Vision analysis completed successfully.',
    failureMessage: 'Vision analysis failed.',
    countKey: 'taggedCount'
  })
});

/** @param {string} status @returns {boolean} */
const isActiveJob = (status) => status === 'queued' || status === 'running';

/** @param {unknown} type @returns {type is JobType} */
const hasJobStatusSpec = (type) => Object.prototype.hasOwnProperty.call(JOB_STATUS_SPECS, type);

/**
 * Project a server job event into the small UI state algebra shared by all
 * supported job types. The Socket.IO shell remains responsible for applying
 * the projection to React state and scheduling its transient reset.
 *
 * @param {unknown} job
 * @returns {JobStatusUpdate|null}
 */
export function projectJobStatus(job) {
  const event = /** @type {JobStatusEvent|null|undefined} */ (job);
  const spec = hasJobStatusSpec(event?.type) ? JOB_STATUS_SPECS[event.type] : null;
  if (!spec) {
    return null;
  }

  if (isActiveJob(event.status || '')) {
    return {
      status: 'loading',
      message: event.progress?.message || spec.loadingMessage
    };
  }

  if (event.status === 'succeeded') {
    return {
      status: 'success',
      count: event.result?.[spec.countKey] || 0,
      message: event.progress?.message || spec.successMessage,
      reset: true
    };
  }

  if (event.status === 'failed') {
    return {
      status: 'error',
      message: event.error || spec.failureMessage,
      reset: true
    };
  }

  return null;
}

/**
 * Normalize the modern and mixed-version job event envelopes into one pure
 * projection. The caller still owns applying the update to its view target.
 *
 * @param {string} event
 * @param {unknown} payload
 * @returns {JobEventProjection|null}
 */
export function projectJobEvent(event, payload) {
  if (event === 'job-status') {
    const job = /** @type {JobStatusEvent|null|undefined} */ (payload);
    return {
      type: job?.type,
      update: projectJobStatus(job)
    };
  }

  if (event === 'recrawl-complete') {
    const completion = /** @type {LegacyRecrawlCompletion|null|undefined} */ (payload);
    return {
      type: 'recrawl',
      update: projectJobStatus({
        type: 'recrawl',
        status: completion?.success ? 'succeeded' : 'failed',
        progress: { message: typeof completion?.message === 'string' ? completion.message : undefined },
        result: { visibleCount: completion?.count },
        error: completion?.error
      })
    };
  }

  return null;
}

/** @typedef {{id: string, status: string, requestedAt: number}} RecrawlIdentity */
/** @typedef {{status: string, message: string, count: number|null, job: RecrawlIdentity|null, revision: number, request: object|null, requestRevision: number}} RecrawlFeedback */

/** Transient presentation only; the existing server job service remains authoritative. @returns {RecrawlFeedback} */
export const createRecrawlFeedback = () => ({
  status: 'idle', message: 'No recrawl observed in this view yet.', count: null, job: null,
  revision: 0, request: null, requestRevision: 0
});

/** @param {RecrawlFeedback} current @param {object} request @returns {RecrawlFeedback} */
export const beginRecrawlRequest = (current, request) => ({
  ...current, status: 'loading', message: 'Queueing feed recrawl…', count: null,
  request, requestRevision: current.revision
});

/** @param {unknown} value @returns {value is Record<string, any>} */
const jobRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {string} status */
const terminalRecrawl = status => status === 'succeeded' || status === 'failed';
/** @param {string} status */
const recrawlPhase = status => status === 'queued' ? 0 : status === 'running' ? 1 : 2;

/** Admit real modern job identities; a late HTTP queued receipt cannot regress a terminal event.
 * @param {RecrawlFeedback} current @param {unknown} value @returns {RecrawlFeedback}
 */
const observeRecrawlJob = (current, value) => {
  if (!jobRecord(value) || value.type !== 'recrawl' || typeof value.id !== 'string' || !value.id.trim()
    || typeof value.requestedAt !== 'string' || !Number.isFinite(Date.parse(value.requestedAt))
    || !['queued', 'running', 'succeeded', 'failed'].includes(value.status)) return current;
  const job = { id: value.id, status: value.status, requestedAt: Date.parse(value.requestedAt) };
  if (current.job && (job.requestedAt < current.job.requestedAt
    || job.id === current.job.id && (terminalRecrawl(current.job.status)
      || recrawlPhase(job.status) < recrawlPhase(current.job.status)))) return current;
  const update = projectJobStatus({ ...value,
    progress: { message: typeof value.progress?.message === 'string' ? value.progress.message : undefined },
    error: typeof value.error === 'string' ? value.error : undefined });
  if (!update) return current;
  const count = value.result?.visibleCount;
  return { ...current, status: update.status, message: update.message, count: Number.isInteger(count) && count >= 0 ? count : null,
    job, revision: current.revision + 1 };
};

/** Keep modern identity/progress authoritative over the duplicate unscoped legacy completion.
 * Legacy-only daemons still have a useful completion path; it cannot identify/order separate jobs.
 * @param {RecrawlFeedback} current @param {string} event @param {unknown} payload @returns {RecrawlFeedback}
 */
export const observeRecrawlEvent = (current, event, payload) => {
  if (event === 'job-status') return observeRecrawlJob(current, payload);
  if (event !== 'recrawl-complete' || current.job || !jobRecord(payload) || typeof payload.success !== 'boolean') return current;
  const update = projectJobEvent(event, payload)?.update;
  if (!update) return current;
  return { ...current, status: update.status, message: typeof update.message === 'string' ? update.message : 'Recrawl result unavailable.', count: Number.isInteger(payload.count) && payload.count >= 0 ? payload.count : null,
    revision: current.revision + 1 };
};

/** Settle the request against the latest committed event, not a stale render or receipt alone.
 * A null receipt includes the existing404 socket fallback; absence is not proof of failure.
 * @param {RecrawlFeedback} current @param {object} request @param {unknown} response @returns {RecrawlFeedback}
 */
export const finishRecrawlRequest = (current, request, response) => {
  if (current.request !== request) return current;
  const settled = { ...current, request: null };
  const observed = observeRecrawlJob(settled, jobRecord(response) ? response.job : null);
  if (current.revision !== current.requestRevision) {
    // Arrival during the request does not prove the event's job is newer than its receipt.
    const before = current.job, after = observed.job;
    const advances = before && after && (after.id === before.id
      ? recrawlPhase(after.status) > recrawlPhase(before.status)
      : after.requestedAt > before.requestedAt);
    return advances ? observed : settled;
  }
  return observed !== settled ? observed : { ...settled, status: 'unconfirmed', count: null,
    message: 'Request not confirmed here. A recrawl may already be running; wait for live updates before deciding to request again.' };
};
