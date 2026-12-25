import { useEffect, useLayoutEffect, useId, useRef, useState } from 'react';
import { getPhotoComment, readSavedPhotoNotes, setPhotoComment } from '../../api/luminaClient.js';
import { canRetainComment, findCommentEntry, readCommentConflict, readCommentResult, readSavedNotesResponse, updateCommentEntries, COMMENT_DRAFT_LIMIT } from '../../state/photoComments.js';

const commentStatus = ({ blocked, saving, entry, loaded, conflict, dirty }) => {
  if (blocked) return `Comment draft limit ${COMMENT_DRAFT_LIMIT} reached. Return to a drafted image and save or cancel it.`;
  if (saving) return 'Saving comment…';
  if (entry?.status === 'loading') return loaded ? 'Refreshing comment…' : 'Loading comment…';
  if (entry?.status === 'error') return 'Unable to load comment';
  if (conflict) return 'Comment conflict · draft retained';
  if (entry?.error || entry?.uncertain && !dirty) return 'Comment save not confirmed';
  if (dirty) return 'Unsaved comment';
  return entry?.saved ? 'Comment saved' : '';
};

// Review is ephemeral: private notes are loaded only after a click.
function SavedNoteReview({ entry, onUse }) {
  const id = useId();
  const [review, setReview] = useState({ status: 'idle', notes: [] });
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false), [selected, setSelected] = useState(null);
  const pending = useRef(null);
  useEffect(() => () => { const request = pending.current; pending.current = null; request?.abort(); }, []);
  const clear = () => {
    const request = pending.current; pending.current = null; request?.abort();
    setReview({ status: 'idle', notes: [] }); setQuery(''); setSelected(null);
  };
  const load = async () => {
    if (pending.current) return;
    const request = new AbortController(); pending.current = request;
    setReview({ status: 'loading', notes: [] });
    const timeout = setTimeout(() => request.abort(), 15000);
    try {
      const notes = readSavedNotesResponse(await readSavedPhotoNotes({ signal: request.signal }));
      if (pending.current !== request) return;
      if (request.signal.aborted) throw new Error('Saved notes unavailable.');
      setReview({ status: 'ready', notes });
    } catch {
      request.abort();
      if (pending.current === request) setReview({ status: 'error', notes: [] });
    } finally {
      clearTimeout(timeout);
      if (pending.current === request) pending.current = null;
    }
  };
  const matches = review.status === 'ready' ? review.notes.filter(({ key, note }) =>
    `${key}\n${note}`.toLowerCase().includes(query.trim().toLowerCase())) : [];
  const canUse = entry?.status === 'ready' && !entry.error && !entry.uncertain && entry.latest === undefined
    && entry.draft === '' && typeof entry.saved === 'string';
  return <div className="saved-note-review">
    <button type="button" className="remote-btn" aria-expanded={expanded} onClick={() => { if (expanded) clear(); setExpanded(!expanded); }}>Find a saved note</button>
    {expanded && <div>
      <p>Loading shows private note keys and text in this browser. Keys may contain private links. A matching key does not prove it is the same photo. Copying fills only an empty draft; review it and save explicitly. The original note is not moved or deleted.</p>
      <button type="button" className="remote-btn" disabled={review.status === 'loading'} onClick={load}>Load saved notes</button>
      {review.status === 'loading' && <p aria-live="polite">Loading saved notes…</p>}
      {review.status === 'error' && <p role="alert">Saved notes could not be loaded. Try again.</p>}
      {review.status === 'ready' && <div>
        <label htmlFor={`${id}-search`}>Search saved notes</label>
        <input id={`${id}-search`} type="search" maxLength={512} value={query} onChange={event => setQuery(event.target.value)} />
        <p>{matches.length ? `Showing ${Math.min(matches.length, 50)} of ${matches.length} matches.` : 'No saved notes match.'} Search stays in this browser. Summaries are shortened; keys longer than 8,200 characters are shortened too.</p>
        {matches.slice(0, 50).map(({ key, note }) => <div className="saved-note-result" key={key}>
          <button type="button" className="remote-btn" aria-expanded={selected === key} onClick={() => setSelected(selected === key ? null : key)}>{key.length > 160 ? `${key.slice(0, 160)}…` : key}</button>
          {selected === key && <div>
            <pre aria-label="Saved note key">{key.length > 8200 ? `${key.slice(0, 8200)}…` : key}</pre>
            <pre aria-label="Saved note text">{note}</pre>
            <button type="button" className="remote-btn" disabled={!canUse} onClick={() => onUse(note)}>Use as draft</button>
          </div>}
        </div>)}
        {matches.length > 50 && <p>Refine your search to see other matches.</p>}
        {!canUse && <small>To use a note, finish any conflict or unconfirmed save and leave the draft for this photo empty.</small>}
      </div>}
    </div>}
  </div>;
}

