// @ts-check

/**
 * A short, deterministic retry schedule keeps transient media outages from
 * turning one failed request into a rapid sequence of photo changes.
 */
export const MEDIA_RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000]);

/**
 * @typedef {'retry'|'unavailable'} MediaRecoveryAction
 * @typedef {{ action: MediaRecoveryAction, attempt: number, delayMs?: number }} MediaRecoveryDecision
 */

/**
 * Decide what the effect shell should do after one image-load failure.
 *
 * The decision is pure: browser image loading and timers stay outside
 * this module. A failed image request alone cannot establish permanent failure.
 *
 * @param {{ attempt?: number }} input
 * @returns {MediaRecoveryDecision}
 */
export const decideMediaFailure = ({ attempt = 0 }) => {
  const normalizedAttempt = Number.isInteger(attempt) && attempt >= 0 ? attempt : 0;
  const delayMs = MEDIA_RETRY_DELAYS_MS[normalizedAttempt];

  if (delayMs !== undefined) {
    return {
      action: 'retry',
      attempt: normalizedAttempt + 1,
      delayMs
    };
  }

  return {
    action: 'unavailable',
    attempt: normalizedAttempt
  };
};
