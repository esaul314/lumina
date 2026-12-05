// @ts-check

/** Manual-feed IDs are shared by the store and playback projection.
 * @param {unknown} value @returns {value is string} */
const isManualFeedId = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

/** Opaque references are compared exactly, without URL inference or coercion.
 * @param {unknown} value @returns {value is string} */
const validReferenceId = value => typeof value === 'string' && value.length > 0
  && value.length <= 1024 && value.trim() === value;
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
/** @param {unknown} value @returns {value is {source:'local'|'google',id:string}} */
const isManualReference = value => isRecord(value)
  && (value.source === 'local' || value.source === 'google') && validReferenceId(value.id)
  && Object.keys(value).every(key => key === 'source' || key === 'id');

/** Index observations only when the whole owner can be inspected safely.
 * A missing ID on an otherwise valid local row is not an assigned identity.
 * @param {unknown} owner @param {'local'|'google'} source */
const indexOwner = (owner, source) => {
  if (!isRecord(owner) || owner.status !== 'available') return null;
  const groups = source === 'local'
    ? isRecord(owner.collections) ? Object.entries(owner.collections) : null
    : Array.isArray(owner.items) ? [['', owner.items]] : null;
  if (!groups) return null;
  const index = new Map();
  for (const [pool, rows] of groups) {
    if (!Array.isArray(rows)) return null;
    for (const [position, row] of rows.entries()) {
      if (!isRecord(row)) return null;
      const id = source === 'local' ? row.localReferenceId : row.id;
      if (source === 'local' && id === undefined) continue;
      if (!validReferenceId(id)) return null;
      const observation = source === 'local' ? { pool, position } : { position };
      const previous = index.get(id);
      index.set(id, { count: (previous?.count ?? 0) + 1, observation });
    }
  }
  return index;
};

/** Resolve ordered member references without changing source rows or guessing
 * from URLs. The caller must re-observe before any edit or playback decision.
 * Resolved positions are transient; they do not imply image bytes or provider
 * connectivity. Malformed/unavailable owners fail closed for that source.
 * @param {unknown[]} members @param {{local?: unknown, google?: unknown}} owners */
const resolveManualMembers = (members, owners) => {
  const indexes = {
    local: indexOwner(owners?.local, 'local'),
    google: indexOwner(owners?.google, 'google')
  };
  return members.map(reference => {
    if (!isManualReference(reference)) return { reference, status: 'invalid' };
    const index = indexes[reference.source];
    if (!index) return { reference, status: 'unavailable' };
    const match = index.get(reference.id);
    return !match ? { reference, status: 'missing' }
      : match.count > 1 ? { reference, status: 'ambiguous' }
        : { reference, status: 'resolved', observation: match.observation };
  });
};

module.exports = { isManualFeedId, isRecord, isManualReference, resolveManualMembers };
