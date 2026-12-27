// @ts-check
// Pure read plan and response boundary; no slideshow command/fallback transport.

// ponytail: recognize exact public display forms, never change the saved identity.
/** @param {string} url */
const wallhavenImageMatch = url => {
  const match = /^https:\/\/w\.wallhaven\.cc\/full\/([a-z0-9]{2})\/wallhaven-([a-z0-9]{6})\.(?:jpg|png)(?![\s\S])/.exec(url);
  return match && match[2].startsWith(match[1]) ? match : null;
};

/** A provider page is a review clue, not a claim of photo identity. @param {string} url @returns {string|null} */
export const galleryWallhavenPageUrl = url => {
  const match = wallhavenImageMatch(url);
  return match ? `https://wallhaven.cc/w/${match[2]}` : null;
};

// ponytail: only canonical local Google media paths can reach the cache-only check.
/** @param {string} url @returns {string|null} */
export const localGoogleThumbnailPath = url => {
  const google = /^\/api\/google-photos\/media\/([A-Za-z0-9_-]+)\?w=2560&h=1440(?![\s\S])/.exec(url);
  return google ? `/api/google-photos/thumbnail/${google[1]}` : null;
};

/** @param {string} url @returns {string} */
export const galleryThumbnailUrl = url => {
  const google = localGoogleThumbnailPath(url);
  if (google) return google;
  const wallhaven = wallhavenImageMatch(url);
  if (wallhaven) {
    return `https://th.wallhaven.cc/lg/${wallhaven[1]}/${wallhaven[2]}.jpg`;
  }
  return /^https:\/\/images\.unsplash\.com\/photo-[a-zA-Z0-9-]+\?q=80&w=2560&auto=format&fit=crop(?![\s\S])/.test(url)
    ? url.replace('&w=2560&', '&w=512&') : url;
};

/** @param {number} page @param {{scope?: string, q?: string, sort?: string, creationYear?: string, creationDay?: string, addedYear?: string, score?: string, scoreMin?: string, scoreMax?: string, membership?: string, orientation?: string, source?: string, exclusion?: string, commentPresence?: string, localFile?: string, inSlideshow?: string, privateCommentSearch?: boolean, privateCrawlSearch?: boolean}} context */
export const permanentGalleryRequest = (page, context = {}) => {
  const {privateCommentSearch, privateCrawlSearch, ...query} = context;
  return privateCommentSearch === true || privateCrawlSearch === true || Boolean(query.creationDay)
    ? {path:'/api/admin/permanent-gallery', options:{method:'POST', cache:'no-store',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({page:String(page),pageSize:'24',...query,...(privateCommentSearch ? {privateCommentSearch:true} : privateCrawlSearch ? {privateCrawlSearch:true} : {})})}}
    : {path:`/api/admin/permanent-gallery?page=${page}&pageSize=24${Object.entries(query).map(([key, value]) => `&${key}=${encodeURIComponent(value)}`).join('')}`,
      options:{method:'GET',cache:'no-store'}};
};

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @returns {value is number} */
const positive = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
/** @typedef {{url: string, title: string, pool: string, author?: string|null, addedAt?: string, capturedAt?: string, orientation?: string, savedScore?: number|null, scoreState?: string, membership?: string, sourceScopeId?: string, exclusions: string[]}} GalleryPhoto */
/** @typedef {GalleryPhoto & {observedScope: string, observedScopeId?: string, observedViewScopeId?: string}} GalleryObservation */
/** @typedef {{items: ReadonlyArray<GalleryObservation>, notice: string}} GallerySelection */
/** @param {unknown} photo @returns {photo is GalleryPhoto} */
const isGalleryPhoto = photo => isRecord(photo) && typeof photo.url === 'string' && Boolean(photo.url.trim())
  && typeof photo.title === 'string' && typeof photo.pool === 'string'
  && (photo.author === undefined || photo.author === null || typeof photo.author === 'string')
  && (photo.addedAt === undefined || typeof photo.addedAt === 'string')
  && (photo.capturedAt === undefined || typeof photo.capturedAt === 'string')
  && (photo.orientation === undefined || photo.orientation === 'portrait' || photo.orientation === 'landscape')
  && (photo.sourceReviewPending === undefined || typeof photo.sourceReviewPending === 'boolean')
  && (photo.sourceScopeId === undefined || typeof photo.sourceScopeId === 'string')
  && (photo.savedScore === undefined || photo.savedScore === null || (typeof photo.savedScore === 'number'
    && Number.isInteger(photo.savedScore) && photo.savedScore >= 1 && photo.savedScore <= 10))
  && (photo.scoreState === undefined || typeof photo.scoreState === 'string' && ['scored', 'unrated', 'unknown'].includes(photo.scoreState))
  && (photo.membership === undefined || typeof photo.membership === 'string' && ['true', 'false', 'unknown'].includes(photo.membership))
  && Array.isArray(photo.exclusions) && photo.exclusions.every(label => typeof label === 'string');

