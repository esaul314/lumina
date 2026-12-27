import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { permanentGalleryRequest, readPermanentGallery, readGalleryQuery, readGallerySelectionPreview, galleryThumbnailUrl, localGoogleThumbnailPath, galleryWallhavenPageUrl, emptyGallerySelection, updateGallerySelection, isOtherGalleryObservation, galleryObservationSourceLabel, GALLERY_SELECTION_LIMIT, findCurationEntry, readCurationResult, changePhotoLinkDraft, canChangePhotoLinkDraft, photoLinkUncertain } from '../../state/permanentGallery.js';
import './permanentGallery.css';
import PhotoCommentEditor from './PhotoCommentEditor';
import PhotoCurationEditor from './PhotoCurationEditor';
import ManualFeedCreator from './ManualFeedCreator';
import BatchRating from './BatchRating';
import PhotoLinkPanel from './PhotoLinkPanel';
import { getPhotoCuration, setPhotoCuration } from '../../api/luminaClient.js';

// One bounded Gallery-session recovery retains an uncertain submission across navigation.
function BrokenPhotoRecovery({ photo, session, pending }) {
  const [recovery, setRecovery] = session;
  const current = recovery?.url === photo.url ? recovery : {url:photo.url,status:'idle',score:'keep'};
  const lockedByOther = recovery && recovery.url !== photo.url
    && ['loading','saving','uncertain','conflict'].includes(recovery.status);
  const markedBroken = photo.exclusions.includes('Marked broken');
  if (!markedBroken && recovery?.url !== photo.url) return null;
  const review = async () => {
    if (pending.current || lockedByOther) return;
    const request = Symbol('recovery read'), controller = new AbortController(); pending.current = true;
    const timeout = setTimeout(() => controller.abort(), 10000);
    setRecovery({...current,status:'loading',request});
    try {
      const value = readCurationResult(await getPhotoCuration(photo.url, {recovery:true,signal:controller.signal}), photo.url);
      if (!value.expected.generation) throw new Error('Recovery observation unavailable.');
      setRecovery(old => {
        if (old?.request !== request) return old;
        const unresolved = Boolean(old.submission && !value.editable);
        return {...old,observed:value,submission:unresolved ? old.submission : null,request:undefined,reviewFailed:false,
          status:unresolved ? 'conflict' : value.editable ? 'ready' : 'unavailable'};
      });
    } catch {
      // A failed re-review cannot resolve or discard an earlier uncertain write.
      setRecovery(old => old?.request !== request ? old : old.submission
        ? {...old,request:undefined,status:'conflict',reviewFailed:true}
        : {...old,observed:null,request:undefined,status:'unavailable'});
    } finally { clearTimeout(timeout); pending.current = false; }
  };
  const restore = async () => {
    if (pending.current || lockedByOther || !current.observed?.editable) return;
    const attempt = current.submission ?? {expected:current.observed.expected, patch:{isBroken:false,
      ...(current.score === 'keep' ? {} : {rating:current.score === 'unrated' ? null : Number(current.score)})}};
    const request = Symbol('recovery save'), controller = new AbortController(); pending.current = true;
    const timeout = setTimeout(() => controller.abort(), 15000);
    setRecovery({...current,submission:attempt,request,status:'saving'});
    try {
      const result = readCurationResult(await setPhotoCuration(photo.url, attempt.patch, attempt.expected, {signal:controller.signal}), photo.url);
      if (!result.editable || !result.expected.generation) throw new Error('Recovery was not confirmed.');
      setRecovery(old => old?.request !== request ? old : {...old,submission:null,request:undefined,status:'saved',refreshPending:true});
    } catch (error) {
      setRecovery(old => old?.request !== request ? old : {...old,request:undefined,
        status:error.status === 409 ? 'conflict' : 'uncertain'});
    } finally { clearTimeout(timeout); pending.current = false; }
  };
  const {status, observed, score} = current, row = observed?.occurrences?.[0];
  return <section aria-label="Playback recovery">
    <p>{markedBroken ? 'This photo is marked broken.' : 'The current Gallery view does not mark this photo broken.'}
      {' '}Review before making another change; an unavailable source can fail again.
      A score of 1 bans playback, so leave it unchanged only if you want to keep that ban.</p>
    {lockedByOther && <p role="alert">Another photo has a pending or unconfirmed recovery. Return to that photo before starting another.</p>}
    <button type="button" disabled={Boolean(lockedByOther) || ['loading','saving','uncertain'].includes(status)} onClick={review}>
      {status === 'loading' ? 'Checking…' : observed ? 'Review latest' : 'Review recovery'}
    </button>
    {row && <p>Saved score: {row.scoreState === 'scored' ? row.savedScore : row.scoreState}.</p>}
    {observed && !observed.editable && <p role="alert">{observed.reason}</p>}
    {observed?.editable && status !== 'saved' && <>
      <label>Score when restoring
        <select value={score} disabled={Boolean(lockedByOther) || ['saving','uncertain','conflict'].includes(status)}
          onChange={event=>setRecovery({...current,score:event.target.value})}>
          <option value="keep">Keep current score</option><option value="unrated">Unrate</option>
          {Array.from({length:10},(_,index)=><option key={index+1} value={String(index+1)}>{index+1}{index===0?' · ban':''}</option>)}
        </select>
      </label>
      <button type="button" disabled={Boolean(lockedByOther) || status !== 'ready' && status !== 'uncertain'} onClick={restore}>
        {status === 'saving' ? 'Saving…' : status === 'uncertain' ? 'Retry identical save' : 'Restore selected photo'}
      </button>
    </>}
    {status === 'unavailable' && !observed && <p role="alert">Recovery cannot be safely reviewed right now. No change was made.</p>}
    {status === 'conflict' && <p role="alert">The save may already have completed, or the image or its observation changed. {current.reviewFailed ? 'The latest review is unavailable. ' : ''}Review the latest before saving again.</p>}
    {status === 'uncertain' && <p role="alert">Save was not confirmed and may have completed. Retry the identical save before changing your choice.</p>}
    {status === 'saved' && <p role="status">Recovery saved; source availability is not guaranteed.</p>}
  </section>;
}

