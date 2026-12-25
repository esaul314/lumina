// @ts-check
// Pure session projections; RemoteControl owns the only in-memory draft list.
export const COMMENT_DRAFT_LIMIT = 32;
/** @typedef {{url:string,key?:string,saved?:string,draft:string,status:string,error:string,expanded:boolean,uncertain?:boolean,request?:unknown,saveRequest?:unknown,latest?:string,generation?:string,latestGeneration?:string}} CommentEntry */
/** @param {ReadonlyArray<CommentEntry>} entries @param {string} url */
export const findCommentEntry = (entries, url) => entries.find(entry => entry.url === url);
/** @param {CommentEntry} entry */
const protectedEntry = entry => entry.status === 'saving' || entry.uncertain || entry.latest !== undefined || Boolean(entry.error) && entry.saved !== undefined
  || entry.saved !== undefined && entry.draft !== entry.saved;
/** @param {ReadonlyArray<CommentEntry>} entries @param {string} url */
export const canRetainComment = (entries, url) => Boolean(findCommentEntry(entries, url))
  || entries.length < COMMENT_DRAFT_LIMIT || entries.some(entry => !protectedEntry(entry));
/** @param {unknown} value @returns {{key:string,comment:string,generation:string}} */
export const readCommentResult = value => {
  const row = /** @type {{key?:unknown,comment?:unknown,precondition?:unknown,generation?:unknown}} */ (value);
  if (!row || row.precondition !== 'exact-comment-v1' || typeof row.generation !== 'string' || !/^[a-f0-9]{64}$/.test(row.generation)) throw new Error('Comment server does not support safe saves. Reload after upgrade.');
  if (typeof row.key !== 'string' || !row.key || row.key.length > 8200 || typeof row.comment !== 'string'
    || row.comment.length > 2000 || row.comment.trim() !== row.comment) throw new Error('Invalid comment response.');
  return {key:row.key,comment:row.comment,generation:row.generation};
};
// The private response contains note entries only and is shown only after review.
/** @param {unknown} value @returns {Array<{key:string,note:string}>} */
export const readSavedNotesResponse = value => {
  /** @param {unknown} row */
  const record = row => Boolean(row && typeof row === 'object' && !Array.isArray(row));
  const root = /** @type {any} */ (value);
  if (!record(root) || !Object.hasOwn(root, 'format') || !Object.hasOwn(root, 'entries')
    || root.format !== 'lumina-private-photo-notes-v1' || !record(root.entries)
    || Object.keys(root).some(key => key !== 'format' && key !== 'entries')) {
    throw new Error('Saved notes are unavailable.');
  }
  const entries = Object.entries(root.entries);
  if (entries.some(([key, note]) => !/^(google|url):[\s\S]+$/.test(key)
    || typeof note !== 'string' || !note || note.length > 2000 || note.trim() !== note)) {
    throw new Error('Saved notes are unavailable.');
  }
  return entries.map(([key, note]) => ({ key, note: /** @type {string} */ (note) }));
};
/** @param {{status?:number,payload?:{latest?:unknown}}} error @param {string|undefined} key */
export const readCommentConflict = (error, key) => {
  if (error.status !== 409) return null;
  try {
    const result = readCommentResult(error.payload?.latest);
    return result.key === key ? result : null;
  } catch {
    return null;
  }
};

/** @typedef {{url:string,type:string,request?:unknown,result?:{key:string,comment:string,generation:string},draft?:string,error?:string,expanded?:boolean}} CommentAction */
/** @param {CommentEntry} entry @param {CommentAction} action @param {'request'|'saveRequest'} field */
const matchesRequest = (entry, action, field) =>
  entry[field] !== undefined && entry[field] === action.request;

/** @param {CommentEntry} entry @param {CommentAction} action @returns {CommentEntry} */
const resolveRead = (entry, action) => {
  const { result } = action;
  if (!matchesRequest(entry, action, 'request') || !result) return entry;
  if (entry.key && entry.key !== result.key) {
    return { ...entry, status: 'error', error: 'Comment identity changed. Reload before saving.' };
  }
  const dirty = entry.saved !== undefined && entry.draft !== entry.saved;
  const changed = result.comment !== entry.saved || result.generation !== entry.generation;
  return {
    ...entry, key: result.key, request: undefined, status: 'ready', error: '',
    ...(dirty
      ? { latest: changed ? result.comment : undefined, latestGeneration: changed ? result.generation : undefined }
      : { saved: result.comment, draft: result.comment, generation: result.generation, latest: undefined, latestGeneration: undefined })
  };
};

