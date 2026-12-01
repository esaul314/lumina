// @ts-check

/**
 * Decode the server's boot-scoped consent revision. Invalid or unbounded
 * sequences fail closed instead of becoming an ordering baseline.
 * @param {unknown} value
 * @returns {{epoch:string, sequence:bigint}|null}
 */
export const parseConsentRevision = value => {
  if (typeof value !== 'string') return null;
  const match = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):([1-9][0-9]{0,30})$/.exec(value);
  return match ? { epoch: match[1], sequence: BigInt(match[2]) } : null;
};

/** Compare only valid revisions from the same server epoch.
 * @param {unknown} left @param {unknown} right @returns {-1|0|1|null}
 */
export const compareConsentRevisions = (left, right) => {
  const a = parseConsentRevision(left), b = parseConsentRevision(right);
  if (!a || !b || a.epoch !== b.epoch) return null;
  return a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0;
};
