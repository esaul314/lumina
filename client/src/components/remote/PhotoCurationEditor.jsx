import { useLayoutEffect, useId, useState } from 'react';
import { getPhotoCuration, setPhotoCuration } from '../../api/luminaClient.js';
import { canRetainCuration, curationSavedValue, findCurationEntry, readCurationResult, updateCurationEntries, CURATION_DRAFT_LIMIT } from '../../state/permanentGallery.js';

export default function PhotoCurationEditor({url, session, onSaved}) {
  const id=useId(), [retry,setRetry]=useState(0), [entries,setEntries]=session;
  const entry=findCurationEntry(entries,url), blocked=!canRetainCuration(entries,url);
  const update=action=>setEntries(current=>updateCurationEntries(current,{url,...action}));
  // Lock a revisited draft before paint; a passive read effect exposes stale enabled controls.
  useLayoutEffect(()=>{
    if (blocked || entry?.status==='saving') return;
    let active=true;const request=Symbol('curation read');update({type:'read',request});
    getPhotoCuration(url).then(value=>readCurationResult(value,url)).then(result=>{
      if (active) update({type:'loaded',request,result});
    }).catch(error=>{if(active) update({type:'read-error',request,error:error.message});});
    return ()=>{active=false;};
  },[url,retry,blocked]);
  const saved=entry?.saved, saving=entry?.status==='saving', dirty=Boolean(entry&&Object.keys(entry.draft).length);
  const editable=saved?.editable && entry?.status==='ready' && !entry?.latest;
  const save=async()=>{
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
  const value=field=>entry&&Object.hasOwn(entry.draft,field)?String(entry.draft[field]):curationSavedValue(saved,field);
  const status=blocked?`Curation draft limit ${CURATION_DRAFT_LIMIT} reached. Save or cancel a retained draft.`
    : saving?'Saving curation…':entry?.status==='loading'?'Loading saved curation…':entry?.latest?'Curation conflict · draft retained'
      :entry?.error?'Curation not confirmed':dirty?'Unsaved curation':saved?.editable?'Curation saved locally':saved?.reason??'';
  return <section aria-label="Single-image curation">
    <details key={url} className="photo-curation-disclosure" open={Boolean(entry?.expanded)}
      onToggle={event=>update({type:'expanded',expanded:event.currentTarget.open})}>
      <summary aria-expanded={Boolean(entry?.expanded)} aria-controls={`${id}-fields`}>Edit score / permanent membership</summary>
      <div id={`${id}-fields`}>
        <p>Explicit saves affect all matching curated-local occurrences of this exact URL. External/Google or mixed rows are read-only. Session drafts survive gallery navigation, not closing the gallery or reload.</p>
        {saved&&!saved.editable&&<p role="alert">{saved.reason}</p>}
        {saved&&<p>{saved.count} matching saved local occurrences · showing {saved.occurrences.length}. No URL merging or deletion.</p>}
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
        <small>Score 1 bans playback and may advance the active image. Unrating does not repair a broken image or change global playback weight. Membership removal does not delete the photo. Provider facts and exclusions stay read-only.</small>
        {saved&&<ul aria-label="Saved curation occurrences">{saved.occurrences.map((row,index)=><li key={index}>{row.pool}: score {row.scoreState==='scored'?row.savedScore:row.scoreState}, membership {row.membership}</li>)}</ul>}
        <div className="photo-comment-actions">
          <button className="remote-btn" disabled={!editable||saving||!dirty} onClick={save}>Save curation</button>
          <button className="remote-btn" disabled={saving||(!dirty&&!entry?.error&&!entry?.latest)} onClick={()=>{update({type:'cancel'});setRetry(n=>n+1);}}>Cancel curation edits</button>
          {entry?.status==='error'&&<button className="remote-btn" onClick={()=>setRetry(n=>n+1)}>Retry loading curation</button>}
        </div>
        {entry?.latest&&<div className="photo-comment-conflict">
          <p>Changed elsewhere. Latest saved curation:</p>
          <p>{entry.latest.reason}</p>
          <ul>{entry.latest.occurrences.map((row,index)=><li key={index}>{row.pool}: score {row.scoreState==='scored'?row.savedScore:row.scoreState}, membership {row.membership}</li>)}</ul>
          <button className="remote-btn" onClick={()=>update({type:'reconcile'})}>Use latest curation</button>
          <button className="remote-btn" disabled={!entry.latest.editable} onClick={()=>update({type:'reconcile',keep:true})}>Keep curation draft against latest</button>
          <small>Review, then save explicitly. A newer edit may conflict again.</small>
        </div>}
      </div>
    </details>
    <div role="status" aria-live="polite" className="photo-comment-status">{status}</div>
    {entry?.error&&!entry?.latest&&<p role="alert">{entry.error} Cancel reloads latest; it cannot undo an uncertain successful save.</p>}
  </section>;
}
