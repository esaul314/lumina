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

export const formatReferenceSummary = result => {
  const reasons = result.exclusionReasons && Object.entries(result.exclusionReasons)
    .map(([reason,count]) => `${count} ${exclusionLabels[reason]}`).join(' · ');
  return [
    `${result.resolved} of ${result.count} references resolved. Missing: ${result.missing} · ambiguous: ${result.ambiguous} · source unavailable: ${result.unavailable}.`,
    result.visibleCount === null ? 'Feed visibility unavailable.'
      : `${result.visibleCount} of ${result.count} currently visible in this feed alone.`,
    reasons && `Excluded: ${reasons}.`,
    scheduleSummary(result),
    'This does not verify photo files or provider connectivity; time, preferences and other feeds can change playback.'
  ].filter(Boolean).join(' ');
};