// A combined-view selection must retain the actual source, not the combined scope.
const hasSourceScope = photo => isGalleryPhoto(photo) && (
  photo.sourceScopeId === 'local:' + photo.pool
  || (photo.sourceScopeId === 'google-cache' && photo.pool === 'Google Photos')
);

// Permanent may also be read from an older server; an absent tag stays unqualified.
/** @param {unknown} scope */
const combinedSourceScope = scope => scope === 'all-saved' || scope === 'permanent';
/** @param {unknown} scope @returns {(photo:GalleryPhoto)=>boolean} */
const validSourceScope = scope => photo => !combinedSourceScope(scope)
  || (scope === 'permanent' && photo.sourceScopeId === undefined) || hasSourceScope(photo);

/** @param {unknown} data */
export const readPermanentGallery = data => {
  const count = isRecord(data) ? data.matching ?? data.total : null;
  if (!isRecord(data) || !positive(data.page) || data.pageSize !== 24 || !positive(data.pages)
    || typeof data.total !== 'number' || !Number.isSafeInteger(data.total) || data.total < 0 || data.page > data.pages
    || data.pages !== Math.max(1, Math.ceil(Number(count) / data.pageSize))
    || !Array.isArray(data.photos) || data.photos.length > data.pageSize
    || data.photos.length !== Math.min(24, Math.max(0, Number(count) - (data.page - 1) * 24))
    || (data.matching !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > data.total))
    || (data.scopes !== undefined && (!Array.isArray(data.scopes) || !data.scopes.every(item => isRecord(item)
      && typeof item.id === 'string' && typeof item.label === 'string' && ['available', 'unavailable', 'unknown'].includes(String(item.status)))))
    || (data.status !== undefined && !['available', 'unavailable', 'unknown'].includes(String(data.status)))
    || (data.manualFeedInventoryUnavailable !== undefined && typeof data.manualFeedInventoryUnavailable !== 'boolean')
    || new Set(data.photos.map(photo => photo?.url)).size !== data.photos.length
    || !data.photos.every(isGalleryPhoto)) {
    throw new Error('Invalid permanent collection response.');
  }
  return data;
};


// A response is an observation of one query, not proof about a different scope.
/** @param {Record<string, unknown>} data @param {Record<string, unknown>} request */
export const readGalleryQuery = (data, request) => {
  const checks = [
    [['scope', 'sort'], 'Gallery library or sort does not match the request.'],
    [['score', 'exclusion'], 'Saved-score or exclusion filter is unavailable on this server.'],
    [['scoreMin', 'scoreMax'], 'Saved-score range is unavailable on this server.'],
    [['membership'], 'Membership filter is unavailable on this server.'],
    [['creationYear'], 'Google creation-year filter is unavailable on this server.'],
    [['addedYear'], 'Lumina acquisition-year filter is unavailable on this server.'],
    [['orientation'], 'Recorded orientation filter is unavailable on this server.'],
    [['source'], 'Source-field filter is unavailable on this server.'],
    [['commentPresence'], 'Comment-presence filter is unavailable on this server.']
  ];
  const mismatch = checks.find(([keys]) => keys.some(key => data[key] !== request[key]));
  if (mismatch) throw new Error(mismatch[1]);
  if (request.creationDay && data.creationDay !== request.creationDay) throw new Error('Google creation-day filter is unavailable on this server.');
  if ((request.inSlideshow === 'only') !== (data.inSlideshow === 'only') || (data.inSlideshow !== undefined && data.inSlideshow !== 'only')) throw new Error('Slideshow list filter is unavailable on this server.');
  if (request.localFile === 'missing' && (data.localFile !== 'missing' || typeof data.unavailableLocalFiles !== 'number' || !Number.isSafeInteger(data.unavailableLocalFiles)
    || data.unavailableLocalFiles < 0)) throw new Error('Local cache status is unavailable.');
  if (combinedSourceScope(request.scope) && !data.photos.every(validSourceScope(request.scope))) throw new Error('Gallery source observation is unavailable.');
  if (!Array.isArray(data.addedYears) || !data.addedYears.every(year => typeof year === 'string' && /^[0-9]{4}$/.test(year))
    || new Set(data.addedYears).size !== data.addedYears.length) throw new Error('Lumina acquisition-year options are unavailable on this server.');
  const q = typeof request.q === 'string' ? request.q.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim() : '';
  if (data.q !== q || data.page !== Math.min(Number(request.page), Number(data.pages))) {
    throw new Error('Gallery search or page does not match the request.');
  }
  if ((data.privateCommentSearch !== undefined && typeof data.privateCommentSearch !== 'boolean')
    || (data.privateCommentSearch === true) !== (request.privateCommentSearch === true)) throw new Error('Private comment search is unavailable on this server.');
  if ((data.privateCrawlSearch !== undefined && typeof data.privateCrawlSearch !== 'boolean')
    || (data.privateCrawlSearch === true) !== (request.privateCrawlSearch === true)) throw new Error('Private crawl-query search is unavailable on this server.');
  return data;
};


