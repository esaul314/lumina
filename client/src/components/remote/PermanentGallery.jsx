import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { permanentGalleryRequest, readPermanentGallery, readGallerySelectionPreview, galleryThumbnailUrl, emptyGallerySelection, updateGallerySelection, GALLERY_SELECTION_LIMIT, findCurationEntry } from '../../state/permanentGallery.js';
import './permanentGallery.css';
import PhotoCommentEditor from './PhotoCommentEditor';
import PhotoCurationEditor from './PhotoCurationEditor';
import ManualFeedCreator from './ManualFeedCreator';
import BatchRating from './BatchRating';

// Image failure is presentation state, never the slideshow's broken-photo effect.
function GalleryImage({ photo, expanded = false }) {
  // ponytail: a fresh gallery observation retries a failed image without a counter or timer.
  const [failedPhoto, setFailedPhoto] = useState(null);
  const source = expanded ? photo.url : galleryThumbnailUrl(photo.url);
  return <div className={`gallery-media${expanded ? ' gallery-media-expanded' : ''}`}>
    {failedPhoto === photo ? <span role="status">Image unavailable · collection unchanged</span>
      : <img src={source} alt={photo.title} loading={expanded ? 'eager' : 'lazy'}
        referrerPolicy="no-referrer" onError={event => {
          // ponytail: a rejected variant gets one attempt at the unmodified source.
          if (source !== photo.url && event.currentTarget.getAttribute('src') === source) event.currentTarget.src = photo.url;
          else setFailedPhoto(photo);
        }} />}
  </div>;
}

const defaultQuery = { q: '', sort: 'stored', creationYear: 'any', score: 'any', scoreMin: 'any', scoreMax: 'any', membership: 'any', orientation: 'any', source: 'any', exclusion: 'all', commentPresence: 'any', privateCommentSearch: false, privateCrawlSearch: false };
const sortOptions = [['stored','Stored order'],['title','Title A–Z'],['title-desc','Title Z–A'],['author','Author A–Z'],['author-desc','Author Z–A'],['pool','Pool A–Z'],['pool-desc','Pool Z–A'],['score','Saved score low–high'],['score-desc','Saved score high–low'],['captured','Google creation: oldest first'],['captured-desc','Google creation: newest first'],['added','Added to Lumina: oldest first'],['added-desc','Added to Lumina: newest first']];
const scoreOptions = [['any','Any score state'],['scored','Scored'],['unrated','Unrated'],['unknown','Unknown / invalid'],...Array.from({length:10},(_,i)=>[String(i+1),String(i+1)])];
const membershipOptions = [['any','Any membership'],['true','Permanent'],['false','Not permanent'],['unknown','Unknown membership']];
const orientationOptions = [['any','Any orientation'],['portrait','Recorded portrait'],['landscape','Recorded landscape'],['unknown','Unknown / invalid']];
const sourceOptions = [['any','Any source field'],['curated','Curated / default'],['google_photos','Google Photos'],['unsplash','Unsplash'],['wallhaven','Wallhaven'],['reddit','Reddit'],['picsum','Picsum'],['bing','Bing'],['tumblr','Tumblr'],['tumblr_tagged','Tumblr tagged'],['metmuseum','Met Museum'],['artic','Art Institute'],['nasa_apod','NASA APOD'],['midjourney_useapi','Midjourney'],['lexica','Lexica'],['ai','Midjourney or Lexica'],['other','Other recorded value'],['unknown','Missing / invalid']];
const exclusionOptions = [['all','Any exclusion state'],['any','Any known exclusion'],['none','No known exclusions'],['banned','Banned rating'],['broken','Marked broken'],['keyword','Excluded keyword']];

// ponytail: derive small rating cues from the existing curation session.
const quickRatingCue = entry => entry?.uncertain ? 'unconfirmed'
  : entry?.latest ? 'conflict' : entry && Object.keys(entry.draft).length ? 'unsaved' : '';
