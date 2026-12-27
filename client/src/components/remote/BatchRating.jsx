import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { getPhotoCuration, setPhotoCuration } from '../../api/luminaClient.js';
import { decodeRecoveryReport, encodeRecoveryReport, formatUndoResults, MAX_RECOVERY_REPORT_LENGTH, recoveryKey, reportOutcome, recoveryOwnership, sameRecoveryOwnership } from '../../state/batchRecovery.js';
import { curationBusy, curationSavedValue, findCurationEntry, galleryObservationSourceLabel, readCurationResult } from '../../state/permanentGallery.js';

const LIMIT = 20;
const ALIAS_WARNING='For local changes, Lumina may miss a matching Google Photos source address. If unsure, leave those images unchanged.';
const alreadyAccountedFor = status => ['saved','matching','reported'].includes(status);
const previousOutcomeLabels = {unconfirmed:'Previous save unconfirmed · review before retrying',
  conflict:'Previous attempt conflicted · review before retrying'};
const reportWarning = report => report.rows.some(row => !row.ownership)
  ? ' Some items have no earlier source observation to compare; check them before applying.' : '';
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
const patchForValue = (field, value) => field === 'rating' ? {rating:value === 'null' ? null : Number(value)} : {loved:value === 'true'};
const confirmsOccurrence = (row, field, value) => {
  if (field === 'loved') return row.membership === value;
  return value === 'null' ? row.scoreState === 'unrated'
    : row.scoreState === 'scored' && row.savedScore === Number(value);
};
const confirmsValue = (current, expected, field, value) => current.editable && current.owner === expected.owner
  && current.count === expected.count && current.expected.owners === expected.expected.owners
  && current.count > 0 && current.count <= LIMIT && current.occurrences.every(row => confirmsOccurrence(row,field,value));

const phaseLabels = {
  reviewing:'Reviewing saved curation…', applying:'Applying reviewed changes…', undoing:'Restoring confirmed edits…',
  done:'Batch stopped or finished. Review each result below.'
};
const batchMessage = (view, selectionChanged) => {
  if (view.reviewStale) return 'Saved curation changed during review. Review the selection again before applying.';
  if (view.undoAttempted && view.phase === 'done') return 'Undo stopped or finished. Review each result below.';
  if (view.phase === 'stopped') return view.target
    ? 'Review stopped; earlier batch results remain. No changes were made by this review.'
    : 'Review stopped; no changes were made.';
  return phaseLabels[view.phase] ?? (selectionChanged
    ? 'Selection changed. Review again before applying.' : 'Review the results below before applying.');
};
const rowLabels = {
  waiting:'Not attempted', saving:'Saving…', protected:'Skipped · curation draft or save in progress',
  unsupported:'Skipped · not safely editable or over 20 copies', unavailable:'Review unavailable',
  saved:'Saved', reported:'Previously reported saved · Saved outcome not rechecked',
  matching:'Matched when reviewed · not retried', conflict:'Conflict · not saved',
  unconfirmed:'Unconfirmed · review before retrying',
  'source-changed':'Source observation changed · select again in Gallery before editing'
};
const undoLabels = {restoring:'Restoring…', restored:'Restored', protected:'Not restored · draft or save in progress',
  conflict:'Not restored · state changed or could not be confirmed', unconfirmed:'Restore unconfirmed · it may have applied', waiting:'Not restored · not attempted'};
const readyRowLabel = (row, phase, field) => {
  if (phase === 'done') return 'Not attempted in this apply pass';
  const owner = row.observed.owner === 'google' ? 'Google cache' : `${row.observed.count} local copies`;
  return `Ready · ${owner} · current ${currentValue(row.observed,field)}`;
};
const batchRowLabel = (row, phase, field) => {
  if (row.status === 'needs-review') return previousOutcomeLabels[row.previousOutcome] ?? 'Not confirmed saved · review required';
  if (row.status === 'conflict' && row.previousOutcome === 'unconfirmed') return 'This attempt conflicted · an earlier save may have applied';
  const label = row.status === 'ready' ? readyRowLabel(row,phase,field) : rowLabels[row.status] ?? row.status;
  return row.previousOutcome === 'unconfirmed' && !['saved','reported'].includes(row.status)
    ? `${label} · earlier save unconfirmed` : label;
};
// These captions describe bounded observations, never a durable identity.
/** @typedef {{url:string,title:string,status:string,sourceLabel?:string,sourceScopeId?:string|null,
 * observed?:{editable:boolean,count:number,owner?:string,occurrences:{pool:string}[]},undoBefore?:string,
 * undoStatus?:'restoring'|'restored'|'protected'|'conflict'|'unconfirmed'|'waiting'}} BatchDisplayRow */
