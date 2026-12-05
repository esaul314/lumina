import { useEffect, useRef, useState } from 'react';
import { getPhotoCuration, setPhotoCuration } from '../../api/luminaClient.js';
import { curationBusy, curationSavedValue, findCurationEntry, readCurationResult } from '../../state/permanentGallery.js';

const LIMIT = 20;
const selectionKey = items => JSON.stringify(items.map(({url}) => url));
// The existing curation session owns drafts; a batch must never consume them.
const hasPendingWork = (entries, url) => {
  const entry = findCurationEntry(entries, url);
  return Boolean(entry && (curationBusy(entry) || entry.error || entry.latest || entry.uncertain || entry.confirmation
    || Object.keys(entry.draft).length || entry.refreshPending || entry.occurrence?.dirty || entry.occurrence?.uncertain || entry.occurrence?.busy));
};
const validScore = score => score === 'null' || /^(?:[1-9]|10)$/.test(score);
const currentValue = (observation, field) => {
  const value = curationSavedValue(observation, field);
  return ({null:'unrated', unchanged:'mixed or unknown', true:'permanent', false:'not permanent'})[value] ?? value;
};
const validValue = (field, value) => field === 'rating' ? validScore(value) : ['true','false'].includes(value);
const confirmsValue = (current, expected, field, value) => current.editable && current.count === expected.count
  && current.expected.owners === expected.expected.owners && current.count > 0 && current.count <= LIMIT
  && current.occurrences.every(row => field === 'loved' ? row.membership === value
    : value === 'null' ? row.scoreState === 'unrated' : row.scoreState === 'scored' && row.savedScore === Number(value));

