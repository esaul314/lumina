import PhotoRatingControl from './PhotoRatingControl';
import { useLayoutEffect, useId, useRef, useState } from 'react';
import { getPhotoCuration, setPhotoCuration, getPhotoOccurrences, setPhotoOccurrence } from '../../api/luminaClient.js';
import { canRetainCuration, curationSavedValue, findCurationEntry, readCurationResult, updateCurationEntries, CURATION_DRAFT_LIMIT, curationBusy, curationReady, canReconcileCuration, canCancelCuration } from '../../state/permanentGallery.js';

const UNSAVED_CURATION='Unsaved curation';
const LOCAL_ALIAS_WARNING='Lumina may miss a matching Google Photos source address. If you are unsure of the source, leave this unchanged.';

// ponytail: the same rating domain serves individual, quick and full curation.
const ScoreOptions = ({ unchanged }) => <>
  <option value="unchanged">{unchanged}</option><option value="null">Unrated</option>
  {Array.from({length:10},(_,i)=><option key={i+1} value={i+1}>{i+1}{i===0?' · ban':''}</option>)}
</>;

function CurationOccurrences({occurrences}) {
  return <ul aria-label="Saved curation occurrences">{occurrences.map((row,index)=><li key={index}>{row.pool}{row.position !== undefined && ` · row ${row.position}`}: score {row.scoreState==='scored'?row.savedScore:row.scoreState}, membership {row.membership}</li>)}</ul>;
}

