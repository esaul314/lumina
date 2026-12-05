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
const currentScore = observation => {
  const score = curationSavedValue(observation, 'rating');
  return score === 'null' ? 'unrated' : score === 'unchanged' ? 'mixed or unknown' : score;
};
const confirmsScore = (current, expected, score) => current.editable && current.count === expected.count
  && current.expected.owners === expected.expected.owners && current.count > 0 && current.count <= 20
  && current.occurrences.every(row => score === 'null' ? row.scoreState === 'unrated'
    : row.scoreState === 'scored' && row.savedScore === Number(score));

// One bounded review and one sequential pass; no batch store, background job or replay.
export default function BatchRating({items, session, active, onUpdated}) {
  const [entries, setEntries] = session;
  const [score, setScore] = useState('');
  const [view, setView] = useState(null);
  const entriesRef = useRef(entries), itemsRef = useRef(items), mounted = useRef(true), stop = useRef(false), busy = useRef(false);
  entriesRef.current = entries; itemsRef.current = items;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; stop.current = true; }; }, []);
  useEffect(() => { if (!active) stop.current = true; }, [active]);
  const update = value => { if (mounted.current) setView(value); };
  const changed = key => selectionKey(itemsRef.current) !== key;
  const invalidate = url => setEntries(current => current.map(entry => entry.url === url
    ? {...entry,settlement:(entry.settlement ?? 0) + 1} : entry));
  const review = async () => {
    if (busy.current || !items.length || items.length > LIMIT) return;
    busy.current = true; stop.current = false;
    const key = selectionKey(items), rows = items.map(({url,title}) => ({url,title,status:'waiting'}));
    update({phase:'reviewing',key,rows:[...rows]});
    try {
      for (const [index,row] of rows.entries()) {
        if (stop.current || changed(key) || !mounted.current) break;
        if (hasPendingWork(entriesRef.current,row.url)) rows[index] = {...row,status:'protected'};
        else {
          try {
            const observed = readCurationResult(await getPhotoCuration(row.url), row.url);
            rows[index] = {...row, observed, status:observed.editable && observed.count > 0 && observed.count <= 20 ? 'ready' : 'unsupported'};
          } catch { rows[index] = {...row,status:'unavailable'}; }
        }
        update({phase:'reviewing',key,rows:[...rows]});
      }
      const stopped = stop.current || changed(key) || !mounted.current;
      update({phase:stopped ? 'stopped' : 'ready',key,rows:[...rows]});
    } finally { busy.current = false; }
  };
  const apply = async () => {
    if (busy.current || view?.phase !== 'ready' || changed(view.key) || !validScore(score)) return;
    const key=view.key, rows=view.rows.map(row=>({...row})), rating=score === 'null' ? null : Number(score);
    if (!rows.some(row=>row.status==='ready')) return;
    busy.current=true;stop.current=false;update({phase:'applying',key,rows:[...rows]});
    let touched=false;
    try {
      for (const [index,row] of rows.entries()) {
        if (stop.current || changed(key) || !mounted.current) break;
        if (row.status !== 'ready') continue;
        if (hasPendingWork(entriesRef.current,row.url)) rows[index]={...row,status:'protected'};
        else {
          try {
            const result=readCurationResult(await setPhotoCuration(row.url,{rating},row.observed.expected),row.url);
            touched=true;invalidate(row.url);
            if (!confirmsScore(result,row.observed,score)) throw new Error('Save not confirmed.');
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
        update({phase:'applying',key,rows:[...rows]});
      }
      update({phase:'done',key,rows:[...rows]});
      if (mounted.current && touched) onUpdated();
    } finally { busy.current=false; }
  };
  const running = view?.phase === 'reviewing' || view?.phase === 'applying';
  const ready = view?.phase === 'ready' && !changed(view.key);
  return <details className="gallery-batch-rating" onToggle={event => { if (!event.currentTarget.open) stop.current = true; }}>
    <summary onClick={event => { if (event.currentTarget.parentElement.open) stop.current = true; }}>Rate selected local images</summary>
    <p>Review up to {LIMIT} selected images before applying one score. Each save updates every matching local copy; Google and mixed owners stay read-only. Score 1 bans playback.</p>
    <p>Changes are separate, not atomic. Stop or leaving this review prevents further requests after the current one. An in-flight save may finish; closing Gallery discards this report. Re-review unconfirmed saves before retrying.</p>
    <label>New score <select aria-label="Batch score" value={score} disabled={running} onChange={event=>setScore(event.target.value)}>
      <option value="">Choose a score</option><option value="null">Unrated</option>
      {Array.from({length:10},(_,index)=><option key={index+1} value={String(index+1)}>{index+1}{index===0?' · ban':''}</option>)}
    </select></label>
    <button type="button" disabled={running || !items.length || items.length > LIMIT} onClick={review}>Review selected ratings</button>
    {items.length > LIMIT && <p role="alert">Select at most {LIMIT} images for one review.</p>}
    {view && <>
      <p role="status">{view.phase === 'reviewing' ? 'Reviewing saved curation…' : view.phase === 'applying' ? 'Applying reviewed scores…'
        : view.phase === 'stopped' ? 'Review stopped; no scores were changed.' : view.phase === 'done' ? 'Batch stopped or finished. Review each result below.'
          : changed(view.key) ? 'Selection changed. Review again before applying.' : 'Review the results below before applying.'}</p>
      <ol>{view.rows.map(row=><li key={row.url}>{row.title} · {row.status === 'ready'
        ? view.phase === 'done' ? 'Not attempted' : `Ready · ${row.observed.count} local copies · current ${currentScore(row.observed)}`
        : ({waiting:'Not attempted',protected:'Skipped · curation draft or save in progress',unsupported:'Skipped · not safely editable or over 20 copies',unavailable:'Review unavailable',saved:'Saved',conflict:'Conflict · not saved',unconfirmed:'Unconfirmed · review before retrying'}[row.status] ?? row.status)}</li>)}</ol>
      {running ? <button type="button" onClick={()=>{stop.current=true;}}>Stop after current request</button>
        : <button type="button" disabled={!ready || !validScore(score) || !view.rows.some(row=>row.status==='ready')} onClick={apply}>Apply reviewed score</button>}
    </>}
  </details>;
}
