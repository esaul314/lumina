import PhotoRatingControl from './PhotoRatingControl';
import { useLayoutEffect, useId, useState } from 'react';
import { getPhotoCuration, setPhotoCuration } from '../../api/luminaClient.js';
import { canRetainCuration, curationSavedValue, findCurationEntry, readCurationResult, updateCurationEntries, CURATION_DRAFT_LIMIT, curationBusy, curationReady, canReconcileCuration, canCancelCuration } from '../../state/permanentGallery.js';

// Deliberately separate legacy provider entry; never a fallback for strict failures.
export function LegacyExternalCuration({photo, actions}) {
  const [requested, setRequested] = useState(false);
  const request = effect => { effect(); setRequested(true); };
  return <details className="photo-curation-disclosure">
    <summary>Legacy external controls · best effort</summary>
    <p>Known external-only observation. These older controls are last-writer-wins,
      may be optimistic and cannot confirm storage or protect against other clients.
      They never retry a failed strict local save. Provider facts stay read-only.</p>
    <PhotoRatingControl photo={photo} onRate={(url,rating)=>request(()=>actions.ratePhoto(url,rating))} />
    <button type="button" className="remote-btn" role="switch" aria-checked={photo.loved===true}
      onClick={()=>request(()=>actions.setLoved(photo.url,photo.loved!==true))}>Legacy permanent membership</button>
    <p role="status">{requested?'Legacy request sent; persistence not confirmed.':'Legacy values are runtime observations, not durable confirmation.'}</p>
  </details>;
}