// A complete point-in-time projection, never a paged or durable identity claim.
/** @param {unknown} data @param {Record<string, unknown>} expected */
export const readGallerySelectionPreview = (data, expected) => {
  if (!isRecord(data) || data.capability !== 'bounded-gallery-observation-v1' || data.status !== 'available'
    || data.page !== 1 || data.pageSize !== 200 || data.pages !== 1
    || typeof data.matching !== 'number' || !Number.isSafeInteger(data.matching) || data.matching < 0 || data.matching > 200
    || typeof data.total !== 'number' || !Number.isSafeInteger(data.total) || data.total < data.matching
    || (data.manualFeedInventoryUnavailable !== undefined && typeof data.manualFeedInventoryUnavailable !== 'boolean')
    || !Array.isArray(data.photos) || data.photos.length !== data.matching || !data.photos.every(isGalleryPhoto)
    || !data.photos.every(validSourceScope(expected.scope))
    || (expected.localFile === 'missing' && (typeof data.unavailableLocalFiles !== 'number' || !Number.isSafeInteger(data.unavailableLocalFiles) || data.unavailableLocalFiles < 0))
    || new Set(data.photos.map(photo => photo.url)).size !== data.photos.length
    || Object.entries(expected).some(([key,value]) => data[key] !== value)) {
    throw new Error('Complete selection preview is unavailable or no longer matches this query.');
  }
  return data;
};

// Pure bounded observation transitions; never a durable media identity or writer.
export const GALLERY_SELECTION_LIMIT = 200;
/** @returns {GallerySelection} */
export const emptyGallerySelection = () => ({ items: [], notice: '' });
// Same URL does not establish that two source observations are the same image.
/** @param {GalleryObservation|undefined} selected @param {GalleryPhoto} photo @param {string} scope */
export const isOtherGalleryObservation = (selected, photo, scope) => Boolean(selected && (
  (selected.observedViewScopeId ?? selected.observedScopeId) !== scope
  || (combinedSourceScope(scope) && photo.sourceScopeId !== undefined && selected.observedScopeId !== photo.sourceScopeId)
));
// A source caption describes the retained observation, not current availability.
/** @param {Pick<GalleryObservation,'observedViewScopeId'|'observedScopeId'|'observedScope'|'pool'>} observation */
export const galleryObservationSourceLabel = ({observedViewScopeId,observedScopeId,observedScope,pool}) => {
  if (!combinedSourceScope(observedViewScopeId)) return observedScope;
  if (typeof pool === 'string' && pool.trim() && observedScopeId === 'local:' + pool) return `${pool} · local pool`;
  return observedScopeId === 'google-cache' && pool === 'Google Photos'
    ? 'Google Photos · retained cache' : 'Source not identified';
};
/**
 * @param {GallerySelection} selection
 * @param {{type:'add', photos:ReadonlyArray<unknown>, scope:string, scopeId?:string}|{type:'remove', url:string}|{type:'clear'}} action
 * @returns {GallerySelection}
 */