// A position is a short-lived observation, never a durable photo identity.
function OccurrenceEditor({url, entries, setEntries, onSaved, disabled}) {
  const id=useId(), entry = findCurationEntry(entries,url), data = entry?.occurrence || {};
  const update = fn => setEntries(current => current.map(row => row.url !== url ? row : {...row,occurrence:fn(row.occurrence || {})}));
  const load = async () => {
    const request = Symbol('occurrence read');
    update(old => ({...old,busy:true,request,error:''}));
    try {
      const value = await getPhotoOccurrences(url);
      if (value?.url !== url || typeof value.editable !== 'boolean' || typeof value.reason !== 'string'
        || value.reason.length > 300 || !Number.isSafeInteger(value.count) || value.count < 0
        || !Array.isArray(value.occurrences) || value.occurrences.length !== Math.min(20,value.count)
        || !value.occurrences.every(row => row && typeof row.pool === 'string' && row.pool.length <= 1024
          && Number.isSafeInteger(row.index) && row.index >= 0 && ['scored','unrated','unknown'].includes(row.scoreState)
          && ['true','false','unknown'].includes(row.membership)
          && (row.scoreState === 'scored' ? Number.isInteger(row.savedScore) && row.savedScore >= 1 && row.savedScore <= 10 : row.savedScore === null)
          && (value.editable ? [row.expected,row.savedExpected].every(token => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)) : row.expected === null && row.savedExpected === null))) {
        throw new Error('Invalid occurrence response.');
      }
      update(old => old.request !== request ? old : {...old,busy:false,request:undefined,observed:value,
        selected:'',review:!!old.dirty || !!old.uncertain,error:''});
    } catch (error) {
      update(old => old.request !== request ? old : {...old,busy:false,request:undefined,error:error.message});
    }
  };
  const discard = () => update(old => ({...old,dirty:false,uncertain:false,review:false,observed:undefined,selected:'',rating:'unchanged',loved:'unchanged',error:''}));
  const set = (field,value) => update(old => ({...old,[field]:value,dirty:true}));
  const selected = data.selected !== undefined && data.selected !== '' ? data.observed?.occurrences?.[Number(data.selected)] : undefined;
  const save = async () => {
    if (disabled || data.busy || data.review || data.uncertain || !data.dirty || !selected || !data.observed?.editable) return;
    const patch = {};
    if (data.rating && data.rating !== 'unchanged') patch.rating = data.rating === 'null' ? null : Number(data.rating);
    if (data.loved && data.loved !== 'unchanged') patch.loved = data.loved === 'true';
    if (!Object.keys(patch).length) return;
    const request=Symbol('occurrence save');
    update(old=>({...old,busy:true,request,error:''}));
    try {
      const result=await setPhotoOccurrence({url,pool:selected.pool,index:selected.index,expected:selected.expected,savedExpected:selected.savedExpected,patch});
      if (result?.saved !== true || !Array.isArray(result.failedAnnouncements)) throw new Error('Save was not confirmed.');
      update(old=>old.request !== request ? old : {...old,busy:false,request:undefined,dirty:false,selected:'',rating:'unchanged',loved:'unchanged',observed:undefined,
        error:result.failedAnnouncements.length ? 'Saved, but some updates were not announced. Refresh this Gallery and other clients.' : ''});
      // ponytail: keep the warning visible instead of unmounting it during refresh.
      if (!result.failedAnnouncements.length) onSaved(url);
    } catch(error) {
      update(old=>old.request !== request ? old : {...old,busy:false,request:undefined,uncertain:true,
        error:error.status === 409 ? 'The selected observation is stale or ambiguous. Reload and review.' : 'Save not confirmed. Reload and review; it may already have been applied.'});
    }
  };
  const locked=disabled || data.busy || data.review || data.uncertain || !data.observed?.editable;
  return <details className="photo-curation-disclosure">
    <summary>Edit one observed local row</summary>
    <p>Positions can change. This edits one observed row, not every copy; ambiguous playback or known mixed ownership is refused. Discarding a draft cannot undo an unconfirmed save.</p>
    <button type="button" className="remote-btn" disabled={disabled||data.busy} onClick={load}>Load / review individual rows</button>
    {data.observed && <p>{data.observed.reason || `Showing ${data.observed.occurrences.length} of ${data.observed.count} matching rows.`}</p>}
    {data.review && <p role="alert">The draft is retained. Discard it before selecting a fresh observed row; positions may have changed.</p>}
    <label>Select observed row
      <select value={data.selected ?? ''} disabled={locked} onChange={event=>set('selected',event.target.value)}>
        <option value="">Choose a row</option>
        {(data.observed?.occurrences || []).map((row,index)=><option key={index} value={String(index)}>{row.pool} · row {row.index+1} · score {row.scoreState==='scored'?row.savedScore:row.scoreState} · membership {row.membership}</option>)}
      </select>
    </label>
    <label>Row score
      <select value={data.rating || 'unchanged'} disabled={locked||!selected} onChange={event=>set('rating',event.target.value)}>
        <ScoreOptions unchanged="Leave unchanged" />
      </select>
    </label>
    <label>Row permanent membership
      <select value={data.loved || 'unchanged'} disabled={locked||!selected} onChange={event=>set('loved',event.target.value)}>
        <option value="unchanged">Leave unchanged</option><option value="true">Included</option><option value="false">Not included</option>
      </select>
    </label>
    <p id={`${id}-alias-warning`}>{LOCAL_ALIAS_WARNING}</p>
    <button type="button" className="remote-btn" aria-describedby={`${id}-alias-warning`} disabled={locked||!selected||!data.dirty||(!data.rating || data.rating==='unchanged')&&(!data.loved || data.loved==='unchanged')} onClick={save}>Save this row</button>
    <button type="button" className="remote-btn" disabled={data.busy||!data.dirty&&!data.uncertain} onClick={discard}>Discard row draft</button>
    {data.error && <p role="alert">{data.error}</p>}
  </details>;
}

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

