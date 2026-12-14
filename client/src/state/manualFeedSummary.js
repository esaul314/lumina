// Pure presentation of an already-validated, point-in-time feed observation.
export const exclusionLabels = {'missing-url':'missing URL',rating:'rated 1',broken:'marked broken',
  source:'source policy',keyword:'excluded keyword',other:'other policy or duplicate'};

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