// ponytail: this transient control re-reads the existing decision, not a second ledger.
function PendingGoogleSourceDecision({ photo, onRefresh }) {
  const [view, setView] = useState({phase:'idle'});
  const active = useRef(null);
  useEffect(() => () => { const request = active.current; active.current = null; request?.abort(); }, []);
  const run = async choice => {
    if (active.current || (choice && view.phase !== 'ready')) return;
    const saving = Boolean(choice), controller = new AbortController();
    const revision = view.revision;
    active.current = controller;
    const timeout = setTimeout(() => controller.abort(),15000);
    setView({phase:saving ? 'saving' : 'loading'});
    try {
      const response = await fetch(`/api/admin/google-photos/review-${saving ? 'resolve' : 'status'}`,{
        method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},signal:controller.signal,
        body:JSON.stringify(saving ? {url:photo.url,choice,revision} : {url:photo.url})
      });
      const data = await response.json();
      if (active.current !== controller) return;
      if (saving) {
        if (response.ok && data?.ok === true && (data.localStatus === undefined || ['pending','unavailable'].includes(data.localStatus))
          && (data.feedStatus === undefined || ['announced','not-selected','not-needed','unavailable'].includes(data.feedStatus))) setView({phase:'done',localStatus:data.localStatus,feedStatus:data.feedStatus});
        else setView({phase:response.status === 409 ? 'changed' : 'uncertain'});
      } else if (response.ok && data?.pending === false) setView({phase:'none'});
      else if (response.ok && data?.pending === true && typeof data.revision === 'string' && /^[a-f0-9]{64}$/.test(data.revision)
        && (data.missing === undefined || typeof data.missing === 'boolean')
        && (data.created === undefined || data.created === true)
        && (data.created === true ? typeof data.undoAvailable === 'boolean' : data.undoAvailable === undefined)) {
        setView({phase:'ready',revision:data.revision,missing:data.missing === true,created:data.created === true,
          undoAvailable:data.created === true ? data.undoAvailable : true});
      } else setView({phase:'unavailable'});
    } catch {
      if (active.current === controller) setView({phase:saving ? 'uncertain' : 'unavailable'});
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) active.current = null;
    }
  };
  // A deliberate cache-only check; it never repeats the source decision.
  const checkLocalJpeg = async () => {
    if (active.current || view.phase !== 'done') return;
    const path = localGoogleThumbnailPath(photo.url);
    if (!path) { setView(previous => ({...previous,localCheck:'unavailable'})); return; }
    const controller = new AbortController(); active.current = controller;
    const timeout = setTimeout(() => controller.abort(),15000);
    setView(previous => ({...previous,localCheck:'checking'}));
    try {
      const response = await fetch(path,{cache:'no-store',redirect:'error',signal:controller.signal});
      const image = response.ok ? await response.blob() : null;
      if (active.current === controller) setView(previous => ({...previous,
        localCheck:image?.size > 0 && image.type === 'image/jpeg' ? 'found' : 'unavailable'}));
    } catch {
      if (active.current === controller) setView(previous => ({...previous,localCheck:'unavailable'}));
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) active.current = null;
    }
  };
  const phase = view.phase;
  return <section aria-label="Google source decision">
    <h5>Pending Google source decision</h5>
    <p>Choose whether to keep the newly selected Google source or restore the previous source. Existing local files are not replaced.</p>
    {phase === 'idle' && <button type="button" onClick={() => run()}>Review source decision</button>}
    {['loading','saving'].includes(phase) && <p role="status">{phase === 'loading' ? 'Checking the current decision…' : 'Saving the decision…'}</p>}
    {phase === 'ready' && <div>
      {view.missing && <p>The old local image is missing, so it cannot be compared. Keeping the new source will attempt a download; restoring the previous source leaves the image missing.</p>}
      {view.missing && !view.created && <p>Once Keep is saved, you can&apos;t restore the previous source here, even if the download fails.</p>}
      {view.created && <p>No previous source record existed. Removing this record never deletes existing files, notes or feed references.</p>}
      {view.created && !view.undoAvailable && <p>The new record has later edits, so it cannot be removed without losing work. You can keep it.</p>}
      <button type="button" onClick={() => run('keep')}>Keep new source</button>
      {view.created ? <details>
        <summary>Remove new source record</summary>
        <p>Any manual feed referring to this photo may show it as unavailable until its source is restored. This includes references added since the comparison.</p>
        <button type="button" disabled={!view.undoAvailable} onClick={() => run('undo')}>Confirm removal of source record</button>
      </details> : <button type="button" onClick={() => run('undo')}>Restore previous source</button>}
    </div>}
    {phase === 'changed' && <p role="alert">The source decision changed. Check it again before choosing.</p>}
    {phase === 'uncertain' && <p role="alert">The save was not confirmed and may have completed. Check its current status before choosing again.</p>}
    {phase === 'unavailable' && <p role="alert">The source decision cannot be checked safely right now; the photo is unchanged.</p>}
    {['changed','uncertain','unavailable'].includes(phase) && <button type="button" onClick={() => run()}>Check current status</button>}
    {phase === 'none' && <p role="status">No pending decision is currently recorded. If a save was unconfirmed, check the photo before making further changes.</p>}
    {phase === 'done' && <p role="status">{view.localStatus === 'pending' ? 'Source decision saved. A download was requested, but its result is not confirmed. Refresh Gallery to check again; if the image remains unavailable, reopen it and choose Retry image. The background download is set to preserve existing files.'
      : view.localStatus === 'unavailable' ? 'Source decision saved, but the download could not be started.' : 'Source decision saved. The local image was not changed.'}
      {view.feedStatus === 'unavailable' && ' The active-feed update was not confirmed; reload or reselect it.'}
      {view.localCheck === 'checking' && ' Checking the local JPEG…'}
      {view.localCheck === 'found' && ' The local-thumbnail check returned a JPEG response. This does not prove photo identity or future availability.'}
      {view.localCheck === 'unavailable' && ' Could not confirm a local JPEG. The download may still be running, the file may not be JPEG, or the check may have failed.'}</p>}
    {phase === 'done' && ['pending','unavailable'].includes(view.localStatus) &&
      <button type="button" disabled={view.localCheck === 'checking'} onClick={checkLocalJpeg}>Check local JPEG</button>}
    {['none','done'].includes(phase) && <button type="button" onClick={onRefresh}>Refresh Gallery</button>}
  </section>;
}

// ponytail: one observer admits each mounted thumbnail once; no image cache or extra store.
function useThumbnailObserver() {
  const pending = useRef(new Map()), observer = useRef(null), unavailable = useRef(false);
  useEffect(() => {
    let active = true;
    try {
      const next = new IntersectionObserver(entries => {
        if (!active) return;
        entries.filter(entry => entry.isIntersecting).forEach(({target}) => {
          const show = pending.current.get(target);
          if (!show) return;
          pending.current.delete(target);
          observer.current?.unobserve(target);
          show();
        });
      }, {rootMargin:'600px 0px'});
      observer.current = next;
      unavailable.current = false;
      pending.current.forEach((_, node) => next.observe(node));
      return () => { active = false; observer.current = null; next.disconnect(); };
    } catch {
      active = false;
      observer.current?.disconnect();
      observer.current = null;
      unavailable.current = true;
      const waiting = [...pending.current.values()];
      pending.current.clear();
      waiting.forEach(show => show());
    }
  }, []);
  return useCallback((node, show) => {
    if (!node || unavailable.current || typeof IntersectionObserver !== 'function') { show(); return; }
    pending.current.set(node, show);
    try { observer.current?.observe(node); }
    catch { pending.current.delete(node); show(); }
    return () => { pending.current.delete(node); observer.current?.unobserve(node); };
  }, []);
}

// Image failure is presentation state, never the slideshow's broken-photo effect.
function GalleryImage({ photo, expanded = false, onRetry, onRecovered, recoveredPhoto, suppressSource = false, observeThumbnail }) {
  // ponytail: a fresh gallery observation retries a failed image without a counter or timer.
  const [failedPhoto, setFailedPhoto] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [explicitPhoto, setExplicitPhoto] = useState(null);
  const [admitted, setAdmitted] = useState(expanded), slot = useRef(null);
  // A successful explicit inspector retry also gives its failed thumbnail one fresh attempt.
  useEffect(() => { if (!expanded && recoveredPhoto?.photo === photo) setFailedPhoto(null); }, [expanded, photo, recoveredPhoto]);
  const source = expanded ? photo.url : galleryThumbnailUrl(photo.url);
  const retryImage = () => { onRetry?.(); setRetrying(true); setFailedPhoto(null); setExplicitPhoto(photo); };
  // A deliberate retry applies only to this observation; a refresh stays request-free.
  const suppressed = suppressSource && explicitPhoto !== photo;
  useEffect(() => {
    if (expanded || admitted || suppressed) return;
    if (!observeThumbnail) { setAdmitted(true); return; }
    return observeThumbnail(slot.current, () => setAdmitted(true));
  }, [expanded, admitted, suppressed, observeThumbnail]);
  return <div ref={slot} className={`gallery-media${expanded ? ' gallery-media-expanded' : ''}`}>
    {suppressed ? (expanded ? <div className="gallery-image-unavailable">
      <span>Local file missing or empty when checked</span>
      {photo.sourceReviewPending ? <small>Resolve the pending source decision before retrying.</small> : <>
        <small>Retry may contact Google and update the saved source or local image cache.</small>
        <button type="button" onClick={retryImage}>Retry image</button>
      </>}
    </div> : <span>Local file missing or empty when checked</span>) : failedPhoto === photo ? (expanded ? <div className="gallery-image-unavailable">
      <span role="status">Image unavailable</span>
      <small>Browser caching or source availability may prevent recovery.</small>
      <button type="button" onClick={retryImage}>Retry image</button>
    </div> : <span role="status">Image unavailable</span>) : <img src={expanded || admitted ? source : undefined} alt={photo.title} loading={expanded ? 'eager' : 'lazy'}
        referrerPolicy="no-referrer" onLoad={() => {
          if (retrying) { setRetrying(false); onRecovered?.(photo); }
        }} onError={event => {
          // ponytail: a rejected variant gets one attempt at the unmodified source.
          if (source !== photo.url && event.currentTarget.getAttribute('src') === source) event.currentTarget.src = photo.url;
          else { setRetrying(false); setFailedPhoto(photo); }
        }} />}
  </div>;
}

const defaultQuery = { q: '', sort: 'stored', creationYear: 'any', creationDay: '', addedYear: 'any', localFile: 'any', inSlideshow: 'any', score: 'any', scoreMin: 'any', scoreMax: 'any', membership: 'any', orientation: 'any', source: 'any', exclusion: 'all', commentPresence: 'any', privateCommentSearch: false, privateCrawlSearch: false };
const sortOptions = [['stored','Stored order'],['title','Title A–Z'],['title-desc','Title Z–A'],['author','Author A–Z'],['author-desc','Author Z–A'],['pool','Pool A–Z'],['pool-desc','Pool Z–A'],['score','Saved score low–high'],['score-desc','Saved score high–low'],['captured','Google creation: oldest first'],['captured-desc','Google creation: newest first'],['added','Added to Lumina: oldest first'],['added-desc','Added to Lumina: newest first'],['review','Pending source decisions first (Google cache)']];
const scoreOptions = [['any','Any score state'],['scored','Scored'],['unrated','Unrated'],['unknown','Unknown / invalid'],...Array.from({length:10},(_,i)=>[String(i+1),String(i+1)])];
const membershipOptions = [['any','Any membership'],['true','Permanent'],['false','Not permanent'],['unknown','Unknown membership']];
const orientationOptions = [['any','Any orientation'],['portrait','Recorded portrait'],['landscape','Recorded landscape'],['unknown','Unknown / invalid']];
const sourceOptions = [['any','Any source field'],['curated','Curated / default'],['google_photos','Google Photos'],['unsplash','Unsplash'],['wallhaven','Wallhaven'],['reddit','Reddit'],['picsum','Picsum'],['bing','Bing'],['tumblr','Tumblr'],['tumblr_tagged','Tumblr tagged'],['metmuseum','Met Museum'],['artic','Art Institute'],['nasa_apod','NASA APOD'],['midjourney_useapi','Midjourney'],['lexica','Lexica'],['ai','Midjourney or Lexica'],['other','Other recorded value'],['unknown','Missing / invalid']];
const exclusionOptions = [['all','Any exclusion state'],['any','Any known exclusion'],['none','No known exclusions'],['banned','Banned rating'],['broken','Marked broken'],['keyword','Excluded keyword'],['unsplash-plus','Unsplash Plus restriction']];