/** @param {string} value */
const visibleSource = value => JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4,'0')}`);
/** @param {import('../../state/permanentGallery.js').GalleryObservation} item */
const selectionSourceLabel = item => ['permanent','all-saved'].includes(item.observedScopeId ?? '') && !item.observedViewScopeId
  ? 'Source not identified' : galleryObservationSourceLabel(item) || 'Source not identified';
/** @param {BatchDisplayRow} row */
const reviewedTarget = row => {
  const observed = row.observed;
  if (['waiting','needs-review','protected','unavailable'].includes(row.status)
    || !observed?.editable || !observed.count || observed.count > LIMIT) return null;
  return {google:observed.owner === 'google',pools:observed.occurrences.map(({pool}) => pool)};
};
/** @param {import('../../state/permanentGallery.js').GalleryObservation} item */
const batchSelectionRow = item => ({url:item.url,title:item.title,sourceLabel:selectionSourceLabel(item),sourceScopeId:item.observedScopeId ?? null,status:'waiting'});
const replaceRow = (rows, index, next) => rows.map((row, position) => position === index ? next : row);
const downloadFile = (contents, name, type) => {
  const url=URL.createObjectURL(new Blob([contents],{type}));
  try { Object.assign(document.createElement('a'),{href:url,download:name}).click(); }
  finally { setTimeout(()=>URL.revokeObjectURL(url),1000); }
};
const isConfirmedConflict = (error, url) => {
  if (error.status !== 409) return false;
  try { readCurationResult(error.payload?.latest, url); return true; }
  catch { return false; }
};

// Ordered effects allow Stop to prevent later requests; no background job or replay.
export default function BatchRating({items: selection, session, active, onUpdated}) {
  const aliasWarningId=useId();
  const [recovered,setRecovered] = useState(null);
  const [storageNotice,setStorageNotice] = useState('');
  const items = recovered ?? selection;
  const [entries, setEntries] = session;
  const [field, setField] = useState('rating');
  const [score, setScore] = useState('');
  const [membership, setMembership] = useState('');
  const value = field === 'rating' ? score : membership;
  const [view, setView] = useState(null);
  const viewRef = useRef(null), entriesRef = useRef(entries), itemsRef = useRef(items), mounted = useRef(true), stop = useRef(false), busy = useRef(false), fileRead = useRef(0);
  entriesRef.current = entries; itemsRef.current = items;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; stop.current = true; }; }, []);
  useLayoutEffect(() => {
    if (!active) { stop.current = true; fileRead.current++; }
  }, [active]);
  const update = value => { if (mounted.current) { viewRef.current = value; setView(value); } };
  const changed = key => selectionKey(itemsRef.current) !== key;
  const invalidate = url => setEntries(current => current.map(entry => entry.url === url
    ? {...entry,settlement:(entry.settlement ?? 0) + 1} : entry));
  const reviewRow = async (row, target) => {
    if (hasPendingWork(entriesRef.current, row.url)) return {...row,status:'protected'};
    try {
      const observed = readCurationResult(await getPhotoCuration(row.url, {allowGoogle:true,signal:AbortSignal.timeout(15_000)}), row.url);
      const editable = observed.editable && observed.count > 0 && observed.count <= LIMIT;
      if (!editable) return {...row,observed,status:'unsupported'};
      if (row.reportOwnership && !sameRecoveryOwnership(row.reportOwnership,recoveryOwnership(observed)))
        return {...row,observed,status:'source-changed'};
      const matching = target && confirmsValue(observed,observed,target.field,target.value);
      return {...row,observed,status:matching ? 'matching' : 'ready'};
    } catch { return {...row,status:'unavailable'}; }
  };
  const review = async (remaining = false) => {
    if (busy.current || !items.length || items.length > LIMIT) return;
    if (remaining && (!['done','stopped'].includes(view?.phase) || !view.target || changed(view.key)
      || view.target.field !== field || view.target.value !== value)) return;
    busy.current = true; stop.current = false;
    const key = selectionKey(items), target = remaining ? view.target : undefined;
    let rows = remaining ? view.rows.map(row => alreadyAccountedFor(row.status) ? {...row}
      : {...row,previousOutcome:reportOutcome(row),status:'needs-review'})
      : items.map(batchSelectionRow);
    update({phase:'reviewing',key,target,rows:[...rows]});
    try {
      for (const [index,row] of rows.entries()) {
        if (stop.current || changed(key) || !mounted.current) break;
        if (!['waiting','needs-review'].includes(row.status)) continue;
        rows = replaceRow(rows, index, await reviewRow(row, target));
        update({phase:'reviewing',key,target,rows});
      }
      const stopped = stop.current || changed(key) || !mounted.current;
      update({phase:stopped ? 'stopped' : 'ready',key,target,rows:[...rows]});
    } finally { busy.current = false; }
  };
  const apply = async () => {
    if (busy.current || view?.phase !== 'ready' || changed(view.key) || !validValue(field,value)
      || view.target && (view.target.field !== field || view.target.value !== value)) return;
    const key=view.key, target={field,value};
    let rows=view.rows.map(row=>({...row}));
    const patch=patchForValue(field,value);
    if (!rows.some(row=>row.status==='ready')) return;
    // Only a first pass with known, reversible values opts into the stronger contract.
    const guarded=!recovered && !view.target && rows.every(row=>row.status==='ready'
      && row.observed.batchGuard && validValue(field,curationSavedValue(row.observed,field)))
      && rows.some(row=>curationSavedValue(row.observed,field)!==value);
    const generationAtReview=guarded ? rows[0].observed.batchGuard.generation : undefined;
    if (guarded && rows.some(row=>row.observed.batchGuard.generation!==generationAtReview)) {
      update({...view,reviewStale:true});return;
    }
    let generation=generationAtReview;
    busy.current=true;stop.current=false;update({phase:'applying',key,target,rows:[...rows]});
    let touched=false;
    const saveRow = async row => {
      if (hasPendingWork(entriesRef.current,row.url)) return {...row,status:'protected'};
      try {
        const expected=guarded ? {...row.observed.expected,generation} : row.observed.expected;
        const options={signal:AbortSignal.timeout(15_000),...(guarded ? {capability:row.observed.batchGuard.capability} : {})};
        const result=readCurationResult(await setPhotoCuration(row.url,patch,expected,options),row.url);
        touched=true;invalidate(row.url);
        if (!confirmsValue(result,row.observed,field,value) || guarded && !result.batchGuard) throw new Error('Save not confirmed.');
        const previous=curationSavedValue(row.observed,field);
        if (guarded) generation=result.batchGuard.generation;
        return {...row,status:'saved',...(guarded && previous!==value ? {undoBefore:previous,undoExpected:result.expected} : {})};
      } catch (error) {
        if (isConfirmedConflict(error,row.url)) { if (guarded) stop.current=true; return {...row,status:'conflict'}; }
        touched=true;invalidate(row.url);stop.current=true;
        return {...row,status:'unconfirmed'};
      }
    };
    try {
      for (const [index,row] of rows.entries()) {
        if (stop.current || changed(key) || !mounted.current) break;
        if (row.status !== 'ready') continue;
        rows = replaceRow(rows, index, {...row,status:'saving'});
        update({phase:'applying',key,target,rows});
        rows = replaceRow(rows, index, await saveRow(row));
        update({phase:'applying',key,target,rows});
      }
      const undo=guarded && !stop.current && !changed(key) && mounted.current && rows.every(row=>row.status==='saved')
        && rows.some(row=>row.undoBefore !== undefined) ? {generation} : undefined;
      update({phase:'done',key,target,rows:[...rows],...(undo ? {undo} : {})});
      if (mounted.current && touched) onUpdated();
    } finally { busy.current=false; }
  };
  const undoBatch = async () => {
    if (busy.current || view?.phase !== 'done' || !view.undo || changed(view.key)
      || view.target.field !== field || view.target.value !== value) return;
    const original=view, {key,target}=view;
    let rows=view.rows.map(row=>({...row})), generation=view.undo.generation, touched=false;
    busy.current=true;stop.current=false;
    const publish=phase=>update({...original,phase,rows:[...rows],undo:undefined,undoAttempted:true});
    publish('undoing');
    try {
      for (let index=rows.length-1; index>=0; index--) {
        const row=rows[index];
        if (row.undoBefore === undefined) continue;
        if (stop.current || changed(key) || !mounted.current) break;
        if (hasPendingWork(entriesRef.current,row.url)) {
          rows=replaceRow(rows,index,{...row,undoStatus:'protected'});stop.current=true;publish('undoing');break;
        }
        rows=replaceRow(rows,index,{...row,undoStatus:'restoring'});publish('undoing');
        try {
          const expected={...row.undoExpected,generation};
          const result=readCurationResult(await setPhotoCuration(row.url,patchForValue(target.field,row.undoBefore),expected,
            {signal:AbortSignal.timeout(15_000),capability:row.observed.batchGuard.capability}),row.url);
          touched=true;invalidate(row.url);
          if (!confirmsValue(result,row.observed,target.field,row.undoBefore) || !result.batchGuard) throw new Error('Restore not confirmed.');
          generation=result.batchGuard.generation;
          rows=replaceRow(rows,index,{...row,undoStatus:'restored'});
        } catch (error) {
          const conflict=isConfirmedConflict(error,row.url);
          if (!conflict) { touched=true;invalidate(row.url); }
          rows=replaceRow(rows,index,{...row,undoStatus:conflict ? 'conflict' : 'unconfirmed'});stop.current=true;
        }
        publish('undoing');
      }
      publish('done');
      if (mounted.current && touched) onUpdated();
    } finally { busy.current=false; }
  };
  const saveReport = () => {
    try {
      const existing = sessionStorage.getItem(recoveryKey);
      if (existing !== null && !window.confirm('Replace the recovery report saved in this tab with the current snapshot? The previous report will be lost.')) {
        setStorageNotice('Existing recovery report kept.'); return;
      }
      if (sessionStorage.getItem(recoveryKey) !== existing) throw new Error('Recovery report changed. Review it before saving again.');
      if (!viewRef.current?.target) throw new Error('Recovery report unavailable.');
      const encoded=encodeRecoveryReport(viewRef.current);
      sessionStorage.setItem(recoveryKey,encoded);
      setStorageNotice((existing === null ? 'Recovery report saved in this browser tab.' : 'Recovery report replaced in this browser tab.')
        + reportWarning(decodeRecoveryReport(encoded)));
    } catch (error) { setStorageNotice(error.message || 'Browser storage unavailable.'); }
  };
  const openReport = encoded => {
    const report=decodeRecoveryReport(encoded), previous=viewRef.current;
    if (busy.current || previous?.target) return;
    if (previous && !window.confirm('Replace the current review? Its reviewed results will be discarded; opening a report does not edit photos.')) {
      setStorageNotice('Current review kept.'); return;
    }
    if (busy.current || viewRef.current !== previous) {
      setStorageNotice('The review changed; the report was not opened.'); return;
    }
    const rows=report.rows.map(({url,title,outcome,ownership})=>({url,title,status:outcome === 'saved' ? 'reported' : 'needs-review',previousOutcome:outcome,reportOwnership:ownership}));
    setRecovered(rows.map(({url,title})=>({url,title})));
    setField(report.target.field);
    if (report.target.field === 'rating') setScore(report.target.value); else setMembership(report.target.value);
    update({phase:'stopped',key:selectionKey(rows),target:report.target,rows});
    setStorageNotice('Report loaded. Re-review remaining items before applying; earlier results are historical.' + reportWarning(report));
  };
  const loadReport = () => {
    try { openReport(sessionStorage.getItem(recoveryKey)); }
    catch { setStorageNotice('Recovery report unavailable or invalid.'); }
  };
  const openReportFile = async event => {
    const file=event.currentTarget.files?.[0], previous=viewRef.current;
    event.currentTarget.value='';
    if (!file || busy.current || previous?.target) return;
    const request=++fileRead.current;
    try {
      // UTF-8 files can use more bytes than the decoder's UTF-16 length bound.
      if (file.size > MAX_RECOVERY_REPORT_LENGTH * 4) throw new Error('Report is too large.');
      const encoded=await file.text();
      if (!mounted.current || request !== fileRead.current) return;
      if (busy.current || viewRef.current !== previous) {
        setStorageNotice('The review changed; the report file was not opened.'); return;
      }
      openReport(encoded);
    } catch { if (mounted.current && request === fileRead.current) setStorageNotice('Recovery report unavailable or invalid.'); }
  };
  const downloadReport = () => {
    try {
      const encoded=encodeRecoveryReport(viewRef.current);
      downloadFile(encoded,'lumina-batch-recovery.json','application/json');
      setStorageNotice('Download requested. Keep the report file private.' + reportWarning(decodeRecoveryReport(encoded)));
    } catch { setStorageNotice('Recovery report could not be downloaded.'); }
  };
  const downloadUndoResults = () => {
    try {
      downloadFile(formatUndoResults(viewRef.current),'lumina-batch-undo-results.txt','text/plain;charset=utf-8');
      setStorageNotice('Undo results download requested. Keep the file private.');
    } catch { setStorageNotice('Undo results could not be downloaded.'); }
  };
  const clearReport = () => {
    try { sessionStorage.removeItem(recoveryKey); setStorageNotice('Recovery report cleared.'); }
    catch { setStorageNotice('Browser storage unavailable.'); }
  };
  const running = ['reviewing','applying','undoing'].includes(view?.phase);
  const ready = view?.phase === 'ready' && !view.reviewStale && !changed(view.key)
    && (!view.target || view.target.field === field && view.target.value === value);
  const canReviewRemaining = ['done','stopped'].includes(view?.phase) && view.target && !changed(view.key) && view.target.field === field && view.target.value === value
    && view.rows.some(row => !alreadyAccountedFor(row.status));
  const stopReview = () => { stop.current = true; fileRead.current++; };
  return <details className="gallery-batch-rating" onToggle={event => { if (!event.currentTarget.open) stopReview(); }}>
    <summary onClick={event => { if (event.currentTarget.parentElement.open) stopReview(); }}>Curate selected images</summary>
    <p>Review up to {LIMIT} selected images before applying one change. Each save updates matching local copies or one retained Google-cache photo in Lumina, not Google Photos. Known mixed or unclear owners stay read-only. Score 1 bans playback; a score alone does not prevent normal cleanup. Removing permanent membership does not delete photos or ratings. Applying can edit reviewed targets even when they differ from the selection source.</p>
    <p id={aliasWarningId}>{ALIAS_WARNING}</p>
    <p>Changes are separate, not atomic. A fully confirmed batch of eligible local or retained Google-cache items with known previous values may offer one session-only Undo; uncertain batches cannot be undone here. Google edits affect Lumina’s cache, not Google Photos. Undo is also separate and stops on conflict or an unconfirmed result. Another save, even unrelated, can prevent Undo. Stop or leaving this review prevents further requests after the current one. An in-flight save may finish; closing Gallery discards the on-screen report. Re-review unconfirmed saves before retrying.</p>
    <p>Optional recovery stores image URLs, titles and source observations (including pool names and positions) in this browser tab, readable by same-origin scripts. It can survive a reload, not necessarily closing the tab. The report is a snapshot and does not update automatically. Saving again asks before replacing it. Clear it on shared devices. A downloaded report also contains these private links, titles, pool names, positions and edit outcomes; keep the file private. Reports use exact URLs, not durable photo identity. A changed source may show a different image; check the images before applying. A matching source observation does not prove identity. Recovery reports do not include the original Gallery selection source. When the selection source is shown, compare it with the last reviewed target before applying; either can change. Opening a report never saves changes.</p>
    <button type="button" disabled={running || Boolean(view?.target)} onClick={loadReport}>Load recovery report</button>
    <button type="button" disabled={running} onClick={clearReport}>Clear recovery report</button>
    <label>Open recovery report file <input type="file" accept=".json,application/json" disabled={running || Boolean(view?.target)} onChange={openReportFile} /></label>
    {recovered && <><p>Recovery mode: reviewing {recovered.length} images from the saved report, not the current Gallery selection. Return to the current selection to start a different batch.</p><button type="button" disabled={running} onClick={()=>{setRecovered(null);update(null);}}>Return to current selection</button></>}
    {storageNotice && <p role="alert">{storageNotice}</p>}
    <label>Field <select aria-label="Batch field" value={field} disabled={running || Boolean(recovered)} onChange={event=>{fileRead.current++;setField(event.target.value);update(null);}}>
      <option value="rating">Score</option><option value="loved">Permanent membership</option>
    </select></label>
    {field === 'rating' ? <label>New score <select aria-label="Batch score" value={score} disabled={running || Boolean(recovered)} onChange={event=>{fileRead.current++;setScore(event.target.value);}}>
      <option value="">Choose a score</option><option value="null">Unrated</option>
      {Array.from({length:10},(_,index)=><option key={index+1} value={String(index+1)}>{index+1}{index===0?' · ban':''}</option>)}
    </select></label> : <label>Permanent membership <select aria-label="Batch membership" value={membership} disabled={running || Boolean(recovered)} onChange={event=>{fileRead.current++;setMembership(event.target.value);}}>
      <option value="">Choose membership</option><option value="true">Permanent</option><option value="false">Not permanent</option>
    </select></label>}
    <button type="button" aria-describedby={aliasWarningId} disabled={running || Boolean(recovered) || !items.length || items.length > LIMIT} onClick={()=>review()}>{field === 'rating' ? 'Review selected ratings' : 'Review selected membership'}</button>
    {items.length > LIMIT && <p role="alert">Select at most {LIMIT} images for one review.</p>}
    {view && <>
      <p role="status">{batchMessage(view, changed(view.key))}</p>
      <ol>{view.rows.map(/** @param {BatchDisplayRow} row */ row=>{
        const target=reviewedTarget(row), current=!recovered && items.find(/** @param {import('../../state/permanentGallery.js').GalleryObservation} item */ item=>item.url === row.url);
        const currentSource=current && (current.observedScopeId ?? null) !== row.sourceScopeId ? selectionSourceLabel(current) : '';
        return <li key={row.url}>{row.title} · {batchRowLabel(row, view.phase, field)}{view.undoAttempted && row.undoBefore !== undefined ? ` · ${undoLabels[row.undoStatus ?? 'waiting']}` : ''}
          {row.sourceLabel ? <small> · Selected from: <bdi>{visibleSource(row.sourceLabel).slice(1,-1)}</bdi> (original)</small> : recovered && <small> · Selected from: not included in recovery report</small>}
          {currentSource && <small> · Current selection: <bdi>{visibleSource(currentSource).slice(1,-1)}</bdi></small>}
          {target && <small> · Last reviewed target: {target.google ? 'Google Photos · retained cache' : <>local pools {target.pools.map((pool,index)=><span key={index}>{index ? ', ' : ''}<bdi>{visibleSource(pool)}</bdi>{pool.length === 200 && ' (may be shortened)'}</span>)}</>}</small>}
        </li>;
      })}</ol>
      <p id={`${aliasWarningId}-actions`}>{ALIAS_WARNING}</p>
      {view.undo && <button type="button" aria-describedby={`${aliasWarningId}-actions`} disabled={running || changed(view.key) || view.target.field !== field || view.target.value !== value} onClick={undoBatch}>Undo {view.rows.filter(row=>row.undoBefore !== undefined).length} confirmed edits</button>}
      {view.undoAttempted && <>
        <p>Previously saved or downloaded recovery reports describe the original batch, not this Undo. Downloading Undo results keeps a private, non-importable snapshot of links, titles, previous values and outcomes. An in-flight or unconfirmed restore may have applied; review current curation before editing.</p>
        <button type="button" onClick={downloadUndoResults}>Download Undo results</button>
      </>}
      {!view.undoAttempted && ['applying','done','stopped'].includes(view.phase) && view.target && <>
        <button type="button" onClick={saveReport}>Save recovery report</button>
        <button type="button" onClick={downloadReport}>Download report file</button>
      </>}
      {canReviewRemaining && <button type="button" onClick={()=>review(true)}>Review remaining items</button>}
      {running ? <button type="button" onClick={()=>{stop.current=true;}}>Stop after current request</button>
        : <button type="button" aria-describedby={`${aliasWarningId}-actions`} disabled={!ready || !validValue(field,value) || !view.rows.some(row=>row.status==='ready')} onClick={apply}>{field === 'rating' ? 'Apply reviewed score' : 'Apply reviewed membership'}</button>}
    </>}
  </details>;
}