export default function PhotoCurationEditor({url, session, onSaved = () => {}, refreshKey, legacyControls, compactDeck = false, quickGallery = false, onReview = () => {}}) {
  const id=useId(), [retry,setRetry]=useState(0), [entries,setEntries]=session;
  const quickSaving=useRef(false);
  const entry=findCurationEntry(entries,url), blocked=!canRetainCuration(entries,url);
  const update=action=>setEntries(current=>updateCurationEntries(current,{url,...action}));
  // Lock a revisited draft before paint; a passive read effect exposes stale enabled controls.
  useLayoutEffect(()=>{
    if (blocked) return;
    if (entry?.status==='saving'||entry?.saveRequest!==undefined) {update({type:'invalidate'});return;}
    let active=true;const request=Symbol('curation read');update({type:'read',request});
    getPhotoCuration(url,{allowGoogle:true}).then(value=>readCurationResult(value,url)).then(result=>{
      if (active) update({type:'loaded',request,result});
    }).catch(error=>{if(active) update({type:'read-error',request,error:error.message});});
    return ()=>{active=false;};
  },[url,retry,blocked,refreshKey,entry?.settlement??0]);
  const saved=entry?.saved, busy=curationBusy(entry), saving=entry?.status==='saving'||entry?.saveRequest!==undefined, dirty=Boolean(entry&&Object.keys(entry.draft).length);
  const aliasWarning=Boolean(saved && saved.owner !== 'google');
  const editable=saved?.editable && curationReady(entry) && !entry?.latest && !entry?.uncertain && !entry?.occurrence?.dirty && !entry?.occurrence?.uncertain && !entry?.occurrence?.busy;
  const retryOriginal=entry?.uncertain && curationReady(entry) && saved?.editable && dirty;
  const save=async()=>{
    if((quickGallery&&quickSaving.current)||busy||(!editable&&!retryOriginal)||!dirty)return;
    if(quickGallery)quickSaving.current=true;
    const request=Symbol('curation save');
    try {
      update({type:'saving',request});
      const result=readCurationResult(await setPhotoCuration(url,entry.draft,saved.expected),url);
      if (!result.editable) throw new Error('Curation was not confirmed editable. Reload latest.');
      update({type:'saved',request,result});onSaved(url);
    } catch(error) {
      if(error.status===409) {
        try {const result=readCurationResult(error.payload?.latest,url);update({type:'conflict',request,result});return;}
        catch { /* Invalid conflicts never authorize another save. */ }
      }
      update({type:'save-error',request,error:error.message});
    } finally {
      if(quickGallery)quickSaving.current=false;
    }
  };
  const reload=()=>{if(!busy&&!blocked)setRetry(n=>n+1);};
  const cancel=()=>{if(canCancelCuration(entry)){update({type:'cancel'});setRetry(n=>n+1);}};
  const reconcile=keep=>{if(canReconcileCuration(entry,keep))update({type:'reconcile',keep});};
  const value=field=>entry&&Object.hasOwn(entry.draft,field)?String(entry.draft[field]):curationSavedValue(saved,field);
  const status=blocked?`Curation draft limit ${CURATION_DRAFT_LIMIT} reached. Save or cancel a retained draft.`
    : saving?'Saving curation…':(entry?.status==='loading'||entry?.request!==undefined)?'Loading saved curation…':entry?.uncertain?'Curation not confirmed':entry?.latest?'Curation conflict · draft retained'
      :entry?.error?'Curation not confirmed':dirty?UNSAVED_CURATION:saved?.editable?'Curation saved locally':saved?.reason??'';
  if (quickGallery) {
    const otherDraft=Boolean(entry && Object.keys(entry.draft).some(field=>field!=='rating')
      || entry?.occurrence?.dirty || entry?.occurrence?.uncertain || entry?.occurrence?.busy);
    const quickEditable=editable && !otherDraft, quickRetry=retryOriginal && !otherDraft;
    const ratingDraft=Boolean(entry && Object.hasOwn(entry.draft,'rating'));
    const draftScore=entry?.draft.rating;
    const quickStatus=ratingDraft && status===UNSAVED_CURATION
      ? `${status}. Draft score: ${draftScore ?? 'unrated'}.${draftScore === 1 ? ' If saved, score 1 bans playback.' : ''}`
      : status;
    const quickDisabled=busy||(!quickEditable&&!quickRetry)||!ratingDraft;
    const quickLabel=quickRetry ? 'Retry save' : 'Save';
    const observation=entry?.latest ?? saved;
    const unavailable=observation && !observation.editable ? observation : null;
    const hideControls=Boolean(unavailable && !dirty);
    return <section className="gallery-quick-rating" aria-label="Quick photo rating">
      {aliasWarning && !hideControls && <p id={`${id}-alias-warning`}>{LOCAL_ALIAS_WARNING}</p>}
      {!hideControls && <div className="gallery-quick-controls">
        <label htmlFor={`${id}-quick-rating`}>Score</label>
        <select id={`${id}-quick-rating`} aria-describedby={aliasWarning ? `${id}-alias-warning` : undefined} value={value('rating')} disabled={!quickEditable||saving}
          onChange={event=>update({type:'edit',field:'rating',value:event.target.value})}>
          <ScoreOptions unchanged="Mixed / unknown" />
        </select>
        <button type="button" className="remote-btn" aria-describedby={aliasWarning ? `${id}-alias-warning` : undefined} disabled={quickDisabled&&!saving} aria-disabled={quickDisabled} onClick={save}>
          {saving ? 'Saving…' : quickLabel}
        </button>
      </div>}
      {saved?.editable && !unavailable && <small>{saved.owner === 'google' ? 'Saved in Lumina’s Google cache' : 'All matching local copies'} · 1 bans playback. A score alone does not prevent Lumina’s routine age and size cleanup; open the image and save it as Permanent to protect it.</small>}
      <div role="status" aria-live="polite" className="photo-comment-status">{unavailable && status === unavailable.reason ? '' : quickStatus}</div>
      {unavailable&&<p role="alert">{unavailable.reason || 'This photo is read-only in quick rating.'}</p>}
      {otherDraft&&<p role="alert">Other edits are retained in the inspector; review them before a quick save.</p>}
      {(unavailable||otherDraft||entry?.latest||entry?.uncertain||entry?.error||blocked)&&<button type="button" className="remote-btn" onClick={onReview}>Review in inspector</button>}
    </section>;
  }
  return <section aria-label="Single-image curation">
    <details key={url} className="photo-curation-disclosure" open={Boolean(entry?.expanded)}
      onToggle={event=>update({type:'expanded',expanded:event.currentTarget.open})}>
      <summary aria-expanded={Boolean(entry?.expanded)} aria-controls={`${id}-fields`}>Edit score / permanent membership</summary>
      <div id={`${id}-fields`}>
        {saved?.owner === 'google'
          ? <p>Saving updates this retained Google cache item in Lumina—not Google Photos. A rating alone does not prevent normal cleanup.</p>
          : compactDeck ? <p>Saving updates all local copies with this URL. Eligible Google photos save only in Lumina’s cache; known external or mixed sources are read-only in these controls. A rating alone does not prevent normal cleanup.</p>
            : <p>Saving updates all matching local copies, or one eligible retained Google cache item in Lumina—not Google Photos. Known external or mixed sources remain read-only in these controls. A rating alone does not prevent normal cleanup.</p>}
        {!compactDeck && <p>Up to 16 drafts survive Remote tab navigation. Reloading or switching to TV View clears them; your browser may warn before reload.</p>}
        {saved&&!saved.editable&&<p role="alert">{saved.reason}</p>}
        {saved&&!compactDeck&&<p>{saved.owner === 'google' ? 'One retained Google cache item.' : `${saved.count} matching saved local occurrences · showing ${saved.occurrences.length}. Row positions are observations and can change; saves affect all matching rows.`}</p>}
        <label htmlFor={`${id}-rating`}>Saved score</label>
        <select id={`${id}-rating`} aria-describedby={aliasWarning ? `${id}-alias-warning` : undefined} value={value('rating')} disabled={!editable||saving}
          onChange={event=>update({type:'edit',field:'rating',value:event.target.value})}>
          <ScoreOptions unchanged="Unknown / mixed · leave unchanged" />
        </select>
        <label htmlFor={`${id}-loved`}>Permanent membership</label>
        <select id={`${id}-loved`} aria-describedby={aliasWarning ? `${id}-alias-warning` : undefined} value={value('loved')} disabled={!editable||saving}
          onChange={event=>update({type:'edit',field:'loved',value:event.target.value})}>
          <option value="unchanged">Unknown / mixed · leave unchanged</option><option value="true">Included</option><option value="false">Not included</option>
        </select>
        {compactDeck ? <>
          <small>Score 1 bans playback and may advance the active image. Removing membership does not delete the photo.</small>
          <details className="deck-curation-help"><summary>Save details{saved ? (saved.owner === 'google' ? ' · Google cache' : ` · ${saved.count} local copies`) : ''}</summary>
            <p>Up to 16 drafts survive Remote tab navigation, including closing the gallery. Reloading or switching to TV View clears them; your browser may warn before reload. Local row positions are observations and can change.</p>
            <small>Unrating does not repair a broken image or change global playback weight. Provider facts and exclusions stay read-only.</small>
            {saved&&<small>{saved.owner === 'google' ? 'One retained Google cache item.' : `Showing ${saved.occurrences.length} of ${saved.count} matching saved local occurrences.`}</small>}
            {saved&&<CurationOccurrences occurrences={saved.occurrences} />}
          </details>
        </> : <>
          <small>Score 1 bans playback and may advance the active image. Unrating does not repair a broken image or change global playback weight. Membership removal does not delete the photo. Provider facts and exclusions stay read-only.</small>
          {saved&&<CurationOccurrences occurrences={saved.occurrences} />}
        </>}
        {aliasWarning && <p id={`${id}-alias-warning`}>{LOCAL_ALIAS_WARNING}</p>}
        <div className="photo-comment-actions">
          <button className="remote-btn" aria-describedby={aliasWarning ? `${id}-alias-warning` : undefined} disabled={(!editable&&!retryOriginal)||busy||!dirty} onClick={save}>Save curation</button>
          <button className="remote-btn" disabled={!canCancelCuration(entry)||(!dirty&&!entry?.error&&!entry?.latest)} onClick={cancel}>Cancel curation edits</button>
          <button className="remote-btn" disabled={busy||blocked} onClick={reload}>Reload saved curation</button>
          {entry?.status==='error'&&<button className="remote-btn" disabled={busy||blocked} onClick={reload}>Retry loading curation</button>}
        </div>
        {entry?.latest&&<div className="photo-comment-conflict">
          <p>{entry.uncertain?'Observed after an unconfirmed save:':'Changed elsewhere. Latest saved curation:'}</p>
          <p>{entry.latest.reason}</p>
          <CurationOccurrences occurrences={entry.latest.occurrences} />
          <button className="remote-btn" disabled={!canReconcileCuration(entry)} onClick={()=>reconcile(false)}>Use latest curation</button>
          <button className="remote-btn" disabled={!canReconcileCuration(entry,true)} onClick={()=>reconcile(true)}>Keep curation draft against latest</button>
          <small>Review, then save explicitly. A newer edit may conflict again.</small>
        </div>}
      </div>
    </details>
    <div role="status" aria-live="polite" className="photo-comment-status">{status}</div>
    {saved?.editable && saved.owner !== 'google' && <OccurrenceEditor url={url} entries={entries} setEntries={setEntries} onSaved={onSaved}
      disabled={busy || dirty || Boolean(entry?.uncertain || entry?.latest)} />}
    {saved?.legacyEditable && curationReady(entry) && !entry.error && !entry.latest && legacyControls}
    {entry?.uncertain&&<small>Fields are locked. Save curation retries the same draft and precondition. You can also reload and review the latest curation before reconciling, or cancel; cancel cannot undo a save that may have succeeded.</small>}
    {entry?.error&&(!entry?.latest||entry?.uncertain)&&<p role="alert">{entry.error} Cancel reloads latest; it cannot undo an uncertain successful save.</p>}
  </section>;
}
