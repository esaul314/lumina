// @ts-check

const { normalizeReliablePhotoAddedAt } = require('./photoTimestamps.js');

const DEFAULT_POOL_RETENTION_DAYS = 30;
const MIN_POOL_RETENTION_DAYS = 1;
const MAX_POOL_RETENTION_DAYS = 3650;
const DEFAULT_POOL_SCHEDULE = Object.freeze({
  enabled: false,
  start: '22:00',
  end: '06:00',
  priority: 0
});
const MIN_POOL_SCHEDULE_PRIORITY = -10000;
const MAX_POOL_SCHEDULE_PRIORITY = 10000;

/**
 * @typedef {object} PoolSchedule
 * @property {boolean} enabled
 * @property {string} start
 * @property {string} end
 * @property {number} priority
 */

/**
 * @typedef {{
 *   enabled?: unknown,
 *   start?: unknown,
 *   end?: unknown,
 *   priority?: unknown
 * }} PoolScheduleInput
 */

/**
 * @typedef {object} PoolPolicy
 * @property {number} retentionDays
 * @property {number} maxPhotos
 * @property {PoolSchedule} schedule
 */

/**
 * @typedef {{
 *   retentionDays?: unknown,
 *   maxPhotos?: unknown,
 *   schedule?: PoolScheduleInput
 * }} PoolPolicyInput
 */

/**
 * @typedef {Record<string, unknown> & {
 *   addedAt?: string | number | Date,
 *   loved?: boolean
 * }} PoolPhoto
 */

/**
 * @param {unknown} value
 * @returns {number | null}
 */
const normalizePoolRetentionDays = (value) => {
  const days = Number(value);
  if (!Number.isFinite(days)) return null;
  return Math.min(MAX_POOL_RETENTION_DAYS, Math.max(MIN_POOL_RETENTION_DAYS, Math.round(days)));
};

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isValidPoolScheduleTime = (value) => (
  typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
);

/**
 * Normalize untrusted schedule input into the stable policy shape.
 *
 * @param {PoolScheduleInput} [schedule={}]
 * @returns {PoolSchedule}
 */
const normalizePoolSchedule = (schedule = {}) => {
  const input = schedule && typeof schedule === 'object' && !Array.isArray(schedule)
    ? schedule
    : {};
  const priority = Number(input.priority);

  return {
    enabled: Boolean(input.enabled),
    start: isValidPoolScheduleTime(input.start) ? input.start : DEFAULT_POOL_SCHEDULE.start,
    end: isValidPoolScheduleTime(input.end) ? input.end : DEFAULT_POOL_SCHEDULE.end,
    priority: Number.isFinite(priority)
      ? Math.min(MAX_POOL_SCHEDULE_PRIORITY, Math.max(MIN_POOL_SCHEDULE_PRIORITY, Math.round(priority)))
      : DEFAULT_POOL_SCHEDULE.priority
  };
};

/**
 * @param {PoolPolicyInput} [policy={}]
 * @returns {PoolPolicy}
 */
const normalizePoolPolicy = (policy = {}) => ({
  retentionDays: normalizePoolRetentionDays(policy.retentionDays) ?? DEFAULT_POOL_RETENTION_DAYS,
  maxPhotos: Number.isFinite(Number(policy.maxPhotos))
    ? Math.max(12, Math.min(10000, Math.round(Number(policy.maxPhotos))))
    : 2000,
  schedule: normalizePoolSchedule(policy.schedule)
});

/**
 * Keep permanent or explicitly protected photos first, then the newest
 * regular suffix within the cap. Protection observes rows without mutating them.
 *
 * @param {PoolPhoto[]} [photos=[]]
 * @param {unknown} [maxPhotos=2000]
 * @param {(photo:PoolPhoto) => boolean} [protect]
 * @returns {PoolPhoto[]}
 */
const capPoolPhotos = (photos = [], maxPhotos = 2000, protect = () => false) => {
  const limit = Math.max(0, Math.round(Number(maxPhotos) || 0));
  const isProtected = photo => photo?.loved === true || protect(photo);
  const protectedPhotos = photos.filter(isProtected);
  const regularPhotos = photos.filter(photo => !isProtected(photo));

  return protectedPhotos.length >= limit
    ? protectedPhotos
    : protectedPhotos.concat(regularPhotos.slice(-Math.max(0, limit - protectedPhotos.length)));
};

/**
 * Create a data-last retention transform for a fixed point in time and policy.
 *
 * @param {Date | string | number} now
 * @param {PoolPolicyInput} policy
 * @param {(photo:PoolPhoto) => boolean} [protect]
 * @returns {(photos?: PoolPhoto[]) => PoolPhoto[]}
 */
const pruneExpiredPhotos = (now, policy, protect = () => false) => (photos = []) => {
  const { retentionDays } = normalizePoolPolicy(policy);
  const cutoff = new Date(now).getTime() - retentionDays * 24 * 60 * 60 * 1000;
  return photos.filter((photo) => {
    if (!photo?.addedAt || photo.loved === true || protect(photo)) return true;
    const timestamp = normalizeReliablePhotoAddedAt(photo.addedAt);
    return timestamp === null || Date.parse(timestamp) >= cutoff;
  });
};

/**
 * Compose expiry pruning with the normalized maximum-photo cap.
 *
 * @param {Date | string | number} now
 * @param {PoolPolicyInput} policy
 * @param {(photo:PoolPhoto) => boolean} [protect] Pure source-owner protection predicate.
 * @returns {(photos?: PoolPhoto[]) => PoolPhoto[]}
 */
const applyPoolPolicy = (now, policy, protect = () => false) => (photos = []) => {
  const normalizedPolicy = normalizePoolPolicy(policy);
  return capPoolPhotos(
    pruneExpiredPhotos(now, normalizedPolicy, protect)(photos),
    normalizedPolicy.maxPhotos,
    protect
  );
};

module.exports = {
  DEFAULT_POOL_SCHEDULE,
  DEFAULT_POOL_RETENTION_DAYS,
  isValidPoolScheduleTime,
  normalizePoolSchedule,
  normalizePoolRetentionDays,
  normalizePoolPolicy,
  pruneExpiredPhotos,
  capPoolPhotos,
  applyPoolPolicy
};