// ponytail: derive small rating cues from the existing curation session.
const quickRatingCue = entry => entry?.uncertain ? 'unconfirmed'
  : entry?.latest ? 'conflict' : entry && Object.keys(entry.draft).length ? 'unsaved' : '';
const quickRatingScore = photo => photo.scoreState === 'scored' ? String(photo.savedScore) : 'Rate';
const emptyGalleryMessage = (total, scope) => {
  if (total) return 'No images match this search.';
  if (scope === 'permanent') return 'No permanent images yet. Include an image in the Permanent collection to see it here.';
  if (scope === 'slideshow') return 'No image links in this slideshow snapshot.';
  if (scope === 'all-saved') return 'No known saved rows are available in the sources Lumina could read.';
  return 'This stored collection is empty.';
};

function GalleryBrowser({ commentSession, curationSession, recoverySession, recoveryPending, linkSession, linkPending, scopeRequest, selectedCategories, onPlayManual, onStopManual, fallbackCategory }) {
  const observeThumbnail = useThumbnailObserver();
  const [request, setRequest] = useState({ page: 1, focus: Boolean(scopeRequest), focusToken: null, scope: scopeRequest?.scope ?? 'permanent', ...defaultQuery, ...(scopeRequest?.source ? {source:scopeRequest.source} : {}) });
  const lastScopeRequest = useRef(scopeRequest);
  const [result, setResult] = useState({ status: 'loading' });
  const [draftQuery, setDraftQuery] = useState('');
  const [draftYear, setDraftYear] = useState('');
  const [draftDay, setDraftDay] = useState('');
  const [selected, setSelected] = useState(null);
  const [recoveredPhoto, setRecoveredPhoto] = useState(null);
  const [quickUrl, setQuickUrl] = useState(null), quickId = useId();
  const quickUrlRef = useRef(quickUrl), ratingButtons = useRef(new Map());
  quickUrlRef.current = quickUrl;
  const changeQuickUrl = value => { quickUrlRef.current = value; setQuickUrl(value); };
  const [selection, setSelection] = useState(emptyGallerySelection);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [matchPreview, setMatchPreview] = useState(null);
  const pendingPreview = useRef(null);
  const inspectedUrl = useRef(null), pendingRead = useRef(null);
  const reviewHeading = useRef(null), reviewButton = useRef(null);
  const librarySelect = useRef(null), heading = useRef(null), expandedHeading = useRef(null), thumbnails = useRef([]);
  const returnIndex = useRef(0), returnScroll = useRef(null), inspectorHistory = useRef(null);
  const initialFocus = globalThis.document?.activeElement;
  const focusIntent = useRef(scopeRequest && initialFocus && initialFocus !== globalThis.document?.body ? { token: null, origin: initialFocus } : null);
  // ponytail: a query transition invalidates the only pending observation, without a second store.
  const cancelPreview = () => { pendingPreview.current?.abort(); pendingPreview.current = null; setMatchPreview(null); };
  useEffect(() => () => pendingPreview.current?.abort(), []);
  const queryContext = value => ({ scope: value.scope, q: value.q, sort: value.sort, creationYear: value.creationYear, addedYear: value.addedYear, score: value.score, scoreMin: value.scoreMin, scoreMax: value.scoreMax, membership: value.membership, orientation: value.orientation, source: value.source, exclusion: value.exclusion, commentPresence: value.commentPresence, ...(value.creationDay ? {creationDay:value.creationDay} : {}), ...(value.localFile === 'missing' ? {localFile:'missing'} : {}), ...(value.inSlideshow === 'only' ? {inSlideshow:'only'} : {}), ...(value.privateCommentSearch ? {privateCommentSearch:true} : {}), ...(value.privateCrawlSearch ? {privateCrawlSearch:true} : {}) });

  useEffect(() => {
    const controller = new AbortController();
    pendingRead.current = controller;
    let current = true;
    const timeout = setTimeout(() => {
      if (!current || pendingRead.current !== controller) return;
      controller.abort();
      pendingRead.current = null;
      setResult(previous => ({ status: 'error', message: 'Gallery took too long to respond. Try again.', data: previous.data }));
    }, 15000);
    setResult(previous => ({ status: 'loading', data: previous.data }));
    const { path, options } = permanentGalleryRequest(request.page, queryContext(request));
    fetch(path, { ...options, signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Permanent collection could not be loaded.');
        return response.json();
      })
      .then(readPermanentGallery)
      .then(data => {
        if (!current || controller.signal.aborted) return;
        readGalleryQuery(data, request);
        pendingRead.current = null;
        // A filtered-out or moved photo no longer has a visible quick editor.
        if (quickUrlRef.current && !data.photos.some(photo => photo.url === quickUrlRef.current)) changeQuickUrl(null);
        setResult({ status: 'ready', data });
        if (request.inspectUrl && inspectorHistory.current === 'open') {
          const index = data.photos.findIndex(photo => photo.url === request.inspectUrl);
          if (index >= 0) { returnIndex.current = index; setSelected(index); }
          else { returnIndex.current = -1; returnScroll.current = null; setSelected(-1); }
        }
        if (request.expand !== undefined && inspectorHistory.current === 'open') {
          const index = data.photos.length ? request.expand === -1 ? data.photos.length - 1 : 0 : -1;
          returnIndex.current = index;
          setSelected(index);
        }
      })
      .catch(error => {
        if (current && !controller.signal.aborted) {
          pendingRead.current = null;
          setResult(previous => ({ status: 'error', message: error.message, data: previous.data }));
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => { current = false; clearTimeout(timeout); controller.abort(); };
  }, [request]);

  useLayoutEffect(() => {
    const observeBlur = event => {
      const intent = focusIntent.current, origin = intent?.origin;
      if (event.target !== origin || intent.parking || !origin.isConnected || origin.matches(':disabled')) return;
      if (intent.preparing && !event.relatedTarget) { intent.precommitBlur = true; return; }
      focusIntent.current = null;
    };
    const observeReturn = event => {
      const intent = focusIntent.current;
      if (intent?.preparing && intent.precommitBlur && event.target === intent.origin) focusIntent.current = null;
    };
    document.addEventListener('focusout', observeBlur, true);
    document.addEventListener('focusin', observeReturn, true);
    return () => { document.removeEventListener('focusout', observeBlur, true); document.removeEventListener('focusin', observeReturn, true); };
  }, []);

  useLayoutEffect(() => {
    const intent = focusIntent.current, origin = intent?.origin, active = globalThis.document?.activeElement;
    if (intent?.token === request.focusToken && intent.preparing) {
      if (intent.precommitBlur && origin?.isConnected && !origin.matches(':disabled')) { focusIntent.current = null; return; }
      intent.preparing = false;
    }
    if (result.status === 'loading' && request.focus && inspectorHistory.current === null
      && intent?.token === request.focusToken && origin && (origin.disabled || !origin.isConnected)
      && (active === origin || active === globalThis.document?.body) && heading.current?.isConnected) {
      intent.parking = true;
      heading.current.focus();
      intent.parking = false;
      if (globalThis.document?.activeElement === heading.current) { intent.origin = heading.current; intent.parked = true; }
    }
  }, [result.status, request]);

  useEffect(() => {
    if (result.status !== 'loading' && request.focus && inspectorHistory.current === null) {
      const intent = focusIntent.current;
      if (!intent || intent.token !== request.focusToken) return;
      focusIntent.current = null;
      const active = globalThis.document?.activeElement, origin = intent.origin;
      const canRestore = !origin || active === origin || (!origin.isConnected && active === globalThis.document?.body);
      const button = ratingButtons.current.get(intent.fallbackUrl);
      const returnTo = intent.returnTo?.isConnected && !intent.returnTo.disabled ? intent.returnTo : null;
      if (canRestore) (returnTo || (button && !button.disabled ? button : heading.current))?.focus();
    }
  }, [result, request]);
  useEffect(() => {
    if (selected === null || inspectorHistory.current !== 'open') return;
    const dialog = expandedHeading.current?.closest('dialog');
    if (!dialog) return;
    const opening = !dialog.open;
    if (opening) dialog.showModal();
    // Keep navigation/form focus stable; recover focus only when removed content owned it.
    if (opening || !dialog.contains(document.activeElement) || document.activeElement === dialog || document.activeElement?.matches(':disabled')) {
      expandedHeading.current?.focus({ preventScroll: true });
    }
  }, [selected, result.status]);

  useEffect(() => { if (reviewOpen) reviewHeading.current?.focus(); }, [reviewOpen]);

  const page = result.data;
  const missingLocalView = request.localFile === 'missing' || page?.localFile === 'missing';
  const knownYears = result.status === 'ready' && page?.scope === request.scope && Array.isArray(page.creationYears)
    ? page.creationYears : [];
  const addedYears = result.status === 'ready' && page?.scope === request.scope ? page.addedYears : [];
  // One transition marks old rows inert immediately, before the fetch effect starts.
  const loadGallery = (patch, keepInspector = false, focus = true, focusUrl = null, returnTo = null, parked = false) => {
    // ponytail: only this request may restore focus, and not after the user moved it.
    const origin = globalThis.document?.activeElement;
    const focusToken = focus && origin && origin !== globalThis.document?.body ? {} : null;
    const intent = focusToken ? { token: focusToken, origin, returnTo, parked, fallbackUrl: focusUrl, preparing: true } : null;
    focusIntent.current = intent;
    if (intent) queueMicrotask(() => {
      if (focusIntent.current === intent && intent.preparing && intent.precommitBlur) focusIntent.current = null;
    });
    pendingRead.current?.abort();
    // ponytail: mark the transition synchronously, before its fetch effect runs.
    pendingRead.current = new AbortController();
    cancelPreview();
    returnScroll.current = null;
    if (!keepInspector) { setSelected(null); inspectedUrl.current = null; }
    setResult(previous => ({ status: 'loading', data: previous.data }));
    setRequest(previous => {
      const next = { ...previous, inspectUrl:undefined, recoveryConfirmation:false, ...(typeof patch === 'function' ? patch(previous) : patch), focus, focusToken };
      return { ...next, ...(next.sort === 'review' && next.scope !== 'google-cache' ? {sort:'stored'} : {}),
        ...(next.scope !== 'google-cache' ? {localFile:'any'} : {}),
        ...(next.scope !== 'google-cache' || next.localFile !== 'missing' ? {inSlideshow:'any'} : {}) };
    });
  };
  // ponytail: direct entry reuses the existing gallery transition before paint.
  useLayoutEffect(() => {
    if (lastScopeRequest.current === scopeRequest) return;
    lastScopeRequest.current = scopeRequest;
    if (scopeRequest) loadGallery({ scope: scopeRequest.scope, page: 1, expand: undefined, ...(scopeRequest.source ? {source:scopeRequest.source} : {}) });
  }, [scopeRequest]);

  // Arm the request focus intent before queuing related view-state changes.
  const changePage = (next, expand) => { loadGallery({ page: next, expand }, expand !== undefined); changeQuickUrl(null); };
  const restoreGrid = () => {
    const thumbnail = thumbnails.current[returnIndex.current];
    const target = thumbnail && !thumbnail.disabled ? thumbnail : heading.current;
    if (!target?.isConnected) return;
    target.focus({ preventScroll: returnScroll.current !== null });
    if (returnScroll.current !== null) window.scrollTo({ top: returnScroll.current, behavior: 'instant' });
    else target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  };
  const closeImage = (stepBack = true) => {
    if (pendingRead.current) returnIndex.current = -1;
    // Keep the modal inert until its one history traversal settles, avoiding a
    // rapid close/reopen being mistaken for the previous inspector's popstate.
    if (stepBack && inspectorHistory.current !== null) {
      if (inspectorHistory.current === 'open') {
        inspectorHistory.current = 'closing'; window.history.back();
      }
      return;
    }
    expandedHeading.current?.closest('dialog')?.close();
    inspectorHistory.current = null;
    setSelected(null); inspectedUrl.current = null; restoreGrid();
  };
  const openImage = index => {
    if (result.status !== 'ready' || inspectorHistory.current !== null) return;
    changeQuickUrl(null);
    returnIndex.current = index; returnScroll.current = window.scrollY;
    window.history.pushState({ ...window.history.state, luminaGalleryInspector: true }, '');
    inspectorHistory.current = 'open'; setSelected(index);
  };
  const moveImage = direction => {
    if (result.status !== 'ready' || !page?.photos[selected] || inspectorHistory.current !== 'open') return;
    const next = selected + direction;
    if (next >= 0 && next < page.photos.length) {
      if (returnScroll.current === null) returnIndex.current = next;
      setSelected(next);
    }
    else if (next < 0 && page.page > 1) changePage(page.page - 1, -1);
    else if (next >= page.photos.length && page.page < page.pages) changePage(page.page + 1, 0);
  };
  useEffect(() => {
    const onBack = () => {
      if (inspectorHistory.current === null) return;
      closeImage(false);
      // Native history restores scroll after popstate; restore current grid on paint.
      requestAnimationFrame(() => { if (inspectorHistory.current === null) restoreGrid(); });
    };
    window.addEventListener('popstate', onBack);
    return () => {
      window.removeEventListener('popstate', onBack);
      if (inspectorHistory.current === 'open') window.history.back();
      inspectorHistory.current = null;
    };
  }, []);
  const changeContext = (patch, focus = true) => { loadGallery({ ...patch, page: 1, expand: undefined }, false, focus); changeQuickUrl(null); };
  const inspectorClosing = inspectorHistory.current === 'closing';
  const unavailable = ['unknown', 'unavailable'].includes(page?.status);
  const inspectorLabel = inspectorClosing ? 'Returning to Gallery'
    : ({ loading: 'Loading image page', error: 'Image page unavailable' }[result.status]
      ?? { unknown: 'Library availability unknown', unavailable: 'Library unavailable' }[page?.status]
      ?? 'Image not on this page');
  const selectedPhoto = inspectorHistory.current === 'open' && result.status === 'ready' && !unavailable ? page?.photos[selected] : undefined;
  const wallhavenPage = selectedPhoto ? galleryWallhavenPageUrl(selectedPhoto.url) : null;
  const savedRecovery = recoverySession[0]?.status === 'saved' && recoverySession[0].url === request.inspectUrl;
  const confirmedRecovery = request.recoveryConfirmation && savedRecovery;
  const showRecoveryNotice = !selectedPhoto && !inspectorClosing && result.status !== 'loading' && savedRecovery;
  const recoveryNotice = !showRecoveryNotice ? '' : confirmedRecovery
    ? 'Recovery confirmation does not confirm other edits or explain the current page.'
    : 'Earlier recovery was saved for this photo. This does not confirm any later edits.';
  inspectedUrl.current = selectedPhoto?.url ?? null;
  const refreshCatalog = () => {
    // Do not replace an image navigation, query read or matching preview with an older feed completion.
    if (inspectorHistory.current !== null || pendingRead.current || pendingPreview.current || quickUrlRef.current) return false;
    loadGallery(previous => ({ inspectUrl: previous.inspectUrl, expand: undefined }), false, false);
    return true;
  };
  const refreshCuration = (savedUrl, {quick = false, recovery = false} = {}) => {
    // A save may settle after navigation. Refresh the current intent, not its old render.
    const url = inspectedUrl.current, keepInspector = inspectorHistory.current === 'open';
    const active = globalThis.document?.activeElement, openQuickUrl = quickUrlRef.current;
    const inGallery = (quick || recovery) && active && heading.current?.closest('.permanent-gallery-browser')?.contains(active);
    const openCardOwnsFocus = quick && active && ratingButtons.current.get(openQuickUrl)?.closest('li')?.contains(active);
    const intent = focusIntent.current;
    // An explicit source-entry intent can originate outside the Gallery.
    const carry = Boolean(intent && active === intent.origin && (recovery || (inGallery && intent.parked && intent.returnTo)));
    const returnTo = carry ? intent.returnTo : inGallery ? active : null;
    const refresh = () => loadGallery(previous => {
      const inspectUrl = url || previous.inspectUrl;
      return { inspectUrl, expand: url ? undefined : previous.expand,
        recoveryConfirmation: Boolean(recovery && keepInspector && inspectUrl && inspectUrl === savedUrl) };
    }, keepInspector,
    (!quick && !recovery) || inGallery || keepInspector || carry, carry ? intent.fallbackUrl : openCardOwnsFocus ? openQuickUrl : null, returnTo, Boolean(carry && intent?.parked));
    // Quick-save acknowledgement can otherwise leave a focus gap before loading commits.
    if (quick) flushSync(refresh); else refresh();
  };
  useEffect(() => {
    const saved = recoverySession[0];
    if (saved?.status !== 'saved' || !saved.refreshPending) return;
    recoverySession[1](old => old === saved ? {...old,refreshPending:false} : old);
    refreshCuration(saved.url, {recovery:true});
  }, [recoverySession[0]]);
  const busy = result.status !== 'ready';
  const readyPage = !busy && page && !['unknown', 'unavailable'].includes(page.status);
  const titleKey = title => title.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
  // ponytail: the bounded current page is enough to distinguish visible controls.
  const titleCounts = (page?.photos ?? []).reduce((counts,photo) => {
    const key=titleKey(photo.title);counts.set(key,(counts.get(key) ?? 0)+1);return counts;
  },new Map());
  const controlName = (action,photo,index) => `${action} ${photo.title}${titleCounts.get(titleKey(photo.title)) > 1 ? ` · item ${index+1} on this page` : ''}`;
  // ponytail: stale rows retain the sort context of the page that produced them.
  const sortContext = page?.sort?.split('-')[0];
  const describesSort = ['author', 'added', 'captured'].includes(sortContext);
  // ponytail: the existing URL key retains its first observation, including its source scope.
  const selectedByUrl = new Map(selection.items.map(photo => [photo.url, photo]));
  const onPageCount = readyPage ? page.photos.filter(photo => selectedByUrl.has(photo.url)).length : null;
  const otherScopeOnPage = readyPage && page.photos.some(photo =>
    isOtherGalleryObservation(selectedByUrl.get(photo.url),photo,page.scope));
  const observedScope = page?.scopes?.find(scope => scope.id === request.scope)?.label ?? request.scope;
  const addObserved = photos => {
    if (readyPage) setSelection(previous => updateGallerySelection(previous, { type: 'add', photos, scope: observedScope, scopeId: request.scope }));
  };
  const removeObserved = url => setSelection(previous => updateGallerySelection(previous, { type: 'remove', url }));
  const previewMatching = async () => {
    if (!readyPage || missingLocalView) return;
    cancelPreview();
    const controller = new AbortController(); pendingPreview.current = controller;
    const timeout = setTimeout(() => {
      if (pendingPreview.current !== controller || controller.signal.aborted) return;
      controller.abort(); pendingPreview.current = null;
      setMatchPreview({status:'error', message:'Matching preview took too long. Try again.'});
    }, 15000);
    setMatchPreview({status:'loading'});
    const context = queryContext(request), expected = {...context, q:page.q};
    const {path,options} = permanentGalleryRequest(1, context);
    try {
      const response = await fetch(path.replace('/permanent-gallery', '/permanent-gallery-selection'), {...options,signal:controller.signal});
      if (!response.ok) throw new Error(response.status === 409 ? 'Cannot preview all matches: narrow the query or choose an available library.' : 'Complete selection preview is unavailable.');
      const data = readGallerySelectionPreview(await response.json(), expected);
      if (pendingPreview.current === controller && !controller.signal.aborted) setMatchPreview({status:'ready', data, observedScope, scopeId:request.scope});
    } catch (error) {
      if (pendingPreview.current === controller && !controller.signal.aborted) setMatchPreview({status:'error', message:error.message});
    } finally { clearTimeout(timeout); }
  };
  const confirmMatching = () => {
    if (matchPreview?.status !== 'ready' || !readyPage) return;
    setSelection(previous => updateGallerySelection(previous, {type:'add', photos:matchPreview.data.photos, scope:matchPreview.observedScope, scopeId:matchPreview.scopeId}));
    cancelPreview();
  };
  const appliedQuery = [
    request.q && ['Search', request.q],
    request.privateCommentSearch && ['Search mode', 'Private comments'],
    request.privateCrawlSearch && ['Search mode', 'Recorded crawl query'],
    request.sort !== defaultQuery.sort && ['Sort', sortOptions.find(([value])=>value===request.sort)?.[1] ?? request.sort],
    request.creationYear !== 'any' && ['Google creation year (UTC)', request.creationYear],
    request.creationDay && ['Google creation day (UTC)', request.creationDay],
    request.addedYear !== 'any' && ['Added to Lumina year (UTC)', request.addedYear === 'unknown' ? 'Unknown' : request.addedYear],
    request.localFile === 'missing' && ['Local cache file', 'Missing or empty when checked'],
    request.inSlideshow === 'only' && ['Slideshow list', 'Exact URL match at last check'],
    request.score !== defaultQuery.score && ['Score', scoreOptions.find(([value])=>value===request.score)?.[1] ?? request.score],
    request.scoreMin !== 'any' && ['Minimum score', request.scoreMin],
    request.scoreMax !== 'any' && ['Maximum score', request.scoreMax],
    request.membership !== defaultQuery.membership && ['Membership', membershipOptions.find(([value])=>value===request.membership)?.[1] ?? request.membership],
    request.orientation !== defaultQuery.orientation && ['Orientation', orientationOptions.find(([value])=>value===request.orientation)?.[1] ?? request.orientation],
    request.source !== defaultQuery.source && ['Source field', sourceOptions.find(([value])=>value===request.source)?.[1] ?? request.source],
    request.exclusion !== defaultQuery.exclusion && ['Exclusions', exclusionOptions.find(([value])=>value===request.exclusion)?.[1] ?? request.exclusion],
    request.commentPresence !== 'any' && ['Private comment', request.commentPresence]
  ].filter(Boolean);
  const hasYearDraft = draftYear !== (request.creationYear === 'any' ? '' : request.creationYear);
  const hasDayDraft = draftDay !== request.creationDay;
  const filterCount = appliedQuery.filter(([label])=>label!=='Search').length;
  const resultScope = page?.scopes?.find(scope=>scope.id===page.scope)?.label ?? page?.scope;
  const sourceScopes = (page?.scopes ?? []).filter(scope => scope.status !== 'unavailable'
    && (scope.id.startsWith('local:') || scope.id === 'google-cache'));
  const inventoryUnavailable = page?.manualFeedInventoryUnavailable === true;
  const inventoryMessage = 'Saved-feed list is unavailable. Other libraries remain usable. Open More options and choose Refresh collection to try again.';
  const manualScopeMessage = inventoryUnavailable ? inventoryMessage
    : 'Saved feed unavailable. A source reference may be missing, ambiguous or temporarily unavailable; this does not mean the original photo was deleted. If the feed is still listed, open Review selection, then Saved manual feeds, and choose Check references.';
  const clearSelection = () => {
    (reviewOpen ? reviewHeading : reviewButton).current?.focus();
    setSelection(previous => updateGallerySelection(previous, { type: 'clear' }));
  };
  const closeReview = () => { setReviewOpen(false); reviewButton.current?.focus(); };
  return <div className="permanent-gallery-browser" aria-busy={result.status === 'loading'}>
    {['uncertain','conflict'].includes(recoverySession[0]?.status) && <details>
      <summary>Resolve an unconfirmed photo recovery</summary>
      <p>The save may already have completed. Discarding only forgets its retry details; it does not undo anything.
        If the photo is gone or cannot be reopened, check the saved collection before making other edits.</p>
      <button type="button" onClick={() => recoverySession[1](null)}>Discard unconfirmed retry details</button>
    </details>}
    <div className="gallery-query gallery-query-primary">
      <label>Library<select ref={librarySelect} aria-label="Library" value={request.scope} onChange={event => changeContext({ scope: event.target.value })}>
        {(page?.scopes ?? [{ id: request.scope, label: request.scope === 'permanent' ? 'Permanent collection' : request.scope }]).map(scope =>
          <option key={scope.id} value={scope.id}>{scope.label}{scope.status && scope.status !== 'available' ? ' · ' + scope.status : ''}</option>)}
        {page?.scopes && !page.scopes.some(scope => scope.id === request.scope) && <option value={request.scope}>Unavailable library</option>}
      </select></label>
      <form onSubmit={event => { event.preventDefault(); changeContext({ q: draftQuery }); }}>
        <label>Search images<input type="search" placeholder={request.privateCommentSearch ? 'Private comments' : request.privateCrawlSearch ? 'Recorded crawl query' : 'Title, author, pool or source'} maxLength={200} value={draftQuery} onChange={event => setDraftQuery(event.target.value)} /></label>
        <button type="submit" aria-label="Search images">Search</button>
        <div className="gallery-search-options">
          <label className="gallery-search-option"><input type="checkbox" checked={request.privateCommentSearch} onChange={event => {
            setDraftQuery(''); changeContext({q:'', privateCommentSearch:event.target.checked, privateCrawlSearch:false}, false);
          }} />Search private comments</label>
          <label className="gallery-search-option"><input type="checkbox" checked={request.privateCrawlSearch} onChange={event => {
            setDraftQuery(''); changeContext({q:'', privateCrawlSearch:event.target.checked, privateCommentSearch:false}, false);
          }} />Search recorded crawl queries</label>
        </div>
      </form>
    </div>
    {!busy && inventoryUnavailable && !page.scope.startsWith('manual:') && <p role="alert">{inventoryMessage}</p>}
    {!busy && page?.localFile === 'missing' && <p>Known Google cache rows with a missing or empty local file when checked. Originals may still be in Google Photos; recorded dates are clues, not identity proof. Images are not loaded automatically in this view. Duplicate URLs can hide rows. {page.unavailableLocalFiles > 0 && `${page.unavailableLocalFiles} local file check${page.unavailableLocalFiles === 1 ? ' was' : 's were'} unavailable across the cache; affected rows are excluded.`}</p>}
    {!busy && page?.inSlideshow === 'only' && <p>Exact URL matches in the slideshow list at this check; the list can change. A match does not prove photo identity or a failed display.</p>}
    {!busy && page?.scope === 'all-saved' && <p>Known rows from local pools and the retained Google cache.
      Missing or unavailable sources and unresolved feed references are omitted. Only the first row per exact URL is
      searched or filtered (local pools first); matching URLs do not prove identity.</p>}
    <div className="gallery-toolbar">
      <details className="gallery-filters">
        <summary>Sort &amp; filters{filterCount > 0 && ` (${filterCount})`}</summary>
        <div className="gallery-query">
          {request.scope === 'google-cache' && <label>Local cache file<select aria-label="Local cache file" value={request.localFile} onChange={event => changeContext({ localFile: event.target.value })}>
            <option value="any">Any local-file status</option><option value="missing">Missing or empty when checked</option>
          </select></label>}
          {request.scope === 'google-cache' && request.localFile === 'missing' && <label><input type="checkbox" checked={request.inSlideshow === 'only'} onChange={event => changeContext({inSlideshow:event.target.checked ? 'only' : 'any'})} /> Only items in the slideshow list</label>}
          <label>Sort images<select aria-label="Sort images" value={request.sort} onChange={event => changeContext({ sort: event.target.value })}>
            {sortOptions.filter(([value])=>value !== 'review' || request.scope === 'google-cache').map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <form onSubmit={event => { event.preventDefault(); changeContext({creationYear:draftYear || 'any'}); }}>
            <label>Google creation year (UTC)<input type="text" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} list={quickId + '-years'} value={draftYear} onChange={event => setDraftYear(event.target.value)} placeholder="Any year" /></label>
            <datalist id={quickId + '-years'}>{knownYears.map(year => <option key={year} value={year} />)}</datalist>
            <button type="submit">Apply year</button>
            {hasYearDraft && <small>Year draft not applied.</small>}
            <small>Suggestions are recorded Google creation years in this library; unknown dates are excluded when a year is set.</small>
          </form>
          <form onSubmit={event => { event.preventDefault(); changeContext({creationDay:draftDay}); }}>
            <label>Google creation day (UTC)<input type="date" value={draftDay} onChange={event => setDraftDay(event.target.value)} /></label>
            <button type="submit">Apply day</button>
            {hasDayDraft && <small>Day draft not applied.</small>}
            <small>Year and day filters both apply. The day filter needs a recorded timestamp with a timezone; a date is a clue, not proof of photo identity.</small>
          </form>
          <label>Added to Lumina year (UTC)<select aria-label="Added to Lumina year (UTC)" value={request.addedYear} onChange={event => changeContext({addedYear:event.target.value})}>
            <option value="any">Any year</option><option value="unknown">Unknown / invalid or unsupported date</option>
            {request.addedYear !== 'any' && request.addedYear !== 'unknown' && !addedYears.includes(request.addedYear)
              && <option value={request.addedYear}>{request.addedYear}</option>}
            {addedYears.map(year => <option key={year} value={year}>{year}</option>)}
          </select></label>
          <small>Recorded Lumina acquisition, not the date a photo was taken. Unknown includes missing, invalid, ambiguous or unsupported timestamps.</small>
          <label>Saved score<select aria-label="Saved score" value={request.score} onChange={event => changeContext({ score: event.target.value })}>
            {scoreOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Minimum saved score<select aria-label="Minimum saved score" value={request.scoreMin} onChange={event => changeContext({scoreMin:event.target.value})}>
            <option value="any">No minimum</option>
            {Array.from({length:10},(_,i)=><option key={i+1} value={String(i+1)} disabled={request.scoreMax !== 'any' && i+1 > Number(request.scoreMax)}>{i+1}</option>)}
          </select></label>
          <label>Maximum saved score<select aria-label="Maximum saved score" value={request.scoreMax} onChange={event => changeContext({scoreMax:event.target.value})}>
            <option value="any">No maximum</option>
            {Array.from({length:10},(_,i)=><option key={i+1} value={String(i+1)} disabled={request.scoreMin !== 'any' && i+1 < Number(request.scoreMin)}>{i+1}</option>)}
          </select></label>
          <small>Score ranges include valid saved scores only; unrated or invalid scores are excluded.</small>
          <label>Permanent membership<select aria-label="Permanent membership" value={request.membership} onChange={event => changeContext({ membership: event.target.value })}>
            {membershipOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Recorded orientation<select aria-label="Recorded orientation" value={request.orientation} onChange={event => changeContext({ orientation: event.target.value })}>
            {orientationOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Source field<select aria-label="Source field" value={request.source} onChange={event => changeContext({ source: event.target.value })}>
            {sourceOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Private comment presence<select aria-label="Private comment presence" value={request.commentPresence} onChange={event => changeContext({ commentPresence: event.target.value })}>
            <option value="any">Any</option><option value="present">Present</option><option value="absent">Absent</option><option value="unknown">Unknown identity</option>
          </select></label>
          <small>Filters by local private-comment presence, not comment text.</small>
          <label>Known exclusions<select aria-label="Known exclusions" value={request.exclusion} onChange={event => changeContext({ exclusion: event.target.value })}>
            {exclusionOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <div>
            <button type="button" onClick={() => { changeContext({ ...defaultQuery, score: '1', exclusion: 'broken' }); setDraftQuery(''); setDraftYear(''); }}>Find broken photos with banned rating</button>
            <small>Resets search and year drafts, sort, and other filters in this library. Duplicate URLs can hide matches, including within one library. Results do not establish why a rating was set; no photos are changed.</small>
          </div>
        </div>
      </details>
      <details className="gallery-options">
        <summary>More options</summary>
        <div className="gallery-secondary-actions">
          <button disabled={busy} onClick={() => loadGallery({ expand: undefined })}>Refresh collection</button>
          <button disabled={!readyPage || !page.photos.length} onClick={() => addObserved(page.photos)}>Add current page to selection</button>
          <button disabled={!readyPage || missingLocalView || matchPreview?.status === 'loading'} onClick={previewMatching}>Preview all matching images</button>
        </div>
        <small>{missingLocalView ? 'All-matching preview is unavailable in this view; you can select from the current page.' : <>Page selection adds only the current page. All-matching preview is limited to {GALLERY_SELECTION_LIMIT} and observes the current query once.</>}</small>
        {matchPreview?.status === 'loading' && <p role="status">Loading matching-image preview…</p>}
        {matchPreview?.status === 'error' && <p role="alert">{matchPreview.message}</p>}
        {matchPreview?.status === 'ready' && <section aria-label="Matching image preview">
          {matchPreview.data.manualFeedInventoryUnavailable === true && <p role="alert">Saved-feed list was unavailable when this preview was prepared. This preview covers the selected library only. Choose Refresh collection to try again.</p>}
          <p>{matchPreview.data.matching} observed matches. This is a point-in-time preview, not a live feed; availability may change.</p>
          <ol>{matchPreview.data.photos.map(photo => <li key={photo.url}>{photo.title} · {photo.pool}</li>)}</ol>
          <button disabled={!matchPreview.data.photos.length || !readyPage} onClick={confirmMatching}>Add previewed matches to selection</button>
          <button onClick={cancelPreview}>Cancel preview</button>
        </section>}
        <details className="gallery-help">
          <summary>About this library</summary>
          <p>Browsing and selection never change playback or saved images. Explicit inspector saves can edit supported local and retained Google-cache curation.</p>
          <p>Normal search matches saved title, author, pool and recorded source. Private-comment mode searches only local saved comments. Recorded-crawl-query mode searches recorded search terms; they may be stale or unverified and are not image tags or descriptions. Both private modes send terms in the request body rather than the URL and clear the search when modes change. All words must match (up to 12). The source field may be defaulted, missing or unverified; it is never inferred from URLs and does not establish provider availability. Google creation year uses Google-reported creation time in UTC, not a guaranteed capture date. Added-to-Lumina year uses recorded acquisition in UTC, not when a photo was taken; unknown or unsupported dates can be selected separately. Missing sort values appear last.</p>
          <p>Saved scores do not establish human provenance. Orientation is recorded metadata, not a fresh image measurement; square images may be recorded as landscape, and unknown does not imply a shape. Membership uses strict booleans. Known exclusions are not complete playback eligibility. An Unsplash Plus restriction can follow a known matching URL in a saved source or slideshow snapshot; that does not prove image identity. Google cache presence is not connectivity.</p>
          <p>Selection lasts while Gallery is open. Closing it or reloading clears selection. Exact URLs are temporary keys, not durable identities; selecting alone does not create a feed.</p>
        </details>
      </details>
      <PhotoLinkPanel session={linkSession} pending={linkPending} />
    </div>
    {(appliedQuery.length > 0 || draftQuery !== '' || hasYearDraft || hasDayDraft) && <div className="gallery-active-query" aria-label="Applied gallery query">
      <div>{appliedQuery.map(([label,value])=><span key={label}>{label}: {value}</span>)}
        {draftQuery !== request.q && <small>Search draft not applied.</small>}
        {hasYearDraft && <small>Year draft not applied.</small>}
        {hasDayDraft && <small>Day draft not applied.</small>}</div>
      <button onClick={() => { changeContext(defaultQuery); setDraftQuery(''); setDraftYear(''); setDraftDay(''); }}>Reset search and filters</button>
    </div>}
    <section className="gallery-selection" aria-label="Temporary image selection">
      <div className="gallery-selection-toolbar">
        <p aria-label="Temporary selection counts">{selection.items.length} selected{selection.items.length > 0 && <small> · {onPageCount === null
          ? 'Current page unavailable; counts unknown'
          : `${onPageCount} on this page · ${selection.items.length - onPageCount} elsewhere`}</small>}</p>
        <button ref={reviewButton} aria-expanded={reviewOpen} aria-controls="gallery-selection-review" onClick={() => {
          if (reviewOpen) closeReview(); else setReviewOpen(true);
        }}>Review selection</button>
        {!reviewOpen && selection.items.length > 0 && <button onClick={clearSelection}>Clear selection</button>}
      </div>
      {otherScopeOnPage && <small>Matching URLs may have been selected in a different library or source; check the cards below.</small>}
      {selection.notice && <div role="status" className="gallery-selection-notice">{selection.notice}</div>}
    </section>
    {readyPage && page.scope === 'slideshow' && <p>This slideshow list is a snapshot and may change between reads. To add images to a saved feed, select them in their source library.</p>}
    <div className="gallery-results-heading">
      <h3 ref={heading} tabIndex={-1} aria-label="Gallery results">Photos</h3>
      {page && !unavailable && <p role={busy ? undefined : 'status'}>{busy && `Previous results · ${resultScope} · `}{page.total} images · {page.matching ?? page.total} matching · Page {page.page} of {page.pages}</p>}
    </div>
    {result.status === 'loading' && <>
      <p role="status">Loading gallery…</p>
      {!page && <div className="gallery-loading" aria-hidden="true">
        {[0, 1, 2, 3].map(index => <span className="gallery-media" key={index} />)}
      </div>}
    </>}
    {result.status === 'error' && <div role="alert"><p>{result.message}</p>
      <button onClick={() => loadGallery({ expand: undefined })}>Retry collection</button></div>}
    {page && <>
      {page.status === 'unavailable' ? !busy && <p role="alert">{page.scope.startsWith('manual:')
        ? manualScopeMessage
        : 'Collection unavailable. It may have been renamed, deleted or contain invalid data. Choose another library or retry.'}</p>
        : page.status === 'unknown' ? !busy && <p>Google cache availability unknown. No retained rows are known; this does not establish an empty or connected provider.</p>
        : (page.matching ?? page.total) === 0 ? !busy && <>
          <p>{emptyGalleryMessage(page.total, request.scope)}</p>
          {page.scope === 'all-saved' && page.scope === request.scope && page.total > 0 && <>
            <p>The combined view chooses the first exact-URL row before searching or filtering, so another source may match.
              A source library can still hide duplicates.</p>
            {sourceScopes.length > 0 && <>
              <p>These choices keep the applied search and compatible filters; an unapplied draft is not searched.</p>
              <div className="gallery-secondary-actions">
                {sourceScopes.some(scope => scope.id === 'google-cache') &&
                  <button type="button" onClick={() => { if (readyPage && !pendingRead.current) changeContext({scope:'google-cache'}); }}>
                    Search retained Google cache
                  </button>}
                <button type="button" onClick={() => librarySelect.current?.focus()}>Choose a source library</button>
              </div>
            </>}
          </>}
        </> : <>
        <ul className="permanent-gallery-grid" aria-label="Gallery thumbnails">
          {page.photos.map((photo, index) => {
            const entry=findCurationEntry(curationSession[0],photo.url);
            const cue=quickRatingCue(entry), score=quickRatingScore(photo);
            const selectedObservation=selectedByUrl.get(photo.url);
            const selectionFromElsewhere=readyPage && isOtherGalleryObservation(selectedObservation,photo,page.scope);
            const selectedSource=page.scopes?.find(scope=>scope.id===selectedObservation?.observedScopeId)?.label?.trim()
              || selectedObservation?.observedScope?.trim() || 'an unknown library';
            const pendingSource = photo.sourceReviewPending === true && (page.scope === 'google-cache'
              || (page.scope === 'all-saved' && photo.sourceScopeId === 'google-cache'));
            return <li key={photo.url}>
            <button ref={node => { thumbnails.current[index] = node; }} onClick={() => openImage(index)}
              disabled={busy} aria-label={controlName('Open',photo,index)} aria-expanded={selected === index}
              aria-describedby={describesSort || pendingSource || missingLocalView ? `${quickId}-sort-${index}` : undefined}>
              <GalleryImage photo={photo} recoveredPhoto={recoveredPhoto} suppressSource={missingLocalView} observeThumbnail={observeThumbnail} /><span className="gallery-card-title"><span title={photo.title}>{photo.title}</span></span>
            </button>
            <div className="gallery-card-actions">
              <label className="gallery-select-image">
                <input type="checkbox" checked={selectedByUrl.has(photo.url)} disabled={!readyPage}
                  aria-label={controlName('Select',photo,index)} aria-describedby={selectionFromElsewhere ? `${quickId}-selection-${index}` : undefined} onChange={event => {
                    if (!readyPage) return;
                    if (event.target.checked) addObserved([photo]); else removeObserved(photo.url);
                  }} />
                {selectedByUrl.has(photo.url) ? 'Selected' : 'Select image'}
              </label>
              <button type="button" className="gallery-rate-toggle" disabled={!readyPage}
                ref={node=>{if(node)ratingButtons.current.set(photo.url,node);else ratingButtons.current.delete(photo.url);}}
                aria-label={`${controlName('Rating options for',photo,index)} · ${photo.scoreState==='scored' ? `saved score ${photo.savedScore}` : photo.scoreState}${cue ? ` · ${cue}` : ''}`}
                aria-expanded={quickUrl===photo.url} aria-controls={quickUrl===photo.url ? `${quickId}-rating-${index}` : undefined}
                onClick={()=>changeQuickUrl(quickUrlRef.current===photo.url?null:photo.url)}>
                <span aria-hidden="true">★</span> {score}{cue&&<span aria-hidden="true"> · !</span>}
              </button>
            </div>
            {selectionFromElsewhere && <small id={`${quickId}-selection-${index}`}>Selected from {selectedSource}. The same URL appears here and may represent a different observation; uncheck, then select again to use this one.</small>}
            {quickUrl===photo.url && readyPage && <div id={`${quickId}-rating-${index}`}>
              <PhotoCurationEditor url={photo.url} session={curationSession} quickGallery
                onSaved={url=>refreshCuration(url,{quick:true})} onReview={()=>openImage(index)} />
            </div>}
            <small id={describesSort || pendingSource || missingLocalView ? `${quickId}-sort-${index}` : undefined}>{photo.pool}{pendingSource && ' · Source decision pending'}{missingLocalView && ' · Local file missing or empty when checked'}{photo.exclusions.length > 0 && ` · ${photo.exclusions.join(' · ')}`}
              {(sortContext === 'captured' || missingLocalView) && ` · Google creation (UTC): ${photo.capturedAt?.slice(0,10) ?? 'Unknown'}`}
              {sortContext === 'added' && ` · Added to Lumina (UTC): ${photo.addedAt?.slice(0,10) ?? 'Unknown'}`}
              {sortContext === 'author' && ` · Author: ${photo.author || 'Attribution unavailable'}`}</small>
          </li>;})}
        </ul>
        <nav aria-label="Collection pages">
          <button disabled={busy || page.page <= 1} onClick={() => changePage(page.page - 1)}>Previous page</button>
          <button disabled={busy || page.page >= page.pages} onClick={() => changePage(page.page + 1)}>Next page</button>
        </nav>
      </>}
    </>}
    {selected !== null && <dialog className="permanent-gallery-dialog" aria-label="Collection image inspector"
      onCancel={event => { event.preventDefault(); closeImage(); }}>
      <section className="permanent-gallery-expanded" aria-label="Expanded collection image"
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeImage(); }
        if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.target.closest('textarea,input,select,button,summary,a[href],[contenteditable]')) {
          event.preventDefault(); event.stopPropagation(); moveImage(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}>
      <nav aria-label="Expanded image controls">
        <button onClick={() => closeImage()}>Back to Gallery</button>
        <p className="gallery-image-position" aria-label="Image position" aria-live="polite">{inspectorClosing ? 'Returning to Gallery' : selectedPhoto
          ? `Image ${(page.page - 1) * 24 + selected + 1} of ${page.matching ?? page.total}`
          : result.status === 'loading' ? `Loading page ${request.page}` : result.status === 'error' ? `Page ${request.page} not loaded` : inspectorLabel}</p>
        <button disabled={!selectedPhoto || selected === 0 && page.page === 1} onClick={() => moveImage(-1)}>Previous image</button>
        <button disabled={!selectedPhoto || selected === page.photos.length - 1 && page.page === page.pages} onClick={() => moveImage(1)}>Next image</button>
      </nav>
      <div className="gallery-detail-content">
      <h4 ref={expandedHeading} tabIndex={-1}>{selectedPhoto ? selectedPhoto.title : inspectorLabel}</h4>
      {selectedPhoto ? <>
      <GalleryImage key={`image:${selectedPhoto.url}`} photo={selectedPhoto} expanded suppressSource={missingLocalView} onRetry={() => expandedHeading.current?.focus()}
        onRecovered={photo => setRecoveredPhoto({ photo })} />
      <p className="gallery-attribution">{selectedPhoto.author || 'Attribution unavailable'}</p>
      <details className="gallery-image-facts">
        <summary>Image details</summary>
        <p>Saved score: {selectedPhoto.scoreState === 'scored' ? selectedPhoto.savedScore : selectedPhoto.scoreState ?? 'unknown'} · Membership: {selectedPhoto.membership ?? 'unknown'}</p>
        <p>Added to Lumina: {selectedPhoto.addedAt ?? 'Unknown'}</p>
        <p>Google-reported creation time (UTC): {selectedPhoto.capturedAt ?? 'Unknown'}</p>
        <p>Recorded orientation: {selectedPhoto.orientation ?? 'Unknown'}</p>
        {wallhavenPage && <p><a href={wallhavenPage} target="_blank" rel="noopener noreferrer">Open Wallhaven photo page (new tab)</a><br />
          The page address is derived from the saved image link; it may be unavailable or show different content.</p>}
        <p>{selectedPhoto.pool}{selectedPhoto.exclusions.length > 0 && ` · ${selectedPhoto.exclusions.join(' · ')}`}</p>
      </details>
      <button type="button" disabled={!readyPage || page.scope !== request.scope || !canChangePhotoLinkDraft(linkSession[0])} onClick={() => {
        if (readyPage && page.scope === request.scope && !linkPending.current)
          flushSync(()=>linkSession[1](old=>changePhotoLinkDraft(old,{type:'capture',photo:selectedPhoto,scope:observedScope,scopeId:request.scope})));
      }}>Use this observation for a link</button>
      {linkSession[0].draft.notice && <p role="status">{linkSession[0].draft.notice}</p>}
      {selectedPhoto.sourceReviewPending && <PendingGoogleSourceDecision key={`source-review:${selectedPhoto.url}`} photo={selectedPhoto} onRefresh={() => refreshCuration(selectedPhoto.url)} />}
      <BrokenPhotoRecovery key={`broken-recovery:${selectedPhoto.url}`} photo={selectedPhoto} session={recoverySession} pending={recoveryPending} />
      <PhotoCurationEditor url={selectedPhoto.url} session={curationSession} onSaved={refreshCuration} />
      <PhotoCommentEditor url={selectedPhoto.url} session={commentSession} />
      </> : inspectorClosing ? <p role="status">Returning to Gallery…</p> : result.status === 'loading' ? <p role="status">Loading image page {request.page}…</p>
        : result.status === 'error' || unavailable ? <div role="alert">{confirmedRecovery && <p>Recovery saved; the image page could not be refreshed.</p>}<p>{result.status === 'error' ? result.message
          : page.status === 'unknown' ? 'Library availability is unknown, not confirmed empty. Retry or return to Gallery.'
            : 'Library unavailable. Retry or return to Gallery to choose another library.'}</p>
          <button onClick={() => loadGallery({ expand: request.expand, inspectUrl: request.inspectUrl, recoveryConfirmation: request.recoveryConfirmation }, true)}>Retry image page</button></div>
        : selected === -1 && confirmedRecovery ? <div role="status"><p>Recovery saved; this photo is no longer on this page.</p>
          <p>Return to Gallery to review the remaining results. Source availability is not guaranteed.</p></div>
        : <p role="status">This image is not on this page. It may have moved or no longer match. Return to Gallery; your selection and editor drafts are retained.</p>}
      <span role="status">{recoveryNotice}</span>
      </div>
      <small>Arrow keys browse · Escape returns to photos</small>
    </section></dialog>}
    <section id="gallery-selection-review" className="gallery-selection-review-panel" hidden={!reviewOpen}>
      {reviewOpen && <>
        <div className="gallery-review-heading">
          <h4 ref={reviewHeading} tabIndex={-1}>Selected images</h4>
          <button onClick={closeReview}>Back to photos</button>
          <button disabled={!selection.items.length} onClick={clearSelection}>Clear selection</button>
        </div>
        <p>Saved observations, not confirmed current membership or availability. Back from an image keeps your selection. Closing Gallery or reloading clears it.</p>
        {!selection.items.length && <p>No images selected. Use the checkbox below a thumbnail to select without opening it.</p>}
        <ol className="gallery-selection-review" aria-label="Selected observations">
          {selection.items.map((photo, index) => <li key={photo.url}>
            <p>{photo.title}</p>
            <small>{galleryObservationSourceLabel(photo)}</small>
            <details><summary>Saved details</summary>
              <small>Pool: {photo.pool} · {photo.author || 'Attribution unavailable'} · Saved score: {photo.scoreState === 'scored' ? photo.savedScore : photo.scoreState ?? 'unknown'} · Membership: {photo.membership ?? 'unknown'}{photo.exclusions.length > 0 && ` · ${photo.exclusions.join(' · ')}`}</small>
            </details>
            <button aria-label={`Remove selection ${index + 1}`} onClick={() => { reviewHeading.current?.focus(); removeObserved(photo.url); }}>Remove</button>
          </li>)}
        </ol>
      </>}
      <BatchRating items={selection.items} session={curationSession} active={reviewOpen} onUpdated={() => refreshCuration(null)} />
      <ManualFeedCreator items={selection.items} active={reviewOpen} selectedCategories={selectedCategories} onPlayManual={onPlayManual} onStopManual={onStopManual} fallbackCategory={fallbackCategory}
        onCatalogRefresh={refreshCatalog} />
    </section>
  </div>;
}

export default function PermanentGallery({ commentSession, curationSession, recoverySession, recoveryPending, linkSession, linkPending, selectedCategories, onPlayManual, onStopManual, fallbackCategory, children }) {
  const [open, setOpen] = useState(false);
  const [scopeRequest, setScopeRequest] = useState(null);
  const hintId = useId();
  const openScope = (scope, source) => { setScopeRequest({ scope, ...(source ? {source} : {}) }); setOpen(true); };
  return <><section className="permanent-gallery">
    {photoLinkUncertain(linkSession[0]) && <p role="alert">A photo-link action is unconfirmed and may have completed. Open Gallery and Photo links to review it.</p>}
    <button className="permanent-gallery-toggle" aria-expanded={open} aria-controls="permanent-gallery-content"
      aria-label="Gallery" aria-describedby={open ? undefined : hintId}
      onClick={() => { if (open) setScopeRequest(null); setOpen(!open); }}>
      <strong>Gallery</strong>
      <svg aria-hidden="true" focusable="false" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d={open ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'} />
      </svg>
    </button>
    {!open && <p id={hintId} className="gallery-toggle-hint">Browse libraries</p>}
    {open && <div id="permanent-gallery-content"><GalleryBrowser commentSession={commentSession} curationSession={curationSession} recoverySession={recoverySession} recoveryPending={recoveryPending} linkSession={linkSession} linkPending={linkPending} scopeRequest={scopeRequest} selectedCategories={selectedCategories} onPlayManual={onPlayManual} onStopManual={onStopManual} fallbackCategory={fallbackCategory} /></div>}
  </section>{children?.(open, openScope)}</>;
}
