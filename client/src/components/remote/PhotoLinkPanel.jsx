import { useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { requestJson } from '../../api/jsonClient.js';
import { readLocalPreview } from '../../api/photoPreview.js';
import { localReferenceRestartMessage } from '../../state/manualFeedSummary.js';
import { applyPhotoLinkList, changePhotoLinkDraft, changePhotoLinkReview, createPhotoLinkId, dismissPhotoLinkUncertainty, photoLinkBusy, photoLinkPreviewSources, photoLinkUncertain } from '../../state/permanentGallery.js';

const base = '/api/admin/photo-links', manual = '/api/admin/manual-feeds';
const localReferenceFailure = error => error?.status === 503 && error?.payload?.code === 'local-reference-restart-required'
  ? localReferenceRestartMessage : null;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const token = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const revision = value => value === null || uuid(value);
const reference = (value, source) => value && value.source === source && typeof value.id === 'string'
  && value.id.length > 0 && value.id.length <= 1024 && value.id.trim() === value.id && (source !== 'local' || uuid(value.id));
const label = value => typeof value === 'string' && value.length <= 400 && Boolean(value.trim());
const validDescriptions = value => label(value?.local?.title) && label(value?.local?.pool) && label(value?.google?.title);
const request = (path, method = 'GET', body) => requestJson(path, {
  method, body, requireJson:true, redirect:'error', signal:AbortSignal.timeout(15000)
});
const validList = data => data?.capability === 'photo-links-v1' && revision(data.revision)
  && Array.isArray(data.links) && data.links.length <= 10000 && (data.revision !== null || data.links.length === 0)
  && data.links.every(item=>uuid(item?.id) && reference(item.local,'local') && reference(item.google,'google'))
  && new Set(data.links.map(item=>item.id)).size === data.links.length;
const validSavedScore = score => score && typeof score==='object' && !Array.isArray(score)
  && Object.keys(score).length===2 && Object.hasOwn(score,'state') && Object.hasOwn(score,'value')
  && (score.state==='scored' ? Number.isInteger(score.value) && score.value>=1 && score.value<=10
    : ['unrated','unknown'].includes(score.state) && score.value===null);
const savedScoreLabel = score => score.state==='scored' ? `${score.value} / 10`
  : score.state==='unrated' ? 'Unrated' : 'Unknown (invalid saved value)';
const validPreview = data => data?.capability === 'photo-link-preview-v1' && data.status === 'ready'
  && revision(data.revision) && [data.localExpected,data.googleExpected,data.sourcePairFingerprint].every(token)
  && validDescriptions(data.descriptions);
const preparedReference = data => data?.capability === 'local-selection-v1' && reference(data.reference,'local')
  && token(data.sourceExpected) ? {reference:data.reference,sourceExpected:data.sourceExpected} : null;

const LOCAL_PREVIEW_TIMEOUT = 15000;
const disclosureClosed = records => records.some(record=>record.oldValue!==null);

function SelectedPreview({label, src, loading=false, kind='Selected'}) {
  const [failed,setFailed]=useState(false);
  const message=loading ? `Loading ${label.toLowerCase()} preview…` : !src || failed ? `${label} preview unavailable.` : '';
  return <div><strong>{label}</strong><div className="gallery-media">
    {src && !failed && !loading && <img src={src} alt={`${kind} ${label.toLowerCase()} preview`} referrerPolicy="no-referrer"
      onError={()=>setFailed(true)} />}
    <span role="status">{message}</span>
  </div></div>;
}

function LocalSelectedPreview({src,kind='Selected'}) {
  const [view,setView]=useState({url:null,loading:Boolean(src)});
  useEffect(()=>{
    if(!src) return undefined;
    let active=true, objectUrl=null;
    const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),LOCAL_PREVIEW_TIMEOUT);
    readLocalPreview(src,controller.signal).then(blob=>{
      if(!active) return;
      objectUrl=URL.createObjectURL(blob);setView({url:objectUrl,loading:false});
    }).catch(()=>{controller.abort();if(active)setView({url:null,loading:false});})
      .finally(()=>clearTimeout(timeout));
    return ()=>{active=false;clearTimeout(timeout);controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[src]);
  return <SelectedPreview label="Local" src={view.url} loading={view.loading} kind={kind} />;
}

function PhotoLinkReview({preview, draft, approved, onApproval, onSave, allowDisclosureAction}) {
  // ponytail: the comparison resets whenever this review is left; no images load by default.
  const [visible,setVisible]=useState(false), sources=photoLinkPreviewSources(draft,globalThis.location?.origin);
  return <section aria-label="Review photo link">
    <p>Current local record: {preview.descriptions.local.title} · {preview.descriptions.local.pool}. Current Google record: {preview.descriptions.google.title}.</p>
    <p>These labels may have changed since selection and do not prove that the photos are the same. Review the source photos before confirming.</p>
    <p>Showing previews loads images now, which may differ from your earlier selections. Your browser contacts the local source or a derived thumbnail host, which can see your IP address, requested URL and browser origin. Wallhaven or Unsplash addresses may use thumbnail variants. Cookies, HTTP authentication and referrers are omitted; redirects are refused. The Google preview is made only from a locally cached JPEG and does not contact Google.</p>
    <button type="button" aria-expanded={visible} onClick={()=>{if(allowDisclosureAction())setVisible(value=>!value);}}>{visible?'Hide selected previews':'Show selected previews'}</button>
    {visible && <div className="gallery-link-previews">
      <LocalSelectedPreview key={sources.local ?? 'unavailable'} src={sources.local} />
      <SelectedPreview label="Google" src={sources.google} />
    </div>}
    <label><input type="checkbox" checked={approved} onChange={event=>onApproval(event.target.checked)} /> I identify these observations as the same photo</label>
    <button type="button" disabled={!approved} onClick={onSave}>Save link</button>
  </section>;
}

function SavedPairReview({item, revision:expected, disabled, sharedPending, onBusy, allowDisclosureAction}) {
  const [view,setView]=useState(null), [visible,setVisible]=useState(false);
  const open=useRef(null), pending=useRef(null), renderedReview=open.current, statusId=useId();
  const cancel=()=>{
    const current=pending.current;pending.current=null;
    if(current) {clearTimeout(current.timer);current.controller.abort();sharedPending.current=false;onBusy(false);}
  };
  useEffect(()=>()=>{open.current=null;cancel();},[]);
  const toggle=()=>{
    if(open.current) {open.current=null;cancel();setVisible(false);setView(null);return;}
    if(disabled || sharedPending.current || !uuid(expected) || !allowDisclosureAction()) return;
    sharedPending.current=true;onBusy(true);open.current={};
    const controller=new AbortController(), task={controller,timer:setTimeout(()=>controller.abort(),15000)};
    pending.current=task;setView({status:'loading'});
    requestJson(base+'/'+encodeURIComponent(item.id)+'/review',{method:'POST',body:{expected},requireJson:true,redirect:'error',signal:controller.signal})
      .then(data=>{
        const images=data?.previews, googlePath=`/api/google-photos/media/${item.google.id}?w=2560&h=1440`;
        const address=value=>value===null || typeof value==='string' && value.length<=8192;
        if(data?.capability!=='photo-link-saved-review-v1' || data.id!==item.id || data.status!=='ready'
          || !validDescriptions(data.descriptions) || !images || !address(images.local) || !address(images.google)
          || (images.google!==null && (!/^[A-Za-z0-9_-]+$/.test(item.google.id) || images.google!==googlePath))) {
          throw new Error('Invalid saved pair review.');
        }
        if(pending.current!==task || !open.current) return;
        clearTimeout(task.timer);pending.current=null;sharedPending.current=false;onBusy(false);
        setView({status:'ready',descriptions:data.descriptions,sources:photoLinkPreviewSources({
          local:{url:images.local},google:{url:images.google}
        },globalThis.location?.origin)});
      }).catch(()=>{
        if(pending.current!==task || !open.current) return;
        clearTimeout(task.timer);pending.current=null;sharedPending.current=false;onBusy(false);setView({status:'error'});
      });
  };
  const status={
    loading:'Checking current source records…',
    ready:'Saved pair ready for review.',
    error:'This saved pair could not be reviewed. Show saved links and check the sources again.'
  }[view?.status] ?? '';
  return <>
    <button type="button" aria-expanded={Boolean(view)} aria-disabled={disabled && !view} aria-describedby={view?.status==='loading' ? statusId : undefined} onClick={toggle}>
      {view?'Close saved pair review':'Review saved pair'}
    </button>
    <section aria-label={view ? 'Saved link source preview' : undefined}>
      <span id={statusId} role="status">{status}</span>
      {view?.status==='ready' && <>
        <p>Current local record: {view.descriptions.local.title} · {view.descriptions.local.pool}. Current Google record: {view.descriptions.google.title}.</p>
        <p>These are current observations, not proof of photo or account identity. They may change after this check.</p>
        <p>Showing previews contacts the local source or a derived thumbnail host, which can see your IP address, requested URL and browser origin. Wallhaven or Unsplash addresses may use thumbnail variants. Cookies, HTTP authentication and referrers are omitted; redirects are refused. The Google preview uses only a locally cached thumbnail, which may be unavailable or stale.</p>
        {/* ponytail: a stale click cannot opt in after this review closes or reopens. */}
        <button type="button" aria-expanded={visible} onClick={()=>{if(renderedReview && open.current===renderedReview && allowDisclosureAction())setVisible(value=>!value);}}>{visible?'Hide linked previews':'Show linked previews'}</button>
        {visible && <div className="gallery-link-previews">
          <LocalSelectedPreview key={view.sources.local ?? 'unavailable'} src={view.sources.local} kind="Linked" />
          <SelectedPreview label="Google" src={view.sources.google} kind="Linked" />
        </div>}
      </>}
    </section>
  </>;
}

// A separate opt-in read never requests image addresses or changes either score.
function SavedScoreComparison({item, revision:expected, disabled, sharedPending, onBusy, allowDisclosureAction}) {
  const [view,setView]=useState(null), pending=useRef(null), statusId=useId();
  const release=task=>{
    if(pending.current!==task) return false;
    pending.current=null;clearTimeout(task.timer);
    sharedPending.current=false;onBusy(false);
    return true;
  };
  const cancel=()=>{
    const task=pending.current;
    if(task && release(task)) task.controller.abort();
  };
  useEffect(()=>()=>cancel(),[]);
  const settle=(task,next)=>{
    if(pending.current!==task) return;
    if(!allowDisclosureAction()) {cancel();return;}
    if(performance.now()>=task.deadline) next={status:'error'};
    if(release(task)) setView(next);
  };
  const toggle=()=>{
    if(view) {cancel();setView(null);return;}
    if(disabled || sharedPending.current || !uuid(expected) || !allowDisclosureAction()) return;
    const controller=new AbortController(), task={controller,timer:null,deadline:performance.now()+15000};
    pending.current=task;sharedPending.current=true;onBusy(true);setView({status:'loading'});
    task.timer=setTimeout(()=>{controller.abort();settle(task,{status:'error'});},15000);
    requestJson(base+'/'+encodeURIComponent(item.id)+'/compare-scores',{method:'POST',body:{expected},requireJson:true,redirect:'error',signal:controller.signal})
      .then(data=>{
        const scores=data?.scores;
        if(data?.capability!=='photo-link-scores-v1' || data.id!==item.id || data.status!=='ready'
          || !validDescriptions(data.descriptions) || !scores || typeof scores!=='object' || Array.isArray(scores)
          || Object.keys(scores).length!==2 || !validSavedScore(scores.local) || !validSavedScore(scores.google)) {
          throw new Error('Invalid saved score comparison.');
        }
        settle(task,{status:'ready',descriptions:data.descriptions,scores});
      }).catch(()=>settle(task,{status:'error'}));
  };
  const status={loading:'Checking saved scores…',ready:'Saved scores ready to compare.',
    error:'Saved scores could not be compared. Show saved links and check the sources again.'}[view?.status] ?? '';
  return <>
    <button type="button" aria-expanded={Boolean(view)} aria-disabled={disabled && !view}
      aria-describedby={view?.status==='loading' ? statusId : undefined} onClick={toggle}>
      {view?'Close score comparison':'Compare saved scores'}
    </button>
    <div role={view ? 'region' : undefined} aria-label={view ? 'Saved score comparison' : undefined}>
      <span id={statusId} role="status">{status}</span>
      {view?.status==='ready' && <>
        <p>Current local record: {view.descriptions.local.title} · {view.descriptions.local.pool}. Current Google record: {view.descriptions.google.title}.</p>
        <p>Saved score in local record: {savedScoreLabel(view.scores.local)}</p>
        <p>Saved score in Lumina’s Google cache: {savedScoreLabel(view.scores.google)}</p>
        <p>These are point-in-time saved values, not proof of identity or who set them. The cache may be stale; this check does not contact Google.</p>
      </>}
    </div>
  </>;
}

export default function PhotoLinkPanel({session, pending}) {
  const [state,setState]=session, [page,setPage]=useState(0), [disclosureEpoch,setDisclosureEpoch]=useState(0),
    [savedReviewEpoch,setSavedReviewEpoch]=useState(0), listHeading=useRef(null), disclosure=useRef(null), disclosureObserver=useRef(null);
  const {draft,phase,prepared,preview,links,notice}=state;
  const busy=photoLinkBusy(state), uncertain=photoLinkUncertain(state);
  const setPreviewBusy = value => setState(old=>({...old,previewBusy:value}));
  useEffect(()=>{
    const element=disclosure.current;
    if(!element) return undefined;
    // ponytail: one native observer owns disclosure-close invalidation.
    const observer=new MutationObserver(records=>{
      if(disclosureClosed(records)) flushSync(()=>setDisclosureEpoch(value=>value+1));
    });
    disclosureObserver.current=observer;
    observer.observe(element,{attributes:true,attributeFilter:['open'],attributeOldValue:true});
    return ()=>{disclosureObserver.current=null;observer.disconnect();};
  },[]);
  const allowDisclosureAction=()=>{
    const observer=disclosureObserver.current;
    if(!observer || !disclosure.current?.open) return false;
    // A stale click can run before the observer callback; inspect its queued records first.
    if(disclosureClosed(observer.takeRecords())) {
      flushSync(()=>setDisclosureEpoch(value=>value+1));return false;
    }
    return true;
  };
  useEffect(()=>{if(notice==='Link removed.')listHeading.current?.focus();},[notice]);
  // ponytail: commit discrete choices before another action can use their old render.
  const applyImmediately = update => {if(!pending.current)flushSync(()=>setState(update));};
  const change = action => applyImmediately(old=>changePhotoLinkDraft(old,action));
  const run = async (nextPhase, work, success, failure, extra={}) => {
    if (pending.current) return;
    const epoch=state.epoch;pending.current=true;
    try {
      flushSync(()=>setState(old=>old.epoch===epoch ? {...old,...extra,pendingFromUncertain:photoLinkUncertain(old),phase:nextPhase,notice:''} : old));
      const result=await work();
      flushSync(()=>setState(old=>old.epoch === epoch ? {...success(old,result),pendingFromUncertain:false} : old));
    } catch (error) {
      flushSync(()=>setState(old=>old.epoch === epoch ? {...failure(old,error),pendingFromUncertain:false} : old));
    } finally { pending.current=false; }
  };
  const localRequest = async existingOnly => {
    const data=await request(manual+'/prepare-local-selection','POST',{scope:draft.local.observedScopeId,url:draft.local.url,
      ...(existingOnly ? {existingOnly:true} : {})});
    const result=preparedReference(data);if(!result)throw new Error('Unconfirmed local reference.');return result;
  };
  const checkLocal = () => {
    const wasUncertain=phase==='prepare-uncertain';
    return run('checking',()=>localRequest(true),
      (old,result)=>({...old,phase:'local-ready',prepared:result,notice:'Local reference checked. No link saved.'}),
      (old,error)=>error?.status===409 && !wasUncertain
        ? {...old,phase:'needs-local',notice:'No safe existing local reference was confirmed.'}
        : {...old,phase:wasUncertain?'prepare-uncertain':'idle',notice:localReferenceFailure(error) ?? 'Local reference could not be checked. Review the photo before trying again.'});
  };
  const prepareLocal = () => run('preparing',()=>localRequest(false),
    (old,result)=>({...old,phase:'local-ready',prepared:result,notice:'Local reference prepared. No link saved.'}),
    (old,error)=>({...old,phase:'prepare-uncertain',notice:localReferenceFailure(error) ?? 'Preparation was not confirmed; a local reference may have been saved. Check it before trying again.'}));
  const review = () => run('reviewing',async()=>{
    const google=await request(manual+'/resolve-google-selection','POST',{
      observations:[{scope:draft.google.observedScopeId,url:draft.google.url}]
    });
    if(google?.capability!=='google-selection-v1' || !Array.isArray(google.members) || google.members.length!==1
      || !reference(google.members[0],'google')) throw new Error('Google reference unavailable.');
    const current=await request(base+'/preview','POST',{local:prepared.reference,google:google.members[0]});
    if(!validPreview(current) || current.localExpected!==prepared.sourceExpected) throw new Error('Source changed.');
    return {...current,google:google.members[0]};
  },(old,result)=>({...old,phase:'ready',preview:result,approved:false,notice:'Review the current source records before saving.'}),
    old=>({...old,phase:'idle',prepared:null,preview:null,approved:false,notice:'The pair could not be safely reviewed. Check the local reference and try again.'}));
  const sendAttempt = (attempt, wasUncertain = false) => run('saving',async()=>{
    const data=await request(base,'POST',attempt);
    if(data?.capability!=='photo-link-save-v1' || data.id!==attempt.link.id
      || !['created','existing'].includes(data.status) || !uuid(data.revision)) throw new Error('Unconfirmed link.');
    return data;
  },(old,result)=>({...old,phase:'saved',attempt:null,preview:null,approved:false,links:null,
    notice:result.status==='existing'?'The identical link is present; its writer is not established.':'Link saved.'}),
    (old,error)=>!wasUncertain && error?.status===409 && ['conflict','duplicate','full','source-changed'].includes(error?.payload?.code)
      ? {...old,phase:'idle',attempt:null,preview:null,prepared:null,approved:false,
        notice:error.payload.code==='duplicate' ? 'These source references already have a saved link. Show saved links to review it.'
          : 'The sources or link list changed. Check and review the pair again.'}
      : {...old,phase:'save-uncertain',attempt,notice:'Link save was not confirmed and may have completed. Check saved links before doing anything else.'}, {attempt});
  const save = () => {
    if(!preview || !state.approved || !prepared) return;
    const id=createPhotoLinkId(globalThis.crypto);
    if(!uuid(id)) {setState(old=>({...old,notice:'A secure link ID could not be created. No link was saved.'}));return;}
    const attempt={link:{id,local:prepared.reference,google:preview.google,
      sourcePairFingerprint:preview.sourcePairFingerprint},expected:preview.revision,
      localExpected:preview.localExpected,googleExpected:preview.googleExpected};
    return sendAttempt(attempt);
  };
  const showLinks = () => {
    if(pending.current) return;
    flushSync(()=>setSavedReviewEpoch(value=>value+1));
    setPage(0);
    const previous=phase;
    return run('listing',async()=>{const data=await request(base);if(!validList(data))throw new Error('Invalid link list.');return data;},
      (old,data)=>applyPhotoLinkList(old,data,previous),
      old=>({...old,links:null,sourceStatuses:{},removeId:previous==='unlink-uncertain'?old.removeId:null,unlinkVerified:false,
        phase:uncertain?previous:previous==='saved'?'saved':old.preview?'ready':old.prepared?'local-ready':'idle',
        notice:uncertain?'Saved links could not be read. The earlier change is still unconfirmed and may have completed.'
          :'Saved links could not be read. No change was made.'}),
      {sourceStatuses:{},...(previous!=='unlink-uncertain' ? {removeId:null,unlinkVerified:false} : {})});
  };
  const checkStatus = id => {
    if(pending.current) return;
    flushSync(()=>setSavedReviewEpoch(value=>value+1));
    const previous=phase, previousNotice=notice, sourceStatuses={...state.sourceStatuses};
    delete sourceStatuses[id];
    return run('listing',async()=>{
      const data=await request(base+'/'+encodeURIComponent(id)+'/status');
      if(data?.capability!=='photo-link-status-v1' || data.id!==id || !['observed','needs-review'].includes(data.status)
        || (data.descriptions!==null && !validDescriptions(data.descriptions))
        || (data.status==='observed' && !data.descriptions)) throw new Error('Invalid source status.');
      return {status:data.status,descriptions:data.descriptions};
    },(old,status)=>({...old,phase:previous,notice:previousNotice,sourceStatuses:{...old.sourceStatuses,[id]:status}}),
    old=>({...old,phase:previous,notice:[previousNotice,'Source status could not be checked. No link was changed.'].filter(Boolean).join(' ')}),
    {sourceStatuses});
  };
  const unlink = () => {
    const id=state.removeId, expected=state.revision, observed=state.sourceStatuses[id];
    if(!uuid(id) || (!(observed?.status==='observed' && validDescriptions(observed.descriptions)) && !state.unlinkVerified)) return;
    return run('removing',async()=>{
      const data=await request(base+'/'+encodeURIComponent(id),'DELETE',{expected});
      if(data?.capability!=='photo-link-remove-v1' || data.id!==id || !['removed','missing'].includes(data.status)
        || !uuid(data.revision)) throw new Error('Unconfirmed unlink.');
      return data;
    },old=>({...old,phase:old.prepared?'local-ready':'idle',preview:null,approved:false,links:null,removeId:null,unlinkVerified:false,notice:'Link removed.'}),
      (old,error)=>error?.status===409 && error?.payload?.code==='conflict' ? {...old,phase:'idle',links:null,removeId:null,notice:'The link list changed. Show saved links again.'}
        : {...old,phase:'unlink-uncertain',notice:'Link removal was not confirmed and may have completed. Check saved links.'});
  };
  const dismiss = () => applyImmediately(old=>dismissPhotoLinkUncertainty(old,pending.current));
  const changeReview = action => applyImmediately(old=>changePhotoLinkReview(old,action,pending.current));
  const currentPage=Math.min(page,Math.max(0,Math.ceil((links?.length ?? 0)/20)-1));
  const visible=links?.slice(currentPage*20,currentPage*20+20) ?? [];
  return <details className="gallery-photo-links" ref={disclosure}>
    <summary>Photo links</summary>
    <p>Choose one local and one retained Google observation in their inspectors. A link is your assertion, not proof of identity. It does not copy notes or ratings, protect media from cleanup, or confirm provider access.</p>
    <p>Local: {draft.local ? `${draft.local.title} · ${draft.local.pool}` : 'Not selected'}{draft.local && <button type="button" disabled={busy||uncertain} onClick={()=>change({type:'remove',source:'local'})}>Remove local choice</button>}</p>
    <p>Google: {draft.google ? draft.google.title : 'Not selected'}{draft.google && <button type="button" disabled={busy||uncertain} onClick={()=>change({type:'remove',source:'google'})}>Remove Google choice</button>}</p>
    {draft.local && draft.google && !prepared && !busy && !['save-uncertain','unlink-uncertain'].includes(phase)
      && <button type="button" onClick={checkLocal}>Check local reference</button>}
    {phase==='needs-local' && <p>A reference may be added to the local photo even if you never save the link. Ambiguous or unsupported photos are refused. <button type="button" onClick={prepareLocal}>Prepare local reference</button></p>}
    {prepared && draft.google && !uncertain && <button type="button" aria-disabled={busy} onClick={review}>Review pair</button>}
    {preview && phase==='ready' && <PhotoLinkReview key={disclosureEpoch} preview={preview} draft={draft} approved={state.approved}
      onApproval={approved=>applyImmediately(old=>old.phase==='ready'?{...old,approved}:old)} onSave={save} allowDisclosureAction={allowDisclosureAction} />}
    {notice && <p role={uncertain?'alert':'status'}>{notice}</p>}
    {phase==='save-uncertain' && state.attempt && <button type="button" onClick={()=>sendAttempt(state.attempt,true)}>Retry identical save</button>}
    {uncertain && <button type="button" disabled={busy} onClick={dismiss}>Dismiss uncertainty after review</button>}
    <h4 ref={listHeading} tabIndex={-1}>Saved photo links</h4>
    <p>Source reference IDs identify records, not confirmed photos. Earlier links may need review or have unavailable sources. Reviewing a saved pair sends its current source addresses to this browser; images load only if requested. Refreshing the list or checking a source status closes saved-pair previews.</p>
    {/* Keep focus on read actions while the shared pending guard prevents repeated reads. */}
    <button type="button" aria-disabled={busy} onClick={showLinks}>{uncertain?'Check saved links':'Show saved links'}</button>
    {links && <><p>{links.length} saved link{links.length===1?'':'s'}.</p>
      <ol aria-label="Saved photo links">{visible.map(item=><li key={item.id}>
        <p>Local reference: <code>{item.local.id}</code><br />Google reference: <code>{item.google.id}</code></p>
        <SavedPairReview key={`${item.id}:${state.revision}:${disclosureEpoch}:${savedReviewEpoch}`} item={item} revision={state.revision} disabled={busy} sharedPending={pending} onBusy={setPreviewBusy} allowDisclosureAction={allowDisclosureAction} />
        <SavedScoreComparison key={`scores:${item.id}:${state.revision}:${disclosureEpoch}:${savedReviewEpoch}`} item={item} revision={state.revision} disabled={busy} sharedPending={pending} onBusy={setPreviewBusy} allowDisclosureAction={allowDisclosureAction} />
        <button type="button" aria-disabled={busy} onClick={()=>checkStatus(item.id)}>Check source status</button>
        {state.sourceStatuses[item.id] && <><p role="status">{state.sourceStatuses[item.id].status==='needs-review'
          ? 'Needs review: a source changed or is unavailable.'
          : 'Sources observed at the last check; this does not prove photo or account identity.'}</p>
          {state.sourceStatuses[item.id].descriptions && <p>Current local record: {state.sourceStatuses[item.id].descriptions.local.title} · {state.sourceStatuses[item.id].descriptions.local.pool}. Current Google record: {state.sourceStatuses[item.id].descriptions.google.title}.</p>}</>}
        <button type="button" disabled={busy||uncertain} onClick={()=>changeReview({type:'open',id:item.id,revision:state.revision})}>Review unlink</button>
        {state.removeId===item.id && !uncertain && <div><p>Remove this link only? Photo records, notes and ratings stay unchanged.</p>
          {state.sourceStatuses[item.id]?.descriptions && <p>Last checked local: {state.sourceStatuses[item.id].descriptions.local.title} · {state.sourceStatuses[item.id].descriptions.local.pool}. Google: {state.sourceStatuses[item.id].descriptions.google.title}.</p>}
          {!(state.sourceStatuses[item.id]?.status==='observed' && state.sourceStatuses[item.id]?.descriptions) && <label><input type="checkbox" checked={state.unlinkVerified} onChange={event=>changeReview({type:'verify',id:item.id,revision:state.revision,value:event.target.checked})} /> I verified these exact source reference IDs</label>}
          <button type="button" disabled={busy || (!(state.sourceStatuses[item.id]?.status==='observed' && state.sourceStatuses[item.id]?.descriptions) && !state.unlinkVerified)} onClick={unlink}>Confirm unlink</button>
          <button type="button" disabled={busy} onClick={()=>changeReview({type:'cancel',id:item.id,revision:state.revision})}>Cancel unlink</button></div>}
      </li>)}</ol>
      <nav aria-label="Saved link pages"><button type="button" disabled={busy||currentPage<=0} onClick={()=>{if(!pending.current)setPage(currentPage-1);}}>Previous links</button>
        <button type="button" disabled={busy||(currentPage+1)*20>=links.length} onClick={()=>{if(!pending.current)setPage(currentPage+1);}}>Next links</button></nav>
    </>}
  </details>;
}