// One bounded review and one sequential pass; no batch store, background job or replay.
export default function BatchRating({items, session, active, onUpdated}) {
  const [entries, setEntries] = session;
  const [field, setField] = useState('rating');
  const [score, setScore] = useState('');
  const [membership, setMembership] = useState('');
  const value = field === 'rating' ? score : membership;
  const [view, setView] = useState(null);
  const entriesRef = useRef(entries), itemsRef = useRef(items), mounted = useRef(true), stop = useRef(false), busy = useRef(false);
  entriesRef.current = entries; itemsRef.current = items;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; stop.current = true; }; }, []);
  useEffect(() => { if (!active) stop.current = true; }, [active]);
  const update = value => { if (mounted.current) setView(value); };
  const changed = key => selectionKey(itemsRef.current) !== key;
  const invalidate = url => setEntries(current => current.map(entry => entry.url === url
    ? {...entry,settlement:(entry.settlement ?? 0) + 1} : entry));
  const review = async (remaining = false) => {
    if (busy.current || !items.length || items.length > LIMIT) return;
    if (remaining && (!['done','stopped'].includes(view?.phase) || !view.target || changed(view.key)
      || view.target.field !== field || view.target.value !== value)) return;
    busy.current = true; stop.current = false;
    const key = selectionKey(items), target = remaining ? view.target : undefined;
    const rows = remaining ? view.rows.map(row => ['saved','matching'].includes(row.status) ? {...row} : {...row,status:'waiting'})
      : items.map(({url,title}) => ({url,title,status:'waiting'}));
    update({phase:'reviewing',key,target,rows:[...rows]});
    try {
      for (const [index,row] of rows.entries()) {
        if (stop.current || changed(key) || !mounted.current) break;
        if (row.status !== 'waiting') continue;
        if (hasPendingWork(entriesRef.current,row.url)) rows[index] = {...row,status:'protected'};
        else {
          try {
            const observed = readCurationResult(await getPhotoCuration(row.url), row.url);
            const editable = observed.editable && observed.count > 0 && observed.count <= LIMIT;
            const matching = editable && target && confirmsValue(observed,observed,target.field,target.value);
            rows[index] = {...row, observed, status:matching ? 'matching' : editable ? 'ready' : 'unsupported'};
          } catch { rows[index] = {...row,status:'unavailable'}; }
        }
        update({phase:'reviewing',key,target,rows:[...rows]});
      }
      const stopped = stop.current || changed(key) || !mounted.current;
      update({phase:stopped ? 'stopped' : 'ready',key,target,rows:[...rows]});
    } finally { busy.current = false; }
  };
  const apply = async () => {
    if (busy.current || view?.phase !== 'ready' || changed(view.key) || !validValue(field,value)
      || view.target && (view.target.field !== field || view.target.value !== value)) return;
    const key=view.key, rows=view.rows.map(row=>({...row})), target={field,value};
    const patch = field === 'rating' ? {rating: value === 'null' ? null : Number(value)} : {loved: value === 'true'};
    if (!rows.some(row=>row.status==='ready')) return;
    busy.current=true;stop.current=false;update({phase:'applying',key,target,rows:[...rows]});
    let touched=false;
    try {
      for (const [index,row] of rows.entries()) {
        if (stop.current || changed(key) || !mounted.current) break;
        if (row.status !== 'ready') continue;
        if (hasPendingWork(entriesRef.current,row.url)) rows[index]={...row,status:'protected'};
        else {
          try {
            const result=readCurationResult(await setPhotoCuration(row.url,patch,row.observed.expected),row.url);
            touched=true;invalidate(row.url);
            if (!confirmsValue(result,row.observed,field,value)) throw new Error('Save not confirmed.');
            rows[index]={...row,status:'saved'};
          } catch (error) {
            let conflict = false;
            if (error.status === 409) {
              try { readCurationResult(error.payload?.latest, row.url); conflict = true; } catch { /* An invalid conflict cannot confirm the result. */ }
            }
            if (conflict) rows[index]={...row,status:'conflict'};
            else {rows[index]={...row,status:'unconfirmed'};touched=true;invalidate(row.url);stop.current=true;}
          }
        }
        update({phase:'applying',key,target,rows:[...rows]});
      }
      update({phase:'done',key,target,rows:[...rows]});
      if (mounted.current && touched) onUpdated();
    } finally { busy.current=false; }
  };
  const running = view?.phase === 'reviewing' || view?.phase === 'applying';
  const ready = view?.phase === 'ready' && !changed(view.key)
    && (!view.target || view.target.field === field && view.target.value === value);
  const canReviewRemaining = ['done','stopped'].includes(view?.phase) && view.target && !changed(view.key) && view.target.field === field && view.target.value === value
    && view.rows.some(row => !['saved','matching'].includes(row.status));
  return <details className="gallery-batch-rating" onToggle={event => { if (!event.currentTarget.open) stop.current = true; }}>
    <summary onClick={event => { if (event.currentTarget.parentElement.open) stop.current = true; }}>Curate selected local images</summary>
    <p>Review up to {LIMIT} selected images before applying one change. Each save updates every matching local copy; Google and mixed owners stay read-only. Score 1 bans playback. Removing permanent membership does not delete photos or ratings.</p>
    <p>Changes are separate, not atomic. Stop or leaving this review prevents further requests after the current one. An in-flight save may finish; closing Gallery discards this report. Re-review unconfirmed saves before retrying.</p>
    <label>Field <select aria-label="Batch field" value={field} disabled={running} onChange={event=>{setField(event.target.value);setView(null);}}>
      <option value="rating">Score</option><option value="loved">Permanent membership</option>
    </select></label>
    {field === 'rating' ? <label>New score <select aria-label="Batch score" value={score} disabled={running} onChange={event=>setScore(event.target.value)}>
      <option value="">Choose a score</option><option value="null">Unrated</option>
      {Array.from({length:10},(_,index)=><option key={index+1} value={String(index+1)}>{index+1}{index===0?' · ban':''}</option>)}
    </select></label> : <label>Permanent membership <select aria-label="Batch membership" value={membership} disabled={running} onChange={event=>setMembership(event.target.value)}>
      <option value="">Choose membership</option><option value="true">Permanent</option><option value="false">Not permanent</option>
    </select></label>}
    <button type="button" disabled={running || !items.length || items.length > LIMIT} onClick={()=>review()}>{field === 'rating' ? 'Review selected ratings' : 'Review selected membership'}</button>
    {items.length > LIMIT && <p role="alert">Select at most {LIMIT} images for one review.</p>}
    {view && <>
      <p role="status">{view.phase === 'reviewing' ? 'Reviewing saved curation…' : view.phase === 'applying' ? 'Applying reviewed changes…'
        : view.phase === 'stopped' ? view.target ? 'Review stopped; earlier batch results remain. No changes were made by this review.' : 'Review stopped; no changes were made.' : view.phase === 'done' ? 'Batch stopped or finished. Review each result below.'
          : changed(view.key) ? 'Selection changed. Review again before applying.' : 'Review the results below before applying.'}</p>
      <ol>{view.rows.map(row=><li key={row.url}>{row.title} · {row.status === 'ready'
        ? view.phase === 'done' ? 'Not attempted' : `Ready · ${row.observed.count} local copies · current ${currentValue(row.observed,field)}`
        : ({waiting:'Not attempted',protected:'Skipped · curation draft or save in progress',unsupported:'Skipped · not safely editable or over 20 copies',unavailable:'Review unavailable',saved:'Saved',matching:'Matched when reviewed · not retried',conflict:'Conflict · not saved',unconfirmed:'Unconfirmed · review before retrying'}[row.status] ?? row.status)}</li>)}</ol>
      {canReviewRemaining && <button type="button" onClick={()=>review(true)}>Review remaining items</button>}
      {running ? <button type="button" onClick={()=>{stop.current=true;}}>Stop after current request</button>
        : <button type="button" disabled={!ready || !validValue(field,value) || !view.rows.some(row=>row.status==='ready')} onClick={apply}>{field === 'rating' ? 'Apply reviewed score' : 'Apply reviewed membership'}</button>}
    </>}
  </details>;
}