const quickRatingScore = photo => photo.scoreState === 'scored' ? String(photo.savedScore) : 'Rate';

function GalleryBrowser({ commentSession, curationSession, scopeRequest, selectedCategories, onPlayManual, onStopManual, fallbackCategory }) {
  const [request, setRequest] = useState({ page: 1, focus: Boolean(scopeRequest), scope: scopeRequest?.scope ?? 'permanent', ...defaultQuery, ...(scopeRequest?.source ? {source:scopeRequest.source} : {}) });
  const lastScopeRequest = useRef(scopeRequest);
  const [result, setResult] = useState({ status: 'loading' });
  const [draftQuery, setDraftQuery] = useState('');
  const [draftYear, setDraftYear] = useState('');
  const [selected, setSelected] = useState(null);
  const [quickUrl, setQuickUrl] = useState(null), quickId = useId();
  const quickFocus = useRef(null), quickUrlRef = useRef(quickUrl), ratingButtons = useRef(new Map());
  quickUrlRef.current = quickUrl;
  const [selection, setSelection] = useState(emptyGallerySelection);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [matchPreview, setMatchPreview] = useState(null);
  const pendingPreview = useRef(null);
  const inspectedUrl = useRef(null), pendingRead = useRef(null);
  const reviewHeading = useRef(null), reviewButton = useRef(null);
  const heading = useRef(null), expandedHeading = useRef(null), thumbnails = useRef([]);
  const returnIndex = useRef(0), returnScroll = useRef(null), inspectorHistory = useRef(null);
  // ponytail: a query transition invalidates the only pending observation, without a second store.
  const cancelPreview = () => { pendingPreview.current?.abort(); pendingPreview.current = null; setMatchPreview(null); };
  useEffect(() => () => pendingPreview.current?.abort(), []);
  const queryContext = value => ({ scope: value.scope, q: value.q, sort: value.sort, creationYear: value.creationYear, score: value.score, scoreMin: value.scoreMin, scoreMax: value.scoreMax, membership: value.membership, orientation: value.orientation, source: value.source, exclusion: value.exclusion, commentPresence: value.commentPresence, ...(value.privateCommentSearch ? {privateCommentSearch:true} : {}), ...(value.privateCrawlSearch ? {privateCrawlSearch:true} : {}) });

  useEffect(() => {
    const controller = new AbortController();
    pendingRead.current = controller;
    let current = true;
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
        if (request.privateCommentSearch && data.privateCommentSearch !== true) throw new Error('Private comment search is unavailable on this server.');
        if (request.privateCrawlSearch && data.privateCrawlSearch !== true) throw new Error('Private crawl-query search is unavailable on this server.');
        if ((request.scoreMin !== 'any' && data.scoreMin !== request.scoreMin)
          || (request.scoreMax !== 'any' && data.scoreMax !== request.scoreMax)) {
          throw new Error('Saved-score range is unavailable on this server.');
        }
        if (request.creationYear !== 'any' && data.creationYear !== request.creationYear) {
          throw new Error('Google creation-year filter is unavailable on this server.');
        }
        if (request.orientation !== 'any' && data.orientation !== request.orientation) {
          throw new Error('Recorded orientation filter is unavailable on this server.');
        }
        if (request.source !== 'any' && data.source !== request.source) {
          throw new Error('Source-field filter is unavailable on this server.');
        }
        if (request.commentPresence !== 'any' && data.commentPresence !== request.commentPresence) {
          throw new Error('Comment-presence filter is unavailable on this server.');
        }
        pendingRead.current = null;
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
      });
    return () => { current = false; controller.abort(); };
  }, [request]);

  useEffect(() => {
    if (result.status !== 'loading' && request.focus && inspectorHistory.current === null) {
      const button = ratingButtons.current.get(quickFocus.current);
      quickFocus.current = null;
      (button && !button.disabled ? button : heading.current)?.focus();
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
  const knownYears = result.status === 'ready' && page?.scope === request.scope && Array.isArray(page.creationYears)
    ? page.creationYears : [];
  // One transition marks old rows inert immediately, before the fetch effect starts.
  const loadGallery = (patch, keepInspector = false, focus = true, focusUrl = null) => {
    quickFocus.current = focusUrl;
    pendingRead.current?.abort();
    cancelPreview();
    returnScroll.current = null;
    if (!keepInspector) { setSelected(null); inspectedUrl.current = null; }
    setResult(previous => ({ status: 'loading', data: previous.data }));
    setRequest(previous => ({ ...previous, inspectUrl:undefined, ...(typeof patch === 'function' ? patch(previous) : patch), focus }));
  };
  // ponytail: direct entry reuses the existing gallery transition before paint.
  useLayoutEffect(() => {
    if (lastScopeRequest.current === scopeRequest) return;
    lastScopeRequest.current = scopeRequest;
    if (scopeRequest) loadGallery({ scope: scopeRequest.scope, page: 1, expand: undefined, ...(scopeRequest.source ? {source:scopeRequest.source} : {}) });
  }, [scopeRequest]);

  const changePage = (next, expand) => { setQuickUrl(null); loadGallery({ page: next, expand }, expand !== undefined); };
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
    setQuickUrl(null);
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
  const changeContext = patch => { setQuickUrl(null); loadGallery({ ...patch, page: 1, expand: undefined }); };
  const inspectorClosing = inspectorHistory.current === 'closing';
  const unavailable = ['unknown', 'unavailable'].includes(page?.status);
  const inspectorLabel = inspectorClosing ? 'Returning to Gallery'
    : ({ loading: 'Loading image page', error: 'Image page unavailable' }[result.status]
      ?? { unknown: 'Library availability unknown', unavailable: 'Library unavailable' }[page?.status]
      ?? 'Image not on this page');
  const selectedPhoto = inspectorHistory.current === 'open' && result.status === 'ready' && !unavailable ? page?.photos[selected] : undefined;
  inspectedUrl.current = selectedPhoto?.url ?? null;
  const refreshCatalog = () => {
    const url = inspectedUrl.current, keepInspector = inspectorHistory.current === 'open';
    loadGallery(previous => url ? { inspectUrl: url, expand: undefined }
      : { inspectUrl: previous.inspectUrl, expand: undefined }, keepInspector, false);
  };
  const refreshCuration = (savedUrl, {quick = false} = {}) => {
    // A save may settle after navigation. Refresh the current intent, not its old render.
    const url = inspectedUrl.current, keepInspector = inspectorHistory.current === 'open';
    const quickStillOpen = quick && quickUrlRef.current === savedUrl;
    loadGallery(previous => url ? { inspectUrl: url, expand: undefined }
      : { inspectUrl: previous.inspectUrl, expand: previous.expand }, keepInspector,
    !quick || quickStillOpen || keepInspector, quickStillOpen ? savedUrl : null);
  };
  const busy = result.status !== 'ready';
  const readyPage = !busy && page && !['unknown', 'unavailable'].includes(page.status);
  const titleKey = title => title.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
  // ponytail: the bounded current page is enough to distinguish visible controls.
  const titleCounts = (page?.photos ?? []).reduce((counts,photo) => {
    const key=titleKey(photo.title);counts.set(key,(counts.get(key) ?? 0)+1);return counts;
  },new Map());
  const controlName = (action,photo,index) => `${action} ${photo.title}${titleCounts.get(titleKey(photo.title)) > 1 ? ` · item ${index+1} on this page` : ''}`;
  const selectedUrls = new Set(selection.items.map(photo => photo.url));
  const onPageCount = readyPage ? page.photos.filter(photo => selectedUrls.has(photo.url)).length : null;
  const observedScope = page?.scopes?.find(scope => scope.id === request.scope)?.label ?? request.scope;
  const addObserved = photos => {
    if (readyPage) setSelection(previous => updateGallerySelection(previous, { type: 'add', photos, scope: observedScope, scopeId: request.scope }));
  };
  const removeObserved = url => setSelection(previous => updateGallerySelection(previous, { type: 'remove', url }));
  const previewMatching = async () => {
    if (!readyPage) return;
    cancelPreview();
    const controller = new AbortController(); pendingPreview.current = controller;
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
    }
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
    request.score !== defaultQuery.score && ['Score', scoreOptions.find(([value])=>value===request.score)?.[1] ?? request.score],
    request.scoreMin !== 'any' && ['Minimum score', request.scoreMin],
    request.scoreMax !== 'any' && ['Maximum score', request.scoreMax],
    request.membership !== defaultQuery.membership && ['Membership', membershipOptions.find(([value])=>value===request.membership)?.[1] ?? request.membership],
    request.orientation !== defaultQuery.orientation && ['Orientation', orientationOptions.find(([value])=>value===request.orientation)?.[1] ?? request.orientation],
    request.source !== defaultQuery.source && ['Source field', sourceOptions.find(([value])=>value===request.source)?.[1] ?? request.source],
    request.exclusion !== defaultQuery.exclusion && ['Exclusions', exclusionOptions.find(([value])=>value===request.exclusion)?.[1] ?? request.exclusion],
    request.commentPresence !== 'any' && ['Private comment', request.commentPresence]
  ].filter(Boolean);
  const filterCount = appliedQuery.filter(([label])=>label!=='Search').length;
  const resultScope = page?.scopes?.find(scope=>scope.id===page.scope)?.label ?? page?.scope;
  const clearSelection = () => {
    (reviewOpen ? reviewHeading : reviewButton).current?.focus();
    setSelection(previous => updateGallerySelection(previous, { type: 'clear' }));
  };
  const closeReview = () => { setReviewOpen(false); reviewButton.current?.focus(); };
  return <div className="permanent-gallery-browser" aria-busy={result.status === 'loading'}>
    <div className="gallery-query gallery-query-primary">
      <label>Library<select aria-label="Library" value={request.scope} onChange={event => changeContext({ scope: event.target.value })}>
        {(page?.scopes ?? [{ id: request.scope, label: request.scope === 'permanent' ? 'Permanent collection' : request.scope }]).map(scope =>
          <option key={scope.id} value={scope.id}>{scope.label}{scope.status && scope.status !== 'available' ? ' · ' + scope.status : ''}</option>)}
        {page?.scopes && !page.scopes.some(scope => scope.id === request.scope) && <option value={request.scope}>Unavailable library</option>}
      </select></label>
      <form onSubmit={event => { event.preventDefault(); changeContext({ q: draftQuery }); }}>
        <label>Search images<input type="search" placeholder={request.privateCommentSearch ? 'Private comments' : request.privateCrawlSearch ? 'Recorded crawl query' : 'Title, author, pool or source'} maxLength={200} value={draftQuery} onChange={event => setDraftQuery(event.target.value)} /></label>
        <label><input type="checkbox" checked={request.privateCommentSearch} onChange={event => {
          setDraftQuery(''); changeContext({q:'', privateCommentSearch:event.target.checked, privateCrawlSearch:false});
        }} />Search private comments</label>
        <label><input type="checkbox" checked={request.privateCrawlSearch} onChange={event => {
          setDraftQuery(''); changeContext({q:'', privateCrawlSearch:event.target.checked, privateCommentSearch:false});
        }} />Search recorded crawl queries</label>
        <button type="submit" aria-label="Search images">Search</button>
      </form>
    </div>
    <div className="gallery-toolbar">
      <details className="gallery-filters">
        <summary>Sort &amp; filters{filterCount > 0 && ` (${filterCount})`}</summary>
        <div className="gallery-query">
          <label>Sort images<select aria-label="Sort images" value={request.sort} onChange={event => changeContext({ sort: event.target.value })}>
            {sortOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
          <form onSubmit={event => { event.preventDefault(); changeContext({creationYear:draftYear || 'any'}); }}>
            <label>Google creation year (UTC)<input type="text" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} list={quickId + '-years'} value={draftYear} onChange={event => setDraftYear(event.target.value)} placeholder="Any year" /></label>
            <datalist id={quickId + '-years'}>{knownYears.map(year => <option key={year} value={year} />)}</datalist>
            <button type="submit">Apply year</button>
            {draftYear !== (request.creationYear === 'any' ? '' : request.creationYear) && <small>Year draft not applied.</small>}
            <small>Suggestions are recorded Google creation years in this library; unknown dates are excluded when a year is set.</small>
          </form>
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
        </div>
      </details>
      <details className="gallery-options">
        <summary>More options</summary>
        <div className="gallery-secondary-actions">
          <button disabled={busy} onClick={() => loadGallery({ expand: undefined })}>Refresh collection</button>
          <button disabled={!readyPage || !page.photos.length} onClick={() => addObserved(page.photos)}>Add current page to selection</button>
          <button disabled={!readyPage || matchPreview?.status === 'loading'} onClick={previewMatching}>Preview all matching images</button>
        </div>
        <small>Page selection adds only the current page. All-matching preview is limited to {GALLERY_SELECTION_LIMIT} and observes the current query once.</small>
        {matchPreview?.status === 'loading' && <p role="status">Loading matching-image preview…</p>}
        {matchPreview?.status === 'error' && <p role="alert">{matchPreview.message}</p>}
        {matchPreview?.status === 'ready' && <section aria-label="Matching image preview">
          <p>{matchPreview.data.matching} observed matches. This is a point-in-time preview, not a live feed; availability may change.</p>
          <ol>{matchPreview.data.photos.map(photo => <li key={photo.url}>{photo.title} · {photo.pool}</li>)}</ol>
          <button disabled={!matchPreview.data.photos.length || !readyPage} onClick={confirmMatching}>Add previewed matches to selection</button>
          <button onClick={cancelPreview}>Cancel preview</button>
        </section>}
        <details className="gallery-help">
          <summary>About this library</summary>
          <p>Browsing and selection never change playback or saved images. Explicit inspector saves can edit supported local curation.</p>
          <p>Normal search matches saved title, author, pool and recorded source. Private-comment mode searches only local saved comments. Recorded-crawl-query mode searches recorded search terms; they may be stale or unverified and are not image tags or descriptions. Both private modes send terms in the request body rather than the URL and clear the search when modes change. All words must match (up to 12). The source field may be defaulted, missing or unverified; it is never inferred from URLs and does not establish provider availability. The year filter uses Google-reported creation time in UTC, not a guaranteed capture date. Added dates describe recorded Lumina acquisition, not when a photo was taken; missing sort values appear last.</p>
          <p>Saved scores do not establish human provenance. Orientation is recorded metadata, not a fresh image measurement; square images may be recorded as landscape, and unknown does not imply a shape. Membership uses strict booleans. Known exclusions are not complete playback eligibility. Google cache presence is not connectivity.</p>
          <p>Selection lasts while Gallery is open. Closing it or reloading clears selection. Exact URLs are temporary keys, not durable identities; selecting alone does not create a feed.</p>
        </details>
      </details>
    </div>
    {(appliedQuery.length > 0 || draftQuery !== '') && <div className="gallery-active-query" aria-label="Applied gallery query">
      <div>{appliedQuery.map(([label,value])=><span key={label}>{label}: {value}</span>)}
        {draftQuery !== request.q && <small>Search draft not applied.</small>}</div>
      <button onClick={() => { setDraftQuery(''); setDraftYear(''); changeContext(defaultQuery); }}>Reset search and filters</button>
    </div>}
    <section className="gallery-selection" aria-label="Temporary image selection">
      <div className="gallery-selection-toolbar">
        <p aria-label="Temporary selection counts">{selection.items.length} selected{selection.items.length > 0 && <small> · {onPageCount === null
          ? 'Current page unavailable; counts unknown'
          : `${onPageCount} on this page · ${selection.items.length - onPageCount} elsewhere`}</small>}</p>
        <button ref={reviewButton} aria-expanded={reviewOpen} aria-controls="gallery-selection-review" onClick={() => {
          if (reviewOpen) closeReview(); else setReviewOpen(true);
        }}>Review selection</button>
        {!reviewOpen && <button disabled={!selection.items.length} onClick={clearSelection}>Clear selection</button>}
      </div>
      {selection.notice && <div role="status" className="gallery-selection-notice">{selection.notice}</div>}
    </section>
    <div className="gallery-results-heading">
      <h3 ref={heading} tabIndex={-1} aria-label="Gallery results">Photos</h3>
      {page && <p role={busy ? undefined : 'status'}>{busy && `Previous results · ${resultScope} · `}{page.total} images · {page.matching ?? page.total} matching · Page {page.page} of {page.pages}</p>}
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
      {page.status === 'unavailable' ? <p role="alert">Collection unavailable. It may have been renamed, deleted or contain invalid data. Choose another library or retry.</p>
        : page.status === 'unknown' ? <p>Google cache availability unknown. No retained rows are known; this does not establish an empty or connected provider.</p>
        : (page.matching ?? page.total) === 0 ? <p>{page.total ? 'No images match this search.' : request.scope === 'permanent' ? 'No permanent images yet. Include an image in the Permanent collection to see it here.' : 'This stored collection is empty.'}</p> : <>
        <ul className="permanent-gallery-grid" aria-label="Gallery thumbnails">
          {page.photos.map((photo, index) => {
            const entry=findCurationEntry(curationSession[0],photo.url);
            const cue=quickRatingCue(entry), score=quickRatingScore(photo);
            return <li key={photo.url}>
            <button ref={node => { thumbnails.current[index] = node; }} onClick={() => openImage(index)}
              disabled={busy} aria-label={controlName('Open',photo,index)} aria-expanded={selected === index}>
              <GalleryImage photo={photo} /><span className="gallery-card-title"><span title={photo.title}>{photo.title}</span></span>
            </button>
            <div className="gallery-card-actions">
              <label className="gallery-select-image">
                <input type="checkbox" checked={selectedUrls.has(photo.url)} disabled={!readyPage}
                  aria-label={controlName('Select',photo,index)} onChange={event => {
                    if (!readyPage) return;
                    if (event.target.checked) addObserved([photo]); else removeObserved(photo.url);
                  }} />
                {selectedUrls.has(photo.url) ? 'Selected' : 'Select image'}
              </label>
              <button type="button" className="gallery-rate-toggle" disabled={!readyPage}
                ref={node=>{if(node)ratingButtons.current.set(photo.url,node);else ratingButtons.current.delete(photo.url);}}
                aria-label={`${controlName('Rate',photo,index)} · ${photo.scoreState==='scored' ? `saved score ${photo.savedScore}` : photo.scoreState}${cue ? ` · ${cue}` : ''}`}
                aria-expanded={quickUrl===photo.url} aria-controls={quickUrl===photo.url ? `${quickId}-rating-${index}` : undefined}
                onClick={()=>setQuickUrl(current=>current===photo.url?null:photo.url)}>
                <span aria-hidden="true">★</span> {score}{cue&&<span aria-hidden="true"> · !</span>}
              </button>
            </div>
            {quickUrl===photo.url && readyPage && <div id={`${quickId}-rating-${index}`}>
              <PhotoCurationEditor url={photo.url} session={curationSession} quickGallery
                onSaved={url=>refreshCuration(url,{quick:true})} onReview={()=>openImage(index)} />
            </div>}
            <small>{photo.pool}{photo.exclusions.length > 0 && ` · ${photo.exclusions.join(' · ')}`}
              {request.sort.startsWith('captured') && ` · Google creation (UTC): ${photo.capturedAt?.slice(0,10) ?? 'Unknown'}`}</small>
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
        if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.target.closest('textarea,input,select,button,summary,[contenteditable]')) {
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
      <GalleryImage key={selectedPhoto.url} photo={selectedPhoto} expanded />
      <p className="gallery-attribution">{selectedPhoto.author || 'Attribution unavailable'}</p>
      <details className="gallery-image-facts">
        <summary>Image details</summary>
        <p>Saved score: {selectedPhoto.scoreState === 'scored' ? selectedPhoto.savedScore : selectedPhoto.scoreState ?? 'unknown'} · Membership: {selectedPhoto.membership ?? 'unknown'}</p>
        <p>Added to Lumina: {selectedPhoto.addedAt ?? 'Unknown'}</p>
        <p>Google-reported creation time (UTC): {selectedPhoto.capturedAt ?? 'Unknown'}</p>
        <p>Recorded orientation: {selectedPhoto.orientation ?? 'Unknown'}</p>
        <p>{selectedPhoto.pool}{selectedPhoto.exclusions.length > 0 && ` · ${selectedPhoto.exclusions.join(' · ')}`}</p>
      </details>
      <PhotoCurationEditor url={selectedPhoto.url} session={curationSession} onSaved={refreshCuration} />
      <PhotoCommentEditor url={selectedPhoto.url} session={commentSession} />
      </> : inspectorClosing ? <p role="status">Returning to Gallery…</p> : result.status === 'loading' ? <p role="status">Loading image page {request.page}…</p>
        : result.status === 'error' || unavailable ? <div role="alert"><p>{result.status === 'error' ? result.message
          : page.status === 'unknown' ? 'Library availability is unknown, not confirmed empty. Retry or return to Gallery.'
            : 'Library unavailable. Retry or return to Gallery to choose another library.'}</p>
          <button onClick={() => loadGallery({ expand: request.expand, inspectUrl: request.inspectUrl }, true)}>Retry image page</button></div>
        : <p role="status">This image is not on this page. It may have moved or no longer match. Return to Gallery; your selection and editor drafts are retained.</p>}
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
        <p>Saved observations, not confirmed current membership or availability. Closing Gallery or reloading clears selection.</p>
        {!selection.items.length && <p>No images selected. Use the checkbox below a thumbnail to select without opening it.</p>}
        <ol className="gallery-selection-review" aria-label="Selected observations">
          {selection.items.map((photo, index) => <li key={photo.url}>
            <p>{photo.title}</p>
            <small>{photo.observedScope}</small>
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

export default function PermanentGallery({ commentSession, curationSession, selectedCategories, onPlayManual, onStopManual, fallbackCategory, children }) {
  const [open, setOpen] = useState(false);
  const [scopeRequest, setScopeRequest] = useState(null);
  const openScope = (scope, source) => { setScopeRequest({ scope, ...(source ? {source} : {}) }); setOpen(true); };
  return <><section className="permanent-gallery">
    <button className="permanent-gallery-toggle" aria-expanded={open} aria-controls="permanent-gallery-content"
      aria-label="Gallery" onClick={() => { if (open) setScopeRequest(null); setOpen(!open); }}><strong>Gallery</strong><span>{open ? 'Hide' : 'Browse libraries'}</span></button>
    {open && <div id="permanent-gallery-content"><GalleryBrowser commentSession={commentSession} curationSession={curationSession} scopeRequest={scopeRequest} selectedCategories={selectedCategories} onPlayManual={onPlayManual} onStopManual={onStopManual} fallbackCategory={fallbackCategory} /></div>}
  </section>{children?.(open, openScope)}</>;
}
