import { useEffect, useRef, useState } from 'react';

// A preview may include a bounded listing plus two bounded image reads.
const REVIEW_ACTION_TIMEOUT_MS = 95000;

// The socket owns the short-lived review; releasing it never replays a save.
const releaseReview = owner => {
  if (!owner) return;
  owner.urls.forEach(url => URL.revokeObjectURL(url));
  if (owner.popup && !owner.popup.closed) owner.popup.close();
  if (owner.socket?.connected) owner.socket.emit('google-photos-review-cancel',owner.id,() => {});
};
const imageBytes = value => {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value)
    : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer,value.byteOffset,value.byteLength) : null;
  return bytes && bytes.byteLength > 0 && bytes.byteLength <= 2 * 1024 * 1024 ? bytes : null;
};
// The server supplies normalized UTC dates; unrecognized shapes stay unknown.
const creationDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
const validBatch = value => value?.ok === true && Number.isInteger(value.addedCount) && value.addedCount >= 0
  && Number.isInteger(value.nonPhotoCount) && value.nonPhotoCount >= 0 && Array.isArray(value.reviewIndexes)
  && value.reviewIndexes.every(index => Number.isInteger(index) && index >= 0 && index < 2000)
  && new Set(value.reviewIndexes).size === value.reviewIndexes.length
  && value.addedCount + value.nonPhotoCount + value.reviewIndexes.length <= 2000
  && ['pending','not-started','unavailable'].includes(value.localStatus)
  && ['announced','not-selected','not-needed','unavailable'].includes(value.feedStatus);

const validRecoveryScan = value => value?.ok === true && Number.isInteger(value.total) && value.total >= 0 && value.total <= 2000
  && Number.isInteger(value.unchecked) && value.unchecked >= 0 && Array.isArray(value.indexes)
  && value.indexes.length + value.unchecked <= value.total
  && value.indexes.every((index,position) => Number.isInteger(index) && index >= 0 && index < value.total
    && (position === 0 || value.indexes[position-1] < index));