export const updateGallerySelection = (selection, action) => {
  if (action.type === 'clear') return { items: [], notice: 'Temporary selection cleared.' };
  if (action.type === 'remove') return {
    items: selection.items.filter(photo => photo.url !== action.url), notice: 'Observation removed from temporary selection.'
  };
  if (!action.photos.every(isGalleryPhoto) || !action.photos.every(validSourceScope(action.scopeId))) {
    return { ...selection, notice: 'Cannot select an invalid observed page. Selection unchanged.' };
  }
  const seen = new Set(selection.items.map(photo => photo.url));
  const additions = action.photos.filter(photo => seen.has(photo.url) ? false : (seen.add(photo.url), true))
    .map(({ url, title, pool, author, savedScore, scoreState, membership, exclusions, sourceScopeId }) => ({
      url, title, pool, author, savedScore, scoreState, membership, exclusions: [...exclusions], observedScope: action.scope,
      ...(action.scopeId ? {observedScopeId:combinedSourceScope(action.scopeId) && sourceScopeId ? sourceScopeId : action.scopeId} : {}),
      ...(combinedSourceScope(action.scopeId) && sourceScopeId ? {observedViewScopeId:action.scopeId} : {})
    }));
  if (selection.items.length + additions.length > GALLERY_SELECTION_LIMIT) return {
    ...selection, notice: `Cannot add ${additions.length} images: limit ${GALLERY_SELECTION_LIMIT}. Selection unchanged.`
  };
  return {
    items: additions.length ? [...selection.items, ...additions] : selection.items,
    notice: additions.length ? `Added ${additions.length} observed images to temporary selection.` : 'No new observations added.'
  };
};

// A pair is only a temporary review draft; selecting it does not save a link.
/** @typedef {{local:GalleryObservation|null, google:GalleryObservation|null, notice:string}} PhotoLinkDraft */
/** @returns {PhotoLinkDraft} */
export const emptyPhotoLinkDraft = () => ({local:null, google:null, notice:''});
/**
 * @param {PhotoLinkDraft} draft
 * @param {{type:'capture', photo:unknown, scope:string, scopeId:string}|{type:'remove', source:'local'|'google'}|{type:'clear'}} action
 * @returns {PhotoLinkDraft}
 */
export const updatePhotoLinkDraft = (draft, action) => {
  const unchanged = () => ({...draft, notice:'Cannot use this source observation. Draft unchanged.'});
  if (action.type === 'clear') return {...emptyPhotoLinkDraft(), notice:'Link draft cleared; no link saved.'};
  if (action.type === 'remove') return action.source === 'local' || action.source === 'google'
    ? {...draft, [action.source]:null, notice:'Observation removed; no link saved.'} : unchanged();
  if (action.type !== 'capture' || typeof action.scope !== 'string' || !action.scope.trim()
    || typeof action.scopeId !== 'string') return unchanged();
  const observation = updateGallerySelection(emptyGallerySelection(), {
    type:'add', photos:[action.photo], scope:action.scope, scopeId:action.scopeId
  }).items[0];
  if (!observation || observation.url.length > 8192 || observation.url.trim() !== observation.url
    || (isRecord(action.photo) && action.photo.sourceScopeId !== undefined
      && action.photo.sourceScopeId !== observation.observedScopeId)) return unchanged();
  const source = observation.pool.trim() && observation.observedScopeId === 'local:' + observation.pool ? 'local'
    : observation.pool === 'Google Photos' && observation.observedScopeId === 'google-cache' ? 'google' : null;
  return source ? {...draft, [source]:observation,
    notice:`${source === 'local' ? 'Local' : 'Google'} observation selected for review; no link saved.`} : unchanged();
};

