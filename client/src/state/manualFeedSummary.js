// Pure decoding and presentation of point-in-time feed observations.
export const exclusionLabels = {'missing-url':'missing URL',rating:'rated 1',broken:'marked broken',
  source:'source policy',keyword:'excluded keyword',other:'other policy or duplicate'};

// Read-only feed observations are checked before the UI displays their counts.
export const validStoredReferences = members => Array.isArray(members) && members.length > 0 && members.length <= 200
  && members.every(({reference}) => reference && ['local','google'].includes(reference.source)
    && typeof reference.id === 'string' && reference.id.length > 0 && reference.id.length <= 1024
    && reference.id.trim() === reference.id)
  && new Set(members.map(({reference}) => JSON.stringify([reference.source,reference.id]))).size === members.length;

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
