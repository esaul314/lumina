// Pure decoding and presentation of point-in-time feed observations.
export const exclusionLabels = {'missing-url':'missing URL',rating:'rated 1',broken:'marked broken',
  source:'source policy',keyword:'excluded keyword',other:'other policy or duplicate'};

// Read-only feed observations are checked before the UI displays their counts.
export const validStoredReferences = members => Array.isArray(members) && members.length > 0 && members.length <= 200
  && members.every(({reference}) => reference && ['local','google'].includes(reference.source)
    && typeof reference.id === 'string' && reference.id.length > 0 && reference.id.length <= 1024
    && reference.id.trim() === reference.id)
  && new Set(members.map(({reference}) => JSON.stringify([reference.source,reference.id]))).size === members.length;

// A batch undo chain contains only confirmed additions from this review.
export const nextBatchAdditionUndo = (undo, {revision,total}) => undo.previous
  ? {...undo.previous,revision,total} : null;

// Decode old and guarded revisions during the frontend-first rollout.
export const parseManualPreviewRevision = (revision, members) => {
  if (typeof revision !== 'string' || !revision || revision.length > 256 || !Array.isArray(members)
    || !members.length || members.length > 200 || members.some(member => !['local','google'].includes(member?.source))) return null;
  const hasLocal = members.some(member => member.source === 'local');
  const hasGoogle = members.some(member => member.source === 'google');
  const parts = revision.split('.'), legacyLength = 1 + Number(hasLocal), currentLength = legacyLength + Number(hasGoogle);
  if (!parts[0] || ![legacyLength,currentLength].includes(parts.length)
    || parts.slice(1).some(part => !/^[a-f0-9]{64}$/.test(part))) return null;
  return {control:parts[0],local:hasLocal ? parts[1] : null,
    google:hasGoogle && parts.length === currentLength ? parts.at(-1) : null};
};

// Optional tab-local recovery contains references, not photo bytes or an automatic action.
export const manualFeedRetryKey = 'lumina.manualFeedCreateRetry.v1';
const MAX_MANUAL_FEED_RETRY_LENGTH = 262144;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
const validRetryPayload = payload => exactKeys(payload,['requestId','name','members','expected'])
  && typeof payload.requestId === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(payload.requestId)
  && typeof payload.name === 'string' && payload.name.length > 0 && payload.name.length <= 80
  && payload.name === payload.name.normalize('NFKC').trim() && !/[\p{Cc}]/u.test(payload.name)
  && typeof payload.expected === 'string' && payload.expected.length > 0 && payload.expected.length <= 256
  && Array.isArray(payload.members) && payload.members.every(member => exactKeys(member,['source','id']))
  && validStoredReferences(payload.members.map(reference => ({reference})))
  && (!payload.members.some(member => member.source === 'local')
    || (payload.expected.lastIndexOf('.') > 0 && /^[a-f0-9]{64}$/.test(payload.expected.slice(payload.expected.lastIndexOf('.') + 1))));

export const encodeManualFeedRetry = payload => {
  if (!validRetryPayload(payload)) throw new Error('Saved retry unavailable.');
  const encoded = JSON.stringify({version:1,payload});
  if (encoded.length > MAX_MANUAL_FEED_RETRY_LENGTH) throw new Error('Saved retry unavailable.');
  return encoded;
};
export const decodeManualFeedRetry = encoded => {
  try {
    if (typeof encoded !== 'string' || encoded.length > MAX_MANUAL_FEED_RETRY_LENGTH) throw new Error();
    const record = JSON.parse(encoded);
    if (exactKeys(record,['version','payload']) && record.version === 1 && validRetryPayload(record.payload)) return record.payload;
  } catch { /* Malformed or unavailable storage is not a request. */ }
  throw new Error('Saved retry unavailable.');
};

const validExclusionReasons = (value, expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value).every(([key,count]) => Object.hasOwn(exclusionLabels,key) && Number.isSafeInteger(count) && count > 0)
  && Object.values(value).reduce((total,count) => total + count,0) === expected;