/** @param {CommentEntry} entry @param {CommentAction} action @returns {CommentEntry} */
const resolveSave = (entry, action) => {
  if (!matchesRequest(entry, action, 'saveRequest')) return entry;
  if (action.type === 'save-error') {
    return { ...entry, status: 'ready', saveRequest: undefined, uncertain: true, error: action.error ?? 'Comment not saved.' };
  }
  const { result } = action;
  if (!result || result.key !== entry.key) return entry;
  return action.type === 'conflict'
    ? { ...entry, status: 'ready', saveRequest: undefined, latest: result.comment, latestGeneration: result.generation, error: 'Saved state changed since review. Review the latest comment.' }
    : { ...entry, status: 'ready', saveRequest: undefined, saved: result.comment, generation: result.generation, latest: undefined, latestGeneration: undefined, uncertain: false, error: '',
      draft: entry.draft === action.draft ? result.comment : entry.draft };
};

// ponytail: ignored or stale actions return the original entry without mutation.
/** @type {Record<string, (entry:CommentEntry, action:CommentAction) => CommentEntry>} */
const commentTransitions = {
  read: (entry, action) => entry.status === 'saving' ? entry
    : { ...entry, request: action.request, status: 'loading', error: '' },
  loaded: resolveRead,
  'read-error': (entry, action) => matchesRequest(entry, action, 'request')
    ? { ...entry, status: 'error', error: action.error ?? 'Unable to load comment.' } : entry,
  edit: (entry, action) => entry.status !== 'saving' && typeof action.draft === 'string' && action.draft.length <= 2000
    ? { ...entry, draft: action.draft } : entry,
  // A deliberate recovery fills only an empty, confirmed draft; it never saves.
  'recover-draft': (entry, action) => entry.status === 'ready' && !entry.error && !entry.uncertain && entry.latest === undefined
    && entry.draft === '' && typeof entry.saved === 'string'
    && typeof action.draft === 'string' && action.draft.length > 0 && action.draft.length <= 2000
    && action.draft.trim() === action.draft ? { ...entry, draft: action.draft } : entry,
  expanded: (entry, action) => ({ ...entry, expanded: action.expanded === true }),
  cancel: entry => ({ ...entry, draft: entry.saved ?? '', status: 'loading', request: undefined, uncertain: false, error: '' }),
  reconcile: (entry, action) => entry.latest === undefined || !entry.latestGeneration ? entry : {
    ...entry, saved: entry.latest, generation: entry.latestGeneration, draft: action.draft === 'keep' ? entry.draft : entry.latest,
    latest: undefined, latestGeneration: undefined, uncertain: false, error: ''
  },
  saving: (entry, action) => ({ ...entry, status: 'saving', saveRequest: action.request, error: '' }),
  saved: resolveSave,
  conflict: resolveSave,
  'save-error': resolveSave
};

/** @param {ReadonlyArray<CommentEntry>} entries @param {CommentAction} action @returns {ReadonlyArray<CommentEntry>} */
export const updateCommentEntries = (entries, action) => {
  const previous = findCommentEntry(entries, action.url);
  if (!previous && (action.type !== 'read' || !canRetainComment(entries, action.url))) return entries;
  /** @type {CommentEntry} */
  const entry = previous ?? { url: action.url, draft: '', status: 'loading', error: '', expanded: false };
  const transition = Object.hasOwn(commentTransitions, action.type) ? commentTransitions[action.type] : undefined;
  const next = transition ? transition(entry, action) : entry;
  if (previous && next === entry) return entries;
  if (previous) return entries.map(row => row.url === action.url ? next : row);
  const evict = entries.length < COMMENT_DRAFT_LIMIT ? -1 : entries.findIndex(row => !protectedEntry(row));
  return [...entries.filter((_, index) => index !== evict), next];
};
