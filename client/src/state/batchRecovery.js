// A report is an opt-in same-tab hint, not an identity or write authorization.
export const recoveryKey = 'lumina.batchRecovery.v1';
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === expected.sort().join(',');
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const targetValid = ({field,value}) => typeof value === 'string' && (field === 'rating' ? value === 'null' || /^(?:[1-9]|10)$/.test(value)
  : field === 'loved' && ['true','false'].includes(value));
const valid = report => keys(report,['version','target','rows']) && report.version === 1
  && keys(report.target,['field','value']) && targetValid(report.target)
  && Array.isArray(report.rows) && report.rows.length > 0 && report.rows.length <= 20
  && report.rows.every(row => keys(row,['url','title','saved']) && text(row.url,4096) && text(row.title,512) && typeof row.saved === 'boolean')
  && new Set(report.rows.map(row => row.url)).size === report.rows.length;
export const makeRecoveryReport = view => ({version:1,target:{field:view.target.field,value:view.target.value},
  rows:view.rows.map(({url,title,status})=>({url,title,saved:status === 'saved' || status === 'reported'}))});
export const encodeRecoveryReport = view => {
  const report=makeRecoveryReport(view);
  if (!valid(report)) throw new Error('Report cannot be saved.');
  const encoded=JSON.stringify(report);
  if (encoded.length > 65536) throw new Error('Report is too large.');
  return encoded;
};
export const decodeRecoveryReport = encoded => {
  if (typeof encoded !== 'string' || encoded.length > 65536) throw new Error('Invalid recovery report.');
  const report=JSON.parse(encoded);
  if (!valid(report)) throw new Error('Invalid recovery report.');
  return report;
};
