import { useEffect, useId, useState } from 'react';
import { getPhotoComment, setPhotoComment } from '../../api/luminaClient.js';
import { canRetainComment, findCommentEntry, readCommentResult, updateCommentEntries, COMMENT_DRAFT_LIMIT } from '../../state/photoComments.js';

const commentStatus = ({ blocked, saving, entry, loaded, conflict, dirty }) => {
  if (blocked) return `Comment draft limit ${COMMENT_DRAFT_LIMIT} reached. Return to a drafted image and save or cancel it.`;
  if (saving) return 'Saving comment…';
  if (entry?.status === 'loading') return loaded ? 'Refreshing comment…' : 'Loading comment…';
  if (entry?.status === 'error') return 'Unable to load comment';
  if (conflict) return 'Comment conflict · draft retained';
  if (entry?.error) return 'Comment save not confirmed';
  if (dirty) return 'Unsaved comment';
  return entry?.saved ? 'Comment saved' : '';
};

function PhotoCommentEditor({ url, session, paused = false }) {
  const id = useId();
  const [retry, setRetry] = useState(0);
  const [entries, setEntries] = session;
  const entry = findCommentEntry(entries, url);
  const blocked = !canRetainComment(entries, url);
  const update = action => setEntries(current => updateCommentEntries(current, {url,...action}));
  useEffect(() => {
    if (blocked || entry?.status === 'saving') return;
    let active = true;
    const request = Symbol('comment read');
    update({type:'read',request});
    getPhotoComment(url).then(readCommentResult).then(result => {
      if (active) update({type:'loaded',request,result});
    }).catch(error => { if (active) update({type:'read-error',request,error:error.message}); });
    return () => { active = false; };
  }, [url, retry, blocked]);

  const loaded = entry?.saved !== undefined;
  const saving = entry?.status === 'saving';
  const ready = entry?.status === 'ready';
  const dirty = loaded && entry.draft !== entry.saved;
  const conflict = entry?.latest !== undefined;
  const save = async comment => {
    if (paused) return;
    const request = Symbol('comment save'), draft = entry.draft;
    update({type:'saving',request});
    try {
      const result = readCommentResult(await setPhotoComment(url, comment, entry.saved));
      if (result.key !== entry.key) throw new Error('Comment identity changed. Reload before saving.');
      update({type:'saved',request,result,draft});
    } catch (error) {
      if (error.status === 409) {
        try { const result = readCommentResult(error.payload?.latest);
          if (result.key === entry.key) { update({type:'conflict',request,result}); return; }
        } catch { /* An invalid conflict response cannot authorize another write. */ }
      }
      update({type:'save-error',request,error:error.message});
    }
  };
  const status = [
    commentStatus({ blocked, saving, entry, loaded, conflict, dirty }),
    paused && 'Review the current photo before editing; any comment draft is kept.'
  ].filter(Boolean).join(' · ');
  return <section aria-label="Private photo comment">
    <details key={url} className="photo-comment-disclosure" open={Boolean(entry?.expanded)}
      onToggle={event => update({type:'expanded',expanded:event.currentTarget.open})}>
      <summary aria-expanded={Boolean(entry?.expanded)} aria-controls={`${id}-editor`}>
        {loaded ? (entry.saved ? 'View/edit comment' : 'Add comment') : 'Private comment'}
      </summary>
      <div id={`${id}-editor`}>
        <label htmlFor={id}>Private photo comment</label>
        <p id={`${id}-help`}>Plain text for local curation; not shown on the TV. Session drafts survive navigation, not reload or closing this admin. Cancel discards local edits and reloads latest; it cannot undo an uncertain successful write.</p>
        {loaded && !entry.saved && <small>No saved comment</small>}
        <textarea id={id} aria-describedby={`${id}-help ${id}-count`} maxLength={2000} rows={3}
          value={entry?.draft ?? ''} disabled={paused || !loaded || saving}
          onChange={event => update({type:'edit',draft:event.target.value})} />
        <div id={`${id}-count`}>{entry?.draft?.length ?? 0}/2000</div>
        <div className="photo-comment-actions">
          <button className="remote-btn" disabled={paused || !dirty || !ready || conflict} onClick={() => save(entry.draft)}>Save comment</button>
          <button className="remote-btn" disabled={paused || !loaded || !ready || conflict || (!entry.saved && !entry.draft)} onClick={() => save('')}>Clear comment</button>
          <button className="remote-btn" disabled={paused || (!dirty && !entry?.error) || saving || conflict} onClick={() => { update({type:'cancel'}); setRetry(value => value + 1); }}>Cancel edits</button>
          {entry?.status === 'error' && <button className="remote-btn" disabled={paused} onClick={() => setRetry(value => value + 1)}>Retry loading comment</button>}
        </div>
        {conflict && <div className="photo-comment-conflict">
          <p>Comment changed elsewhere. Your draft is unchanged. Latest saved text:</p>
          <pre aria-label="Latest saved comment">{entry.latest || 'No saved comment'}</pre>
          <button className="remote-btn" disabled={paused} onClick={() => update({type:'reconcile'})}>Use latest comment</button>
          <button className="remote-btn" disabled={paused} onClick={() => update({type:'reconcile',draft:'keep'})}>Keep my draft against latest</button>
          <small>Review your text, then save explicitly. A newer edit can conflict again.</small>
        </div>}
      </div>
    </details>
    <div role="status" aria-live="polite" className="photo-comment-status">{status}</div>
    {entry?.error && !conflict && <p role="alert">{entry.error}</p>}
  </section>;
}
export default PhotoCommentEditor;