export default function PhotoCurationEditor({url, session, onSaved = () => {}, refreshKey, legacyControls, compactDeck = false}) {
  const id=useId(), [retry,setRetry]=useState(0), [entries,setEntries]=session;
  const entry=findCurationEntry(entries,url), blocked=!canRetainCuration(entries,url);
  const update=action=>setEntries(current=>updateCurationEntries(current,{url,...action}));
  // Lock a revisited draft before paint; a passive read effect exposes stale enabled controls.
  useLayoutEffect(()=>{
    if (blocked) return;
    if (entry?.status==='saving'||entry?.saveRequest!==undefined) {update({type:'invalidate'});return;}
    let active=true;const request=Symbol('curation read');update({type:'read',request});
    getPhotoCuration(url).then(value=>readCurationResult(value,url)).then(result=>{
      if (active) update({type:'loaded',request,result});
    }).catch(error=>{if(active) update({type:'read-error',request,error:error.message});});
    return ()=>{active=false;};
  },[url,retry,blocked,refreshKey,entry?.settlement??0]);
  const saved=entry?.saved, busy=curationBusy(entry), saving=entry?.status==='saving'||entry?.saveRequest!==undefined, dirty=Boolean(entry&&Object.keys(entry.draft).length);
  const editable=saved?.editable && curationReady(entry) && !entry?.latest && !entry?.uncertain;
  const retryOriginal=entry?.uncertain && curationReady(entry) && saved?.editable && dirty;
  const save=async()=>{
    if(busy||(!editable&&!retryOriginal)||!dirty)return;
    const request=Symbol('curation save');update({type:'saving',request});
    try {
      const result=readCurationResult(await setPhotoCuration(url,entry.draft,saved.expected),url);
      if (!result.editable) throw new Error('Curation was not confirmed editable. Reload latest.');
      update({type:'saved',request,result});onSaved(url);
    } catch(error) {
      if(error.status===409) {
        try {const result=readCurationResult(error.payload?.latest,url);update({type:'conflict',request,result});return;}
        catch { /* Invalid conflicts never authorize another save. */ }
      }
      update({type:'save-error',request,error:error.message});
    }
  };
  const reload=()=>{if(!busy&&!blocked)setRetry(n=>n+1);};
  const cancel=()=>{if(canCancelCuration(entry)){update({type:'cancel'});setRetry(n=>n+1);}};
  const reconcile=keep=>{if(canReconcileCuration(entry,keep))update({type:'reconcile',keep});};
  const value=field=>entry&&Object.hasOwn(entry.draft,field)?String(entry.draft[field]):curationSavedValue(saved,field);
  const status=blocked?`Curation draft limit ${CURATION_DRAFT_LIMIT} reached. Save or cancel a retained draft.`
    : saving?'Saving curation…':(entry?.status==='loading'||entry?.request!==undefined)?'Loading saved curation…':entry?.uncertain?'Curation not confirmed':entry?.latest?'Curation conflict · draft retained'
      :entry?.error?'Curation not confirmed':dirty?'Unsaved curation':saved?.editable?'Curation saved locally':saved?.reason??'';
  return <section aria-label="Single-image curation">
    <details key={url} className="photo-curation-disclosure" open={Boolean(entry?.expanded)}
      onToggle={event=>update({type:'expanded',expanded:event.currentTarget.open})}>
      <summary aria-expanded={Boolean(entry?.expanded)} aria-controls={`${id}-fields`}>Edit score / permanent membership</summary>
      <div id={`${id}-fields`}>
        {compactDeck ? <p>Saving updates all local copies with this URL. External or mixed sources are read-only.</p> : <p>Explicit saves affect all matching curated-local occurrences of this exact URL. External/Google or mixed rows are read-only. Up to 16 session drafts survive gallery, Direct Control and Rating Deck navigation, including closing the gallery; reload clears them.</p>}
        {saved&&!saved.editable&&<p role="alert">{saved.reason}</p>}
        {saved&&!compactDeck&&<p>{saved.count} matching saved local occurrences · showing {saved.occurrences.length}. No URL merging or deletion.</p>}
        <label htmlFor={`${id}-rating`}>Saved score</label>
        <select id={`${id}-rating`} value={value('rating')} disabled={!editable||saving}
          onChange={event=>update({type:'edit',field:'rating',value:event.target.value})}>
          <option value="unchanged">Unknown / mixed · leave unchanged</option><option value="null">Unrated</option>
          {Array.from({length:10},(_,i)=><option key={i+1} value={i+1}>{i+1}{i===0?' · ban':''}</option>)}
        </select>
        <label htmlFor={`${id}-loved`}>Permanent membership</label>
        <select id={`${id}-loved`} value={value('loved')} disabled={!editable||saving}
          onChange={event=>update({type:'edit',field:'loved',value:event.target.value})}>
          <option value="unchanged">Unknown / mixed · leave unchanged</option><option value="true">Included</option><option value="false">Not included</option>
        </select>
        {compactDeck ? <>
          <small>Score 1 bans playback and may advance the active image. Removing membership does not delete the photo.</small>
          <details className="deck-curation-help"><summary>Save details{saved ? ` · ${saved.count} local copies` : ''}</summary>
            <p>Up to 16 session drafts survive Gallery, Direct Control and Rating Deck navigation, including closing the gallery. Reloading the page clears them. Saves do not merge URLs or delete photos.</p>
            <small>Unrating does not repair a broken image or change global playback weight. Provider facts and exclusions stay read-only.</small>
            {saved&&<ul aria-label="Saved curation occurrences">{saved.occurrences.map((row,index)=><li key={index}>{row.pool}: score {row.scoreState==='scored'?row.savedScore:row.scoreState}, membership {row.membership}</li>)}</ul>}
          </details>
        </> : <>
          <small>Score 1 bans playback and may advance the active image. Unrating does not repair a broken image or change global playback weight. Membership removal does not delete the photo. Provider facts and exclusions stay read-only.</small>
          {saved&&<ul aria-label="Saved curation occurrences">{saved.occurrences.map((row,index)=><li key={index}>{row.pool}: score {row.scoreState==='scored'?row.savedScore:row.scoreState}, membership {row.membership}</li>)}</ul>}
        </>}
        <div className="photo-comment-actions">
          <button className="remote-btn" disabled={(!editable&&!retryOriginal)||busy||!dirty} onClick={save}>Save curation</button>
          <button className="remote-btn" disabled={!canCancelCuration(entry)||(!dirty&&!entry?.error&&!entry?.latest)} onClick={cancel}>Cancel curation edits</button>
          <button className="remote-btn" disabled={busy||blocked} onClick={reload}>Reload saved curation</button>
          {entry?.status==='error'&&<button className="remote-btn" disabled={busy||blocked} onClick={reload}>Retry loading curation</button>}
        </div>
        {entry?.latest&&<div className="photo-comment-conflict">
          <p>{entry.uncertain?'Observed after an unconfirmed save:':'Changed elsewhere. Latest saved curation:'}</p>
          <p>{entry.latest.reason}</p>
          <ul>{entry.latest.occurrences.map((row,index)=><li key={index}>{row.pool}: score {row.scoreState==='scored'?row.savedScore:row.scoreState}, membership {row.membership}</li>)}</ul>
          <button className="remote-btn" disabled={!canReconcileCuration(entry)} onClick={()=>reconcile(false)}>Use latest curation</button>
          <button className="remote-btn" disabled={!canReconcileCuration(entry,true)} onClick={()=>reconcile(true)}>Keep curation draft against latest</button>
          <small>Review, then save explicitly. A newer edit may conflict again.</small>
        </div>}
      </div>
    </details>
    <div role="status" aria-live="polite" className="photo-comment-status">{status}</div>
    {saved?.legacyEditable && curationReady(entry) && !entry.error && !entry.latest && legacyControls}
    {entry?.uncertain&&<small>Fields are locked. Save curation retries the exact original draft and precondition, not the latest observation. The server rechecks ownership; or use deliberate reconciliation.</small>}
    {entry?.error&&(!entry?.latest||entry?.uncertain)&&<p role="alert">{entry.error} Cancel reloads latest; it cannot undo an uncertain successful save.</p>}
  </section>;
}