export default function GooglePhotosReview({ socket }) {
  const [view,setView] = useState({phase:'idle'}), current = useRef(null);
  useEffect(() => {
    if (!socket) return undefined;
    const disconnected = () => {
      const owner = current.current;
      if (!owner) return;
      current.current = null;
      const uncertain = ['batch','confirm'].includes(owner.inFlight);
      releaseReview(owner);
      setView({phase:'idle',notice:uncertain
        ? 'Connection lost during a save. It may have completed; check Gallery before starting again.'
        : 'Review disconnected. No further selection was submitted.'});
    };
    socket.on('disconnect',disconnected);
    return () => {
      socket.off('disconnect',disconnected);
      const owner = current.current; current.current = null; releaseReview(owner);
    };
  },[socket]);

  const close = notice => {
    const owner = current.current; current.current = null; releaseReview(owner);
    setView({phase:'idle',notice});
  };
  const send = (owner,event,args = [],timeout = 15000,kind = 'read') => new Promise(resolve => {
    if (current.current !== owner || !socket?.connected || owner.inFlight) { resolve(null); return; }
    owner.inFlight = kind;
    try {
      socket.timeout(timeout).emit(event,owner.id,...args,(error,response) => {
        owner.inFlight = null;
        resolve(current.current !== owner ? null : error ? {transportFailure:true} : (response ?? {}));
      });
    } catch { owner.inFlight = null; resolve({transportFailure:true}); }
  });
  const start = async () => {
    if (current.current || !socket?.connected || !globalThis.crypto?.randomUUID) {
      setView({phase:'idle',notice:'Connect to Lumina before starting a review.'}); return;
    }
    const popup = window.open('about:blank','_blank');
    if (!popup) { setView({phase:'idle',notice:'Allow pop-ups to open Google Photos.'}); return; }
    const owner = {id:globalThis.crypto.randomUUID(),socket,popup,urls:[],inFlight:null};
    current.current = owner; setView({phase:'opening'});
    const result = await send(owner,'google-photos-review-start');
    if (!result) return;
    if (result.ok === false && result.reason === 'review-unavailable') {
      close('Reviewed import is unavailable. Check local photo data and any configured manual-feed setup, then try again. No photos were selected.'); return;
    }
    try {
      const picker = new URL(result.pickerUrl);
      if (!result.ok || picker.origin !== 'https://photos.google.com' || picker.username || picker.password || popup.closed) throw new Error('Picker unavailable');
      popup.opener = null; popup.location.replace(picker.href); owner.popup = null;
      setView({phase:'selecting',manualFeedInventory:result.manualFeedInventory,acknowledgeUnknownManualFeeds:false});
    } catch { close('The Google selection could not start. Try again.'); }
  };
  const saveNew = async () => {
    const owner=current.current, unconfigured=view.manualFeedInventory === 'unconfigured';
    if (!owner || owner.inFlight || (unconfigured && !view.acknowledgeUnknownManualFeeds)) return;
    setView(previous=>({...previous,phase:'saving-new'}));
    const options=unconfigured ? [{acknowledgeUnknownManualFeeds:true}] : [];
    const result=await send(owner,'google-photos-review-confirm-new-batch',options,75000,'batch');
    if (!result) return;
    if (result.transportFailure || result.uncertain || typeof result.ok !== 'boolean' || (result.ok && !validBatch(result))) {
      setView({phase:'uncertain'}); return;
    }
    if (!validBatch(result)) { setView(previous=>({...previous,phase:'selecting',notice:'Selection is not ready or its owners are unavailable. Finish selecting, then try again.'})); return; }
    setView(previous=>({...previous,phase:'list',remaining:[...result.reviewIndexes],addedCount:result.addedCount,
      nonPhotoCount:result.nonPhotoCount,localStatus:result.localStatus,feedStatus:result.feedStatus}));
  };
  const preview = async (index = view.remaining?.[0], recoveryOnly = view.mode === 'recovery') => {
    const owner=current.current;
    if (!owner || owner.inFlight || !Number.isInteger(index)) return;
    setView(old=>({...old,phase:'loading-preview',notice:null}));
    const event=recoveryOnly && view.recoveryFiltered ? 'google-photos-review-preview-match' : 'google-photos-review-preview';
    const result=await send(owner,event,[index],REVIEW_ACTION_TIMEOUT_MS);
    if (!result) return;
    const selected=imageBytes(result.preview), old=imageBytes(result.legacy?.preview), legacy=result.legacy;
    const validTotal=Number.isInteger(result.total) && result.total >= 1 && result.total <= 2000 && index < result.total;
    if (recoveryOnly && result.ok && validTotal && view.recoveryTotal !== undefined && result.total !== view.recoveryTotal) {
      setView(previous=>({...previous,phase:'selection-changed',notice:'The selection count changed. Close this review and start again. Earlier associations may already be saved.'})); return;
    }
    if (!result.ok || result.index !== index || (recoveryOnly && !validTotal) || !selected || !legacy || typeof legacy.comparisonReady !== 'boolean'
      || !['present','absent'].includes(legacy.cache) || !['absent','empty','nonempty'].includes(legacy.media)
      || !['available','unavailable','not-present'].includes(legacy.previewStatus)
      || (legacy.previewStatus === 'available' && !old) || (legacy.localConflict !== undefined && typeof legacy.localConflict !== 'boolean')) {
      setView(previous=>({...previous,phase:'list',notice:recoveryOnly
        ? view.recoveryTotal === undefined
          ? 'The first comparison or selection count is unavailable. Try again or close the review.'
          : 'That comparison is unavailable; the selection may have changed or the session expired. Retry, skip this position, or start a new review.'
        : 'That comparison is unavailable. Try again or skip it.'})); return;
    }
    owner.urls.forEach(url=>URL.revokeObjectURL(url)); owner.urls=[];
    try {
      const incoming=URL.createObjectURL(new Blob([selected],{type:'image/jpeg'})); owner.urls.push(incoming);
      const previous=old ? URL.createObjectURL(new Blob([old],{type:'image/jpeg'})) : null;
      if (previous) owner.urls.push(previous);
      setView(value=>({...value,...(recoveryOnly && value.recoveryTotal === undefined
        ? {recoveryTotal:result.total,remaining:Array.from({length:result.total},(_,i)=>i)} : {}),
      phase:'review',missingAcknowledged:recoveryOnly && value.missingAcknowledged === true,comparison:{index,incoming,previous,
        canAssociate:!recoveryOnly && legacy.localConflict !== true && legacy.comparisonReady && legacy.media === 'nonempty' && Boolean(previous),
        canRecover:legacy.localConflict !== true && legacy.recoveryReady === true && legacy.media === 'absent' && !previous
          && (!recoveryOnly || (legacy.cache === 'present' && legacy.feedInventory === 'available')),
        rowless:legacy.cache === 'absent',localConflict:legacy.localConflict === true,commentPresent:legacy.commentPresent === true,
        savedCreationDay:creationDay(legacy.creationDates?.saved),selectedCreationDay:creationDay(legacy.creationDates?.selected),
        memberships:Array.isArray(legacy.memberships) ? legacy.memberships.filter(item=>typeof item?.name === 'string' && Number.isInteger(item.position)) : []}}));
    } catch {
      owner.urls.forEach(url=>URL.revokeObjectURL(url));owner.urls=[];
      setView(previous=>({...previous,phase:'list',notice:'That comparison could not be displayed.'}));
    }
  };
  const checkRecovery = () => {
    const owner=current.current;
    if (!owner || owner.inFlight || view.manualFeedInventory === 'unconfigured') return;
    setView(previous=>({...previous,mode:'recovery',recoveryFiltered:false,recoveryTotal:undefined,remaining:[0]}));
    void preview(0,true);
  };
  const findRecoveryMatches = async () => {
    const owner=current.current;
    if (!owner || owner.inFlight || view.manualFeedInventory === 'unconfigured') return;
    setView(previous=>({...previous,phase:'scanning',notice:null}));
    const result=await send(owner,'google-photos-review-find-missing',[],REVIEW_ACTION_TIMEOUT_MS);
    if (!result) return;
    if (!validRecoveryScan(result)) {
      setView(previous=>({...previous,phase:'selecting',notice:'Possible matches could not be checked. Try again or review all selections.'})); return;
    }
    const unchecked=result.unchecked ? ` ${result.unchecked} saved ${result.unchecked === 1 ? 'file could' : 'files could'} not be checked.` : '';
    if (!result.indexes.length) {
      setView(previous=>({...previous,phase:'selecting',notice:`No possible missing-file matches were found.${unchecked} You can review all selections.`})); return;
    }
    setView(previous=>({...previous,phase:'list',mode:'recovery',recoveryFiltered:true,recoveryTotal:result.total,
      remaining:result.indexes,notice:`Found ${result.indexes.length} possible missing-file ${result.indexes.length === 1 ? 'match' : 'matches'}.${unchecked} Review each before deciding.`}));
  };
  const skip = notice => {
    const owner=current.current;if (!owner) return;
    owner.urls.forEach(url=>URL.revokeObjectURL(url));owner.urls=[];
    setView(previous=>({...previous,phase:'list',remaining:previous.remaining.slice(1),comparison:null,notice}));
  };
  const associate = async () => {
    const owner=current.current,comparison=view.comparison;
    if (!owner || !(comparison?.canAssociate || (comparison?.canRecover && view.missingAcknowledged))) return;
    setView(previous=>({...previous,phase:'saving-existing'}));
    const result=await send(owner,'google-photos-review-confirm-existing',[comparison.index,Boolean(comparison.canRecover)],REVIEW_ACTION_TIMEOUT_MS,'confirm');
    if (!result) return;
    if (result.transportFailure || result.uncertain || typeof result.ok !== 'boolean' || (result.ok && (result.localStatus !== 'existing' || result.undoAvailable !== true))) {
      setView({phase:'uncertain'}); return;
    }
    if (!result.ok) { owner.urls.forEach(url=>URL.revokeObjectURL(url));owner.urls=[]; setView(previous=>({...previous,phase:'list',comparison:null,notice:'The comparison changed. Review it again before saving.'})); return; }
    skip('Source associated. In Gallery, choose Google Photos · retained cache, clear other filters, then sort by Pending source decisions first to keep or undo.');
  };
  const busy = ['opening','saving-new','scanning','loading-preview','saving-existing'].includes(view.phase);
  return <section aria-label="Review Google Photos selection">
    <h4>Review a Google Photos selection</h4>
    <p>New photos can be added together. Existing photos, notes and feed references require a separate decision. A preview does not prove photo or account identity.</p>
    <p>Playback follows the Google Photos pool policy. This reviewed import preserves existing cache files; it does not perform the older automatic disk cleanup.</p>
    <p>If you leave or disconnect while saving, the result may be unconfirmed. Check Gallery before starting again.</p>
    {view.notice && <p role="status">{view.notice}</p>}
    {view.phase === 'idle' && <button type="button" onClick={start}>Choose photos with review</button>}
    {busy && <p role="status">{view.phase === 'opening' ? 'Opening Google Photos…' : view.phase === 'scanning' ? 'Checking selected photos…' : view.phase === 'loading-preview' ? 'Loading comparison…' : 'Saving selection…'}</p>}
    {view.phase === 'selecting' && <>
      {view.manualFeedInventory === 'unconfigured' && <>
        <p>Manual feeds are not configured, so Lumina cannot check old manual-feed references. If an old feed store is reattached later, a matching reference could point to a selected photo.</p>
        <label><input type="checkbox" checked={view.acknowledgeUnknownManualFeeds === true} onChange={event=>setView(previous=>({...previous,acknowledgeUnknownManualFeeds:event.target.checked}))} /> I understand old manual-feed references cannot be checked.</label>
      </>}
      <p>For missing saved photos, select photos in Google. Review each separately; this check does not add new photos. The review session lasts up to five minutes. If the selection changes, close and start a new review; changes are not always detected.</p>
      <p>Find possible missing-file matches first, or review every selection. Matching uses saved IDs and local-file checks; it does not prove identity or change photos. Some matches may be ineligible.</p>
      <button type="button" disabled={view.manualFeedInventory === 'unconfigured'} onClick={findRecoveryMatches}>Find possible missing matches</button>
      <button type="button" disabled={view.manualFeedInventory === 'unconfigured'} onClick={checkRecovery}>Review selected photos for recovery</button>
      {view.manualFeedInventory === 'unconfigured' && <p>This check requires an available saved-feed inventory.</p>}
      <button type="button" disabled={view.manualFeedInventory === 'unconfigured' && !view.acknowledgeUnknownManualFeeds} onClick={saveNew}>Add new photos and review existing</button>
    </>}
    {view.phase === 'list' && <>
      {view.mode === 'recovery' ? <p>This check does not add new photos.</p> : <p>{view.addedCount} {view.manualFeedInventory === 'unconfigured' ? `${view.addedCount === 1 ? 'photo' : 'photos'} with no known local history` : view.addedCount === 1 ? 'new photo' : 'new photos'} recorded. {view.localStatus === 'pending' ? 'Downloads are pending.' : view.localStatus === 'unavailable' ? 'Downloads could not be started.' : ''}
        {' '}{view.nonPhotoCount} non-photo {view.nonPhotoCount === 1 ? 'item' : 'items'} skipped.
        {' '}{view.feedStatus === 'announced' ? 'An active-feed update was sent.' : view.feedStatus === 'unavailable' ? 'The active-feed update was not confirmed; reload or reselect it.' : ''}</p>}
      {view.manualFeedInventory === 'unconfigured' && view.remaining.length > 0 && <p>Existing overlaps need a separate decision; old manual-feed references remain unchecked.</p>}
      {view.remaining.length ? <>{view.mode === 'recovery' && view.recoveryTotal === undefined
        ? <p>Selection count is not yet confirmed.</p>
        : view.mode === 'recovery' ? <p>{view.remaining.length} {view.recoveryFiltered ? 'possible match' : 'original selection position'}{view.remaining.length === 1 ? ' remains' : 's remain'}.</p>
          : <p>{view.remaining.length} {view.remaining.length === 1 ? 'selection needs' : 'selections need'} review.</p>}
        <button type="button" onClick={()=>preview()}>Review selection {view.remaining[0]+1}</button>
        {(view.mode !== 'recovery' || view.recoveryTotal !== undefined) && <button type="button" onClick={() => skip('This selection was skipped; no change was made for it.')}>Skip this selection</button>}</>
        : <p>{view.mode === 'recovery' ? 'There are no more selection positions to review.' : 'There are no more selections to review.'}</p>}
    </>}
    {view.phase === 'review' && <div>
      {view.mode === 'recovery' && <p>Selection {view.comparison.index+1} of {view.recoveryTotal}. Selections may be repeated or missed if Google changes their order or count. Changes after preview are not always detected; close and start a new review if you change your selection.</p>}
      <p>Compare the selected image with the saved image. Similarity alone does not prove they are the same photo.</p>
      {view.manualFeedInventory === 'unconfigured' && <p>Old manual-feed references could point to this source if a feed store is reattached later.</p>}
      <div className="google-review-previews">
        <figure><img src={view.comparison.incoming} alt="Selected Google photo preview" /><figcaption>Selected in Google</figcaption></figure>
        {view.comparison.previous ? <figure><img src={view.comparison.previous} alt="Existing local photo preview" /><figcaption>Existing local image</figcaption></figure>
          : !view.comparison.canRecover && <p>The existing image is unavailable; this selection cannot be associated here.</p>}
      </div>
      {view.mode === 'recovery' && !view.comparison.canRecover && <p>This selection is not an eligible saved photo with a missing local file, or its owners cannot be checked. This selection was not added or changed.</p>}
      {view.comparison.localConflict && <p>A saved local collection may refer to this Google photo. Linking it here is unavailable; skip to leave both owners unchanged.</p>}
      {view.comparison.rowless && !view.comparison.localConflict && (view.comparison.canAssociate || view.comparison.canRecover)
        && <p>No prior Google source record exists. Associating creates a pending record; undo can remove it only while that record remains unchanged. Existing files and notes are not changed.</p>}
      {view.comparison.rowless && !view.comparison.localConflict && !view.comparison.canAssociate && !view.comparison.canRecover
        && <p>No prior Google source record exists; association is unavailable for this selection.</p>}
      {view.comparison.commentPresent && <p>A private note already exists for this selection.</p>}
      {view.comparison.memberships.map((item,index)=><p key={index}>Referenced by {item.name}, position {item.position}{item.playbackEnabled === false ? ' (playback off)' : ''}.</p>)}
      {view.comparison.canAssociate && <button type="button" onClick={associate}>Associate with existing photo</button>}
      {view.comparison.canRecover && <div>
        {view.mode === 'recovery' && <p>Google creation dates (UTC): saved {view.comparison.savedCreationDay ?? 'not recorded'}; selected {view.comparison.selectedCreationDay ?? 'not reported'}. Dates are clues, not proof of identity or account, and may have changed.</p>}
        <p>No previous local image is available to compare. Lumina cannot verify that this is the same photo or account. Associating records a pending source decision; no download starts until you choose Keep in Gallery.</p>
        <label><input type="checkbox" checked={view.missingAcknowledged === true} onChange={event=>setView(previous=>({...previous,missingAcknowledged:event.target.checked}))} /> {view.mode === 'recovery' ? 'I understand missing original images cannot be compared during this review.' : 'I understand the old image cannot be compared.'}</label>
        {view.mode === 'recovery' && <p>This acknowledgment lasts until this review closes. Each photo still needs its own association decision.</p>}
        <button type="button" disabled={!view.missingAcknowledged} onClick={associate}>Associate missing image source</button>
      </div>}
      <button type="button" onClick={() => skip('This selection was skipped; no change was made for it.')}>Skip this selection</button>
    </div>}
    {view.phase === 'uncertain' && <p role="alert">The save was not confirmed and may have completed. Check Gallery → Google Photos · retained cache before starting another review.</p>}
    {view.phase !== 'idle' && <button type="button" onClick={() => close(['uncertain','saving-new','saving-existing'].includes(view.phase) ? 'A save may have completed. Check Gallery before starting another review.' : 'Review closed.')}>Close review</button>}
  </section>;
}
