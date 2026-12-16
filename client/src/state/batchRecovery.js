// A report is an opt-in recovery hint, not an identity or write authorization.
export const recoveryKey = 'lumina.batchRecovery.v1';
export const MAX_RECOVERY_REPORT_LENGTH = 65536;
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const targetValid = ({field,value}) => typeof value === 'string' && (
  field === 'rating' && (value === 'null' || /^(?:[1-9]|10)$/.test(value))
  || field === 'loved' && ['true','false'].includes(value)
);
const outcomes = ['saved','unconfirmed','conflict','review'];
// These are displayable observations, not the server's write preconditions.
const ownershipValid = value => value === null || keys(value,['kind','locations']) && Array.isArray(value.locations)
  && (value.kind === 'google' && value.locations.length === 0
    || value.kind === 'local' && value.locations.length > 0 && value.locations.length <= 20
      && value.locations.every(location => Array.isArray(location) && location.length === 2
        && typeof location[0] === 'string' && location[0].length <= 200
        && Number.isSafeInteger(location[1]) && location[1] > 0)
      && new Set(value.locations.map(location => JSON.stringify(location))).size === value.locations.length);
export const recoveryOwnership = observed => {
  if (!observed?.editable || !Number.isSafeInteger(observed.count) || observed.count < 1 || observed.count > 20
    || !Array.isArray(observed.occurrences) || observed.occurrences.length !== observed.count) return null;
  if (observed.owner === 'google' && observed.count !== 1) return null;
  const result = observed.owner === 'google' ? {kind:'google',locations:[]}
    : observed.owner === undefined ? {kind:'local',locations:observed.occurrences.map(row => [row.pool,row.position])} : null;
  return ownershipValid(result) ? result : null;
};
export const sameRecoveryOwnership = (before, current) => Boolean(before && current)
  && before.kind === current.kind && JSON.stringify(before.locations) === JSON.stringify(current.locations);
const valid = report => keys(report,['version','target','rows']) && [1,2,3].includes(report.version)
  && keys(report.target,['field','value']) && targetValid(report.target)
  && Array.isArray(report.rows) && report.rows.length > 0 && report.rows.length <= 20
  && report.rows.every(row => text(row?.url,4096) && text(row?.title,512) && (report.version === 1
    ? keys(row,['url','title','saved']) && typeof row.saved === 'boolean'
    : (report.version === 2 ? keys(row,['url','title','outcome'])
      : keys(row,['url','title','outcome','ownership']) && ownershipValid(row.ownership)) && outcomes.includes(row.outcome)))
  && new Set(report.rows.map(row => row.url)).size === report.rows.length;
// Keep prior uncertainty across a later, interrupted review; never infer a save.
const unresolvedOutcomes = ['unconfirmed','conflict'];
export const reportOutcome = ({status,previousOutcome}) => {
  const current = status === 'saving' ? 'unconfirmed' : status;
  return ['saved','reported'].includes(current) ? 'saved'
    : unresolvedOutcomes.find(outcome => current === outcome || previousOutcome === outcome) ?? 'review';
};
export const makeRecoveryReport = view => ({version:3,target:{field:view.target.field,value:view.target.value},
  rows:view.rows.map(row=>({url:row.url,title:row.title,outcome:reportOutcome(row),
    ownership:Object.hasOwn(row,'reportOwnership') ? row.reportOwnership : recoveryOwnership(row.observed)}))});
export const encodeRecoveryReport = view => {
  const report=makeRecoveryReport(view);
  if (!valid(report)) throw new Error('Report cannot be saved.');
  let encoded=JSON.stringify(report);
  if (encoded.length > MAX_RECOVERY_REPORT_LENGTH) {
    // ponytail: keep the existing bounded report available if owner details do not fit.
    encoded=JSON.stringify({version:2,target:report.target,rows:report.rows.map(({url,title,outcome})=>({url,title,outcome}))});
  }
  if (encoded.length > MAX_RECOVERY_REPORT_LENGTH) throw new Error('Report is too large.');
  return encoded;
};
export const decodeRecoveryReport = encoded => {
  if (typeof encoded !== 'string' || encoded.length > MAX_RECOVERY_REPORT_LENGTH) throw new Error('Invalid recovery report.');
  const report=JSON.parse(encoded);
  if (!valid(report)) throw new Error('Invalid recovery report.');
  return report.version === 3 ? report : {version:3,target:report.target,rows:report.rows.map(row=>({
    url:row.url,title:row.title,outcome:report.version === 1 ? row.saved ? 'saved' : 'review' : row.outcome,ownership:null
  }))};
};