function PhotoCommentEditor({ url, session, paused = false }) {
  const id = useId();
  const disclosure = useRef(/** @type {HTMLDetailsElement | null} */ (null));
  const [retry, setRetry] = useState(0);
  const [entries, setEntries] = session;
  const entry = findCommentEntry(entries, url);
  const blocked = !canRetainComment(entries, url);
  const update = action => setEntries(current => updateCommentEntries(current, {url,...action}));
  // Reset an untracked disclosure in place, preserving its focused summary.
  // Start a clean reopen's read before its controls can become interactive.
  useLayoutEffect(() => {
    if (!blocked && disclosure.current?.open && !entry?.expanded) disclosure.current.open = false;
    if (blocked || entry?.status === 'saving') return;
    let active = true;
    const signal = AbortSignal.timeout(15_000);
    const request = Symbol('comment read');
    update({type:'read',request});
    getPhotoComment(url, { signal }).then(value => {
      if (signal.aborted) throw signal.reason;
      return readCommentResult(value);
    }).then(result => {
      if (active) update({type:'loaded',request,result});
    }).catch(error => { if (active) update({type:'read-error',request,error:error.message}); });
    return () => { active = false; };
  }, [url, retry, blocked]);

  const loaded = entry?.saved !== undefined;
  const saving = entry?.status === 'saving';
  const ready = entry?.status === 'ready';
  const dirty = loaded && entry.draft !== entry.saved;
  const conflict = entry?.latest !== undefined;
  const editable = !paused && Boolean(entry?.expanded);
  const canSave = editable && ready && !conflict;
  /** @param {boolean} expanded */
  const toggle = expanded => {
    if (expanded && !entry?.expanded && loaded && !dirty && !conflict && !entry?.uncertain && !entry?.error && !saving && !blocked) setRetry(value => value + 1);
    update({type:'expanded',expanded});
  };
  const uncertaintyDescription = entry?.uncertain ? `${id}-uncertain` : undefined;
  const save = async comment => {
    if (!canSave) return;
    const request = Symbol('comment save'), draft = entry.draft;
    update({type:'saving',request});
    try {
      const result = readCommentResult(await setPhotoComment(url, comment, entry.saved, entry.generation));
      if (result.key !== entry.key) throw new Error('Comment identity changed. Reload before saving.');
      update({type:'saved',request,result,draft});
    } catch (error) {
      const latest = readCommentConflict(error, entry.key);
      update(latest
        ? { type: 'conflict', request, result: latest }
        : { type: 'save-error', request, error: error.message });
    }
  };
  const status = [
    commentStatus({ blocked, saving, entry, loaded, conflict, dirty }),
    paused && 'Review the current photo before editing; any comment draft is kept.'
  ].filter(Boolean).join(' · ');
  return <section aria-label="Private photo comment">
    <details key={url} ref={disclosure} className="photo-comment-disclosure" open={Boolean(entry?.expanded)}
      onToggle={event => toggle(event.currentTarget.open)}>
      <summary aria-expanded={Boolean(entry?.expanded)} aria-controls={`${id}-editor`} onClick={event => {
        if (!blocked) { event.preventDefault(); toggle(!event.currentTarget.closest('details')?.open); }
      }}>
        {loaded ? (entry.saved ? 'View/edit comment' : 'Add comment') : 'Private comment'}
      </summary>
      <div id={`${id}-editor`}>
        <label htmlFor={id}>Private photo comment</label>
        <p id={`${id}-help`}>Plain text for local curation; not shown on the TV. Drafts survive Remote tabs, not reload or switching to TV View. Your browser may warn before reload; it does not save drafts. Cancel discards local edits and reloads latest; it cannot undo an uncertain successful write. A comment alone may not protect a photo from routine cleanup. Mark it Permanent where available to protect against age and size cleanup. If the photo is removed, try Find a saved note from another photo.</p>
        {loaded && !entry.saved && <small>No saved comment</small>}
        <textarea id={id} aria-describedby={`${id}-help ${id}-count`} maxLength={2000} rows={3}
          value={entry?.draft ?? ''} disabled={!editable || !loaded || saving || entry?.status === 'loading' && !dirty}
          onChange={event => update({type:'edit',draft:event.target.value})} />
        <div id={`${id}-count`}>{entry?.draft?.length ?? 0}/2000</div>
        <div className="photo-comment-actions">
          <button aria-describedby={uncertaintyDescription} className="remote-btn" disabled={!canSave || !dirty} onClick={() => save(entry.draft)}>Save comment</button>
          <button aria-describedby={uncertaintyDescription} className="remote-btn" disabled={!canSave || !loaded || (!entry.saved && !entry.draft)} onClick={() => save('')}>Clear comment</button>
          <button aria-describedby={uncertaintyDescription} className="remote-btn" disabled={!editable || (!dirty && !entry?.error && !entry?.uncertain) || saving || conflict} onClick={() => { update({type:'cancel'}); setRetry(value => value + 1); }}>Cancel edits</button>
          {entry?.status === 'error' && <button aria-describedby={uncertaintyDescription} className="remote-btn" disabled={!editable} onClick={() => setRetry(value => value + 1)}>Retry loading comment</button>}
        </div>
        {editable && <SavedNoteReview entry={entry} onUse={draft => update({type:'recover-draft',draft})} />}
        {conflict && <div className="photo-comment-conflict">
          <p>Saved state changed since your review. Your draft is unchanged. Latest saved text:</p>
          <pre aria-label="Latest saved comment">{entry.latest || 'No saved comment'}</pre>
          <button className="remote-btn" disabled={!editable} onClick={() => update({type:'reconcile'})}>Use latest comment</button>
          <button className="remote-btn" disabled={!editable} onClick={() => update({type:'reconcile',draft:'keep'})}>Keep my draft against latest</button>
          <small>Review your text, then save explicitly. A newer edit can conflict again.</small>
        </div>}
      </div>
    </details>
    <div role="status" aria-live="polite" className="photo-comment-status">{status}</div>
    {entry?.error && !conflict && <p role="alert">{entry.error}</p>}
    {entry?.uncertain && <p id={`${id}-uncertain`}>A previous save may already have applied. Review before retrying or cancelling.</p>}
  </section>;
}
export default PhotoCommentEditor;