const validObservation = ({reference,observation}) => Number.isSafeInteger(observation?.position) && observation.position >= 0
  && (reference?.source !== 'local' || (typeof observation.pool === 'string' && Boolean(observation.pool)));

const validReferenceMember = member => member && typeof member === 'object'
  && ['resolved','missing','ambiguous','unavailable'].includes(member.status)
  && (member.status !== 'resolved' || validObservation(member));

const validVisibility = ({members,visibleCount,exclusionReasons}) => (visibleCount === null && exclusionReasons === null)
  || (Number.isSafeInteger(visibleCount) && visibleCount >= 0 && visibleCount <= members.length
    && members.every(member => member.status === 'resolved')
    && validExclusionReasons(exclusionReasons, members.length - visibleCount));

// ponytail: decode once at the read boundary; display code only consumes the checked projection.
export const readReferenceSummary = (data, id) => {
  if (data?.capability !== 'manual-feeds-v1' || data.id !== id || !Array.isArray(data.members)
    || !data.members.every(validReferenceMember) || !validStoredReferences(data.members) || !validVisibility(data)) {
    throw new Error('References unavailable.');
  }
  const scheduledCount = data.scheduledCount ?? null;
  if (!(scheduledCount === null || (Number.isSafeInteger(scheduledCount) && scheduledCount >= 0
    && Number.isSafeInteger(data.visibleCount) && scheduledCount <= data.visibleCount))) throw new Error('Schedule unavailable.');
  const countStatus = status => data.members.filter(member => member.status === status).length;
  return { members:data.members, count:data.members.length, resolved:countStatus('resolved'), missing:countStatus('missing'),
    ambiguous:countStatus('ambiguous'), unavailable:countStatus('unavailable'),
    local:data.members.filter(member => member.reference.source === 'local').length, visibleCount:data.visibleCount,
    exclusionReasons:data.exclusionReasons, scheduledCount };
};

const scheduleSummary = ({visibleCount, scheduledCount}) => {
  if (visibleCount === null) return '';
  if (scheduledCount === null) return 'Smart-rotation schedule check unavailable.';
  return scheduledCount < visibleCount
    ? `Smart rotation: ${scheduledCount} of ${visibleCount} currently match their schedules; manual Next/Previous can differ.`
    : '';
};

export const formatCacheSummary = ({ total, nonempty, missing, unavailable, localNotChecked }) => {
  const googleCount = total - localNotChecked;
  const google = googleCount
    ? `${nonempty} of ${googleCount} Google references have nonempty local cache files. Missing or empty: ${missing} · Google cache check unavailable: ${unavailable - localNotChecked}.`
    : 'No Google references to check.';
  const local = localNotChecked
    ? `${localNotChecked} local ${localNotChecked === 1 ? 'reference was' : 'references were'} not checked.`
    : '';
  return [google, local,
    'This does not validate image content, provider access or future playback; a missing cache file does not mean the original is deleted.'
  ].filter(Boolean).join(' ');
};

const visibilitySummary = ({count, resolved, visibleCount}) => {
  if (resolved < count) return `At this check, the feed is unavailable for a fresh playback selection because a reference could not be resolved.`;
  return visibleCount === null ? 'Feed visibility unavailable.'
    : `${visibleCount} of ${count} currently visible in this feed alone.`;
};

export const formatReferenceSummary = result => {
  const reasons = result.exclusionReasons && Object.entries(result.exclusionReasons)
    .map(([reason,count]) => `${count} ${exclusionLabels[reason]}`).join(' · ');
  return [
    `${result.resolved} of ${result.count} references resolved. Missing: ${result.missing} · ambiguous: ${result.ambiguous} · source unavailable: ${result.unavailable}.`,
    visibilitySummary(result),
    reasons && `Excluded: ${reasons}.`,
    scheduleSummary(result),
    'This does not verify photo files or provider connectivity; time, preferences and other feeds can change playback.'
  ].filter(Boolean).join(' ');
};
