// @ts-check
// Pure session projections; RemoteControl owns the only in-memory draft list.
export const COMMENT_DRAFT_LIMIT = 32;
/** @typedef {{url:string,key?:string,saved?:string,draft:string,status:string,error:string,expanded:boolean,request?:unknown,saveRequest?:unknown,latest?:string}} CommentEntry */
/** @param {ReadonlyArray<CommentEntry>} entries @param {string} url */
export const findCommentEntry = (entries, url) => entries.find(entry => entry.url === url);
/** @param {CommentEntry} entry */
const protectedEntry = entry => entry.status === 'saving' || entry.latest !== undefined || Boolean(entry.error) && entry.saved !== undefined
  || entry.saved !== undefined && entry.draft !== entry.saved;
/** @param {ReadonlyArray<CommentEntry>} entries @param {string} url */
export const canRetainComment = (entries, url) => Boolean(findCommentEntry(entries, url))
  || entries.length < COMMENT_DRAFT_LIMIT || entries.some(entry => !protectedEntry(entry));
/** @param {unknown} value @returns {{key:string,comment:string}} */
export const readCommentResult = value => {
  const row = /** @type {{key?:unknown,comment?:unknown,precondition?:unknown}} */ (value);
  if (!row || row.precondition !== 'exact-comment-v1') throw new Error('Comment server does not support safe saves. Reload after upgrade.');
  if (typeof row.key !== 'string' || !row.key || row.key.length > 8200 || typeof row.comment !== 'string'
    || row.comment.length > 2000 || row.comment.trim() !== row.comment) throw new Error('Invalid comment response.');
  return {key:row.key,comment:row.comment};
};
/** @typedef {{url:string,type:string,request?:unknown,result?:{key:string,comment:string},draft?:string,error?:string,expanded?:boolean}} CommentAction */
/** @param {ReadonlyArray<CommentEntry>} entries @param {CommentAction} action @returns {ReadonlyArray<CommentEntry>} */
export const updateCommentEntries = (entries, action) => {
  const previous = findCommentEntry(entries, action.url);
  if (!previous && (action.type !== 'read' || !canRetainComment(entries, action.url))) return entries;
  /** @type {CommentEntry} */
  const entry = previous ?? {url:action.url,draft:'',status:'loading',error:'',expanded:false};
  /** @type {CommentEntry} */
  let next = entry;
  const result = action.result;
  if (action.type === 'read' && entry.status !== 'saving') next = {...entry,request:action.request,status:'loading',error:''};
  if (action.type === 'loaded' && entry.request !== undefined && entry.request === action.request && result) {
    const dirty = entry.saved !== undefined && entry.draft !== entry.saved;
    if (entry.key && entry.key !== result.key) next = {...entry,status:'error',error:'Comment identity changed. Reload before saving.'};
    else next = {...entry,key:result.key,request:undefined,status:'ready',error:'', ...(dirty
      ? {latest:result.comment === entry.saved ? undefined : result.comment}
      : {saved:result.comment,draft:result.comment,latest:undefined})};
  }
  if (action.type === 'read-error' && entry.request !== undefined && entry.request === action.request) next = {...entry,status:'error',error:action.error ?? 'Unable to load comment.'};
  if (action.type === 'edit' && entry.status !== 'saving' && typeof action.draft === 'string' && action.draft.length <= 2000) next = {...entry,draft:action.draft};
  if (action.type === 'expanded') next = {...entry,expanded:action.expanded === true};
  if (action.type === 'cancel') next = {...entry,draft:entry.saved ?? '',status:'loading',request:undefined,error:''};
  if (action.type === 'reconcile' && entry.latest !== undefined) next = {...entry,saved:entry.latest,
    draft:action.draft === 'keep' ? entry.draft : entry.latest,latest:undefined,error:''};
  if (action.type === 'saving') next = {...entry,status:'saving',saveRequest:action.request,error:''};
  if (['saved','conflict','save-error'].includes(action.type) && entry.saveRequest !== undefined && entry.saveRequest === action.request) {
    if (action.type === 'save-error') next = {...entry,status:'ready',saveRequest:undefined,error:action.error ?? 'Comment not saved.'};
    else if (result && result.key === entry.key) next = action.type === 'conflict'
      ? {...entry,status:'ready',saveRequest:undefined,latest:result.comment,error:'Comment changed elsewhere. Review the latest saved text.'}
      : {...entry,status:'ready',saveRequest:undefined,saved:result.comment,latest:undefined,error:'',draft:entry.draft === action.draft ? result.comment : entry.draft};
  }
  if (next === entry && previous) return entries;
  const retained = previous ? entries : entries.filter((_, index) => entries.length < COMMENT_DRAFT_LIMIT
    || index !== entries.findIndex(row => !protectedEntry(row)));
  return previous ? retained.map(row => row.url === action.url ? next : row) : [...retained,next];
};