// ponytail: preview only explicit external images or the existing cache-only Google thumbnail.
/** @param {unknown} value @param {unknown} origin @returns {string|null} */
const externalPhotoLinkPreview = (value, origin) => {
  if (typeof value !== 'string' || typeof origin !== 'string' || value.length > 8192
    || !/^https?:\/\//i.test(value) || /[\s\\]/u.test(value)
    || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  try {
    const current = new URL(origin);
    if (!['http:', 'https:'].includes(current.protocol) || current.origin !== origin) return null;
    /** @param {string} candidate */
    const allowed = candidate => {
      const url = new URL(candidate);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
        && url.origin !== current.origin && !/^\/api(?:\/|$)/i.test(decodeURIComponent(url.pathname));
    };
    const preview = galleryThumbnailUrl(value);
    return allowed(value) && allowed(preview) ? preview : null;
  } catch { return null; }
};

/** Selected images are observations, not identity. This function performs no I/O.
 * @param {PhotoLinkDraft|null|undefined} draft @param {unknown} origin */
export const photoLinkPreviewSources = (draft, origin) => {
  const url = draft?.google?.url;
  return {
    local: externalPhotoLinkPreview(draft?.local?.url, origin),
    google: typeof url === 'string' && url.length <= 8192 ? localGoogleThumbnailPath(url) : null
  };
};

// Generate a version-4 ID with browser-provided secure randomness, including on HTTP origins.
/** @param {{randomUUID?:()=>string,getRandomValues?:(bytes:Uint8Array)=>Uint8Array}|null|undefined} random @returns {string|null} */
export const createPhotoLinkId = random => {
  try {
    if (typeof random?.randomUUID === 'function') return random.randomUUID();
    if (typeof random?.getRandomValues !== 'function') return null;
    const bytes = random.getRandomValues(new Uint8Array(16));
    const VERSION_MASK=0x0f, VERSION_FOUR=0x40, VARIANT_MASK=0x3f, RFC_VARIANT=0x80;
    bytes[6] = (bytes[6] & VERSION_MASK) | VERSION_FOUR;
    bytes[8] = (bytes[8] & VARIANT_MASK) | RFC_VARIANT;
    const text = Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('');
    return `${text.slice(0,8)}-${text.slice(8,12)}-${text.slice(12,16)}-${text.slice(16,20)}-${text.slice(20)}`;
  } catch { return null; }
};

// The link session is temporary; uncertain writes remain visible across Remote tabs.
/** @typedef {{draft:PhotoLinkDraft,epoch:number,phase:string,prepared:any,preview:any,approved:boolean,attempt:any,links:any,sourceStatuses:Record<string,{status:string,descriptions:any}>,revision:string|null,removeId:string|null,unlinkVerified:boolean,pendingFromUncertain:boolean,previewBusy:boolean,notice:string}} PhotoLinkSession */
/** @returns {PhotoLinkSession} */
export const emptyPhotoLinkSession = () => ({draft:emptyPhotoLinkDraft(),epoch:0,phase:'idle',prepared:null,
  preview:null,approved:false,attempt:null,links:null,sourceStatuses:{},revision:null,removeId:null,unlinkVerified:false,pendingFromUncertain:false,previewBusy:false,notice:''});
/** @param {PhotoLinkSession} state */
export const photoLinkBusy = state => state.previewBusy || ['checking','preparing','reviewing','saving','listing','removing'].includes(state.phase);
/** @param {PhotoLinkSession} state */
export const photoLinkUncertain = state => state.pendingFromUncertain
  || ['prepare-uncertain','save-uncertain','unlink-uncertain'].includes(state.phase);
/** @param {PhotoLinkSession} state */
export const canChangePhotoLinkDraft = state => !photoLinkBusy(state) && !photoLinkUncertain(state);
/** @param {PhotoLinkSession} state @param {Parameters<typeof updatePhotoLinkDraft>[1]} action @returns {PhotoLinkSession} */
export const changePhotoLinkDraft = (state, action) => !canChangePhotoLinkDraft(state) ? state : {
  ...state,draft:updatePhotoLinkDraft(state.draft,action),epoch:state.epoch+1,phase:'idle',prepared:null,
  preview:null,approved:false,attempt:null,removeId:null,notice:''
};
/** @param {PhotoLinkSession} state */
export const photoLinkAtRisk = state => Boolean(['preparing','saving','removing'].includes(state.phase) || photoLinkUncertain(state)
  || state.attempt || state.removeId && state.phase === 'listing'
  || state.phase !== 'saved' && (state.draft.local || state.draft.google));

/** @param {PhotoLinkSession} state @param {{type:'open'|'verify'|'cancel',id:string,revision:string|null,value?:boolean}} action @param {boolean} pending */
export const changePhotoLinkReview = (state, action, pending) => {
  if (pending || photoLinkBusy(state) || photoLinkUncertain(state) || action.revision !== state.revision) return state;
  if (action.type === 'open' && Array.isArray(state.links) && state.links.some(item => item.id === action.id))
    return {...state,removeId:action.id,unlinkVerified:false};
  if (state.removeId !== action.id) return state;
  if (action.type === 'verify') return {...state,unlinkVerified:Boolean(action.value)};
  if (action.type === 'cancel') return {...state,removeId:null,unlinkVerified:false};
  return state;
};
/** @param {PhotoLinkSession} state @param {boolean} pending */
export const dismissPhotoLinkUncertainty = (state, pending) => {
  if (pending || photoLinkBusy(state) || !photoLinkUncertain(state)) return state;
  return {...state,phase:'idle',attempt:null,removeId:null,unlinkVerified:false,preview:null,prepared:null,approved:false,
    notice:state.phase==='prepare-uncertain'?'Unconfirmed details dismissed. Check the local reference before preparing it again.'
      :'Unconfirmed details dismissed. Check saved links before making another change.'};
};
/** Install a checked list without carrying prior unlink approval to its revision.
 * @param {PhotoLinkSession} state @param {{revision:string|null,links:any[]}} data @param {string} previous */
export const applyPhotoLinkList = (state, data, previous) => {
  const next={...state,links:data.links,revision:data.revision,sourceStatuses:{},unlinkVerified:false,
    removeId:previous==='unlink-uncertain'?state.removeId:null};
  if (previous==='prepare-uncertain') return {...next,phase:previous,
    notice:'Saved links loaded. Local reference preparation is still unconfirmed; check the local reference before retrying.'};
  if (previous==='save-uncertain') {
    const candidate=state.attempt?.link;
    const found=candidate && data.links.some(item=>item.id===candidate.id
      && item.local.id===candidate.local.id && item.google.id===candidate.google.id);
    return {...next,phase:previous,notice:found
      ?'Matching link is present, but the exact source observation is not confirmed. Retry the identical request if appropriate.'
      :'The link is not in this observation; the earlier save may still have applied.'};
  }
  if (previous==='unlink-uncertain') {
    const present=data.links.some(item=>item.id===state.removeId);
    return {...next,phase:previous,notice:present?'The link is still listed; the earlier removal is unconfirmed.'
      :'The link is not currently listed; the removal outcome is not established.'};
  }
  return {...next,phase:previous==='saved'?'saved':state.preview?'ready':state.prepared?'local-ready':'idle',notice:'Saved links loaded.'};
};

// One bounded admin-session owner spans gallery and Direct Control, never browser storage.
/** @typedef {{rating?:number|null,loved?:boolean}} CurationDraft */
/** @typedef {{pool:string,position?:number,savedScore:number|null,scoreState:string,membership:string}} CurationOccurrence */
/** @typedef {{url:string,capability:string,editable:boolean,owner?:'google',legacyEditable?:boolean,reason:string,count:number,expected:{revision:string,owners:string,generation?:string},batchGuard?:{capability:string,generation:string},occurrences:CurationOccurrence[]}} CurationObservation */
/** @typedef {{url:string,draft:CurationDraft,status:string,error:string,expanded:boolean,saved?:CurationObservation,latest?:CurationObservation,request?:unknown,saveRequest?:unknown,refreshPending?:boolean,settlement?:number,confirmation?:CurationObservation,uncertain?:boolean,occurrence?:{dirty?:boolean,busy?:boolean,uncertain?:boolean}}} CurationEntry */
/** @typedef {{url:string,type:string,request?:unknown,result?:CurationObservation,field?:'rating'|'loved',value?:string,error?:string,keep?:boolean,expanded?:boolean}} CurationAction */
export const CURATION_DRAFT_LIMIT = 16;
/** @param {CurationEntry|undefined} entry */
export const curationBusy = entry => Boolean(entry && (entry.status === 'loading' || entry.status === 'saving'
  || entry.request !== undefined || entry.saveRequest !== undefined));
/** @param {CurationEntry|undefined} entry */
export const curationReady = entry => Boolean(entry?.status === 'ready' && !curationBusy(entry)
  && !entry.confirmation && !entry.refreshPending);
/** @param {CurationEntry|undefined} entry @param {boolean} [keep=false] */
export const canReconcileCuration = (entry, keep = false) => Boolean(curationReady(entry) && entry?.latest
  && (!keep || entry.latest.editable === true));
/** @param {CurationEntry|undefined} entry */
export const canCancelCuration = entry => Boolean(entry && ['ready','error'].includes(entry.status) && !curationBusy(entry));
/** @param {ReadonlyArray<CurationEntry>} entries @param {string} url */
export const findCurationEntry = (entries, url) => entries.find(entry => entry.url === url);
/** @param {CurationEntry} entry */
const protectedCuration = entry => entry.status === 'saving' || entry.confirmation || entry.uncertain || entry.latest || Boolean(entry.error) || Object.keys(entry.draft).length > 0 || Boolean(entry.occurrence?.dirty || entry.occurrence?.busy || entry.occurrence?.uncertain);
/** @param {ReadonlyArray<CurationEntry>} entries @param {string} url */
export const canRetainCuration = (entries, url) => Boolean(findCurationEntry(entries, url))
  || entries.length < CURATION_DRAFT_LIMIT || entries.some(entry => !protectedCuration(entry));
/** @param {unknown} value @param {string} url @returns {CurationObservation} */
export const readCurationResult = (value, url) => {
  /** @param {unknown} token */
  const validToken = token => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
  if (!isRecord(value) || value.url !== url || value.capability !== 'curated-fields-v1' || typeof value.editable !== 'boolean'
    || (value.owner !== undefined && value.owner !== 'google')
    || (value.owner === 'google' && (value.count !== 1 || value.legacyEditable === true || value.occurrences?.[0]?.pool !== 'Google Photos'))
    || (value.legacyEditable !== undefined && typeof value.legacyEditable !== 'boolean')
    || (value.legacyEditable === true && (value.editable !== false || value.count !== 0))
    || typeof value.reason !== 'string' || value.reason.length > 300 || typeof value.count !== 'number' || !Number.isSafeInteger(value.count) || value.count < 0
    || !isRecord(value.expected) || !validToken(value.expected.revision) || !validToken(value.expected.owners)
    || (value.expected.generation !== undefined && !validToken(value.expected.generation))
    || !Array.isArray(value.occurrences) || value.occurrences.length !== Math.min(20, value.count)
    || !value.occurrences.every(row => isRecord(row) && typeof row.pool === 'string'
      && (row.position === undefined || typeof row.position === 'number' && Number.isSafeInteger(row.position) && row.position > 0)
      && typeof row.scoreState === 'string' && ['scored','unrated','unknown'].includes(row.scoreState)
      && typeof row.membership === 'string' && ['true','false','unknown'].includes(row.membership)
      && (row.scoreState === 'scored' ? typeof row.savedScore === 'number' && Number.isInteger(row.savedScore) && row.savedScore >= 1 && row.savedScore <= 10 : row.savedScore === null))) {
    throw new Error('Curation server response is not safe for this image. Refresh after upgrade.');
  }
  const confirmed=/** @type {CurationObservation} */(value);
  const batchGuard=isRecord(value.batchGuard) && value.batchGuard.capability === 'curated-fields-generation-v1'
    && validToken(value.batchGuard.generation) ? {capability:value.batchGuard.capability,generation:value.batchGuard.generation} : undefined;
  return {url,capability:confirmed.capability,editable:confirmed.editable,...(confirmed.owner ? {owner:confirmed.owner} : {}),legacyEditable:confirmed.legacyEditable===true,reason:confirmed.reason,count:confirmed.count,
    expected:{revision:confirmed.expected.revision,owners:confirmed.expected.owners,...(confirmed.expected.generation ? {generation:confirmed.expected.generation} : {})},...(batchGuard ? {batchGuard} : {}),occurrences:confirmed.occurrences.map(({pool,position,savedScore,scoreState,membership})=>({pool,position,savedScore,scoreState,membership}))};
};
/** @param {CurationObservation|undefined} observation @param {'rating'|'loved'} field */
export const curationSavedValue = (observation, field) => {
  const values = observation?.occurrences.map(row => field === 'rating'
    ? row.scoreState === 'scored' ? String(row.savedScore) : row.scoreState === 'unrated' ? 'null' : 'unchanged'
    : row.membership === 'unknown' ? 'unchanged' : row.membership) ?? [];
  // A bounded sample cannot establish uniformity across undisplayed occurrences.
  return values.length && values.length === observation?.count && values.every(value => value === values[0]) ? values[0] : 'unchanged';
};
/** @param {ReadonlyArray<CurationEntry>} entries @param {CurationAction} action @returns {ReadonlyArray<CurationEntry>} */
export const updateCurationEntries = (entries, action) => {
  const previous = findCurationEntry(entries,action.url);
  if (!previous && (action.type !== 'read' || action.request === undefined || !canRetainCuration(entries,action.url))) return entries;
  /** @type {CurationEntry} */
  const entry = previous ?? {url:action.url,draft:{},status:'loading',error:'',expanded:false};
  let next = entry;
  const result = action.result;
  if (action.type === 'invalidate' && entry.status === 'saving' && entry.saveRequest !== undefined) next = {...entry,refreshPending:true};
  if (action.type === 'read' && ['ready','loading','error'].includes(entry.status) && entry.saveRequest === undefined && action.request !== undefined) next = {...entry,request:action.request,status:'loading',error:entry.uncertain?entry.error:''};
  if (action.type === 'loaded' && entry.status === 'loading' && entry.saveRequest === undefined && entry.request === action.request && entry.request !== undefined && result?.url === entry.url) {
    const dirty = Object.keys(entry.draft).length > 0;
    const confirmed = entry.confirmation;
    const matches = confirmed && result.editable && confirmed.expected.revision === result.expected.revision
      && confirmed.expected.owners === result.expected.owners;
    next = {...entry,request:undefined,status:'ready',confirmation:undefined,
      ...(entry.uncertain ? {latest:result}
        : confirmed ? matches ? {saved:result,draft:{},latest:undefined,error:''}
          : {saved:confirmed,latest:result,error:'Curation changed after saving. Review latest; draft retained.'}
        : {error:'',...(dirty && entry.saved
          ? {latest:entry.saved.expected.revision !== result.expected.revision || !result.editable ? result : undefined}
          : {saved:result,draft:{},latest:undefined})})};
  }
  if (action.type === 'read-error' && entry.status === 'loading' && entry.saveRequest === undefined && entry.request === action.request && entry.request !== undefined) next = {...entry,request:undefined,status:'error',error:action.error??'Curation request failed.'};
  if (action.type === 'edit' && action.field !== undefined && ['rating','loved'].includes(action.field) && action.value !== undefined
    && (action.field === 'rating' ? ['unchanged','null',...Array.from({length:10},(_,i)=>String(i+1))].includes(action.value) : ['unchanged','true','false'].includes(action.value)) && curationReady(entry) && entry.saved?.editable && !entry.latest && !entry.uncertain) {
    const draft = {...entry.draft};
    if (action.value === 'unchanged' || action.value === curationSavedValue(entry.saved,action.field)) delete draft[action.field];
    else if (action.field === 'rating') draft.rating = action.value === 'null' ? null : Number(action.value);
    else draft.loved = action.value === 'true';
    next = {...entry,draft};
  }
  if (action.type === 'expanded') next = {...entry,expanded:action.expanded===true};
  if (action.type === 'cancel' && canCancelCuration(entry)) next = {...entry,request:undefined,saveRequest:undefined,refreshPending:false,draft:{},latest:undefined,uncertain:false,confirmation:undefined,error:'',status:'loading'};
  if (action.type === 'reconcile' && canReconcileCuration(entry,action.keep)) next = {...entry,request:undefined,saveRequest:undefined,saved:entry.latest,latest:undefined,
    draft:action.keep ? entry.draft : {},uncertain:false,confirmation:undefined,error:'',status:'ready'};
  if (action.type === 'saving' && action.request !== undefined && curationReady(entry) && entry.saved?.editable && (!entry.latest || entry.uncertain) && Object.keys(entry.draft).length) next = {...entry,status:'saving',saveRequest:action.request,error:''};
  if (['saved','conflict','save-error'].includes(action.type) && entry.status === 'saving' && entry.request === undefined && entry.saveRequest !== undefined && entry.saveRequest === action.request) {
    const pending = entry.refreshPending === true;
    const settled = {...entry,saveRequest:undefined,refreshPending:false,
      settlement:(entry.settlement??0)+(pending?1:0),status:pending?'loading':'ready'};
    // A failed response may follow a committed rename; preserve the exact retry
    // even when no refresh was requested while the save was in flight.
    if (action.type === 'save-error') next = {...settled,confirmation:undefined,
      uncertain:true,error:action.error??'Curation request failed.'};
    else if (result?.url === entry.url) next = action.type === 'conflict'
      ? {...settled,uncertain:entry.uncertain===true,confirmation:undefined,latest:result,
        error:entry.uncertain ? 'Earlier save remains unconfirmed. Review latest; draft retained.' : 'Curation changed elsewhere. Review latest; draft retained.'}
      : pending ? {...settled,uncertain:false,confirmation:result,latest:undefined,error:''}
        : {...settled,uncertain:false,confirmation:undefined,saved:result,draft:{},latest:undefined,error:''};
  }
  if (next === entry && previous) return entries;
  const retained = previous ? entries : entries.filter((_,index) => entries.length < CURATION_DRAFT_LIMIT
    || index !== entries.findIndex(row=>!protectedCuration(row)));
  return previous ? retained.map(row=>row.url===action.url?next:row) : [...retained,next];
};
