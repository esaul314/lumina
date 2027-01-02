import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { 
  Sliders, Smartphone, Image as ImageIcon
} from 'lucide-react';
import DirectControlTab from './remote/DirectControlTab';
import ImageFeedsTab from './remote/ImageFeedsTab';
import { emptyPhotoLinkSession, photoLinkAtRisk, photoLinkUncertain } from '../state/permanentGallery.js';
import SystemSettingsTab from './remote/SystemSettingsTab';

// Import our custom hooks
import { useLuminaActions } from '../hooks/useLuminaActions';
import { useSwipeGesture } from '../hooks/useSwipeGesture';
import { useCropDrag } from '../hooks/useCropDrag';
import { useActivePhotoSync } from '../hooks/useActivePhotoSync';
import { useImagePreloader } from '../hooks/useImagePreloader';
import { requestJson } from '../api/jsonClient.js';
import { getPools } from '../api/luminaClient.js';
import {
  DEFAULT_TV_PREVIEW_DIMENSIONS,
  fitTvPreviewFrame,
  getTvAspectRatio
} from './remote/tvPreview';
import {
  findPhotoByUrl,
  projectRatingDeck,
  getFrameOrientation,
  getFramePhoto,
  getPhotoCropState,
  isSplitFrameActive
} from '../state/frameSelectors';
import {
  getDefaultPhotoCropPercent,
  getPhotoCropDimensions
} from '../state/photoCrop';
import { toCssImageUrl } from '../state/cssImage.js';
import {
  getSelectedCategories,
  applyPoolObservation,
  readPoolCatalogue,
  toggleCategorySelection
} from '../state/feedMutations';
import {
  projectJobEvent, createRecrawlFeedback, beginRecrawlRequest,
  finishRecrawlRequest, observeRecrawlEvent
} from '../state/jobStatus';

const emptyPoolCreation = () => ({ name: '', keywords: '', input: '', validation: '', pending: false, checking: false, result: null });

const GOOGLE_CREDENTIAL_TIMEOUT_MS = 15000;

const SPLIT_PREVIEW_PADDING = 6;
const SPLIT_PREVIEW_GAP = 6;

function formatTvPreviewMetaLabel(displayInfo, viewport) {
  const displayName = displayInfo?.makeModel || displayInfo?.displayName || displayInfo?.connector || '';
  
  if (!displayName) {
    return null;
  }

  const lowerName = displayName.toLowerCase();
  const isGenericOrAdapter = 
    lowerName === 'display' ||
    lowerName === 'unknown' ||
    lowerName === 'default' ||
    lowerName.includes('vga to hdmi') ||
    lowerName.includes('hdmi to vga') ||
    lowerName.includes('adapter') ||
    lowerName.includes('converter') ||
    lowerName.includes('vga-') ||
    lowerName.includes('hdmi-') ||
    lowerName.includes('dp-');

  if (isGenericOrAdapter) {
    return null;
  }

  const width = Number(viewport?.width) || Number(displayInfo?.width);
  const height = Number(viewport?.height) || Number(displayInfo?.height);
  const dimensions = width > 0 && height > 0 ? `${width}x${height}` : '';

  if (dimensions) {
    return `${displayName} / ${dimensions}`;
  }
  return displayName;
}

/** @param {import('../state/photoComments.js').CommentEntry} entry */
const commentAtRisk = entry => entry.status === 'saving' || entry.uncertain
  || entry.saved !== undefined && entry.draft !== entry.saved;
/** @param {{status:string,confirmation?:unknown,draft:object,occurrence?:{uncertain?:boolean,dirty?:boolean,rating?:string,loved?:string}}} entry */
const curationAtRisk = entry => entry.status === 'saving' || !entry.confirmation && Object.keys(entry.draft).length > 0
  || entry.occurrence?.uncertain || entry.occurrence?.dirty
    && [entry.occurrence.rating, entry.occurrence.loved].some(value => value && value !== 'unchanged');

/** @param {string} draft @param {string} status */
const credentialAtRisk = (draft, status) => Boolean(draft) || status === 'saving' || status === 'error';

function RemoteControl({ state, socket, setClientState, applyOfflinePhotoSnapshot, applyConfirmedPhotoPatch, connectionInfo, fallbackAvailable, fallbackConsent, photoPending = false, photoRequest = null, connected = false, markPhotoPending, remoteDraftRisk = { current: false } }) {
  // One bounded private session survives panel/inspector unmounts, never browser storage.
  const commentSession = useState([]);
  const curationSession = useState([]);
  const linkSession = useState(emptyPhotoLinkSession), linkPending = useRef(false);
  const [useapiToken, setUseapiToken] = useState('');
  const [tumblrApiKey, setTumblrApiKey] = useState('');
  const [useapiStatus, setUseapiStatus] = useState('idle'); // idle, saving, success, success-draft, error
  const [tumblrApiStatus, setTumblrApiStatus] = useState('idle'); // idle, saving, success, success-draft, error
  const draftAtRisk = commentSession[0].some(commentAtRisk) || curationSession[0].some(curationAtRisk)
    || photoLinkAtRisk(linkSession[0]) || credentialAtRisk(useapiToken, useapiStatus)
    || credentialAtRisk(tumblrApiKey, tumblrApiStatus);
  useLayoutEffect(() => {
    remoteDraftRisk.current = draftAtRisk;
    if (!draftAtRisk) return undefined;
    /** @param {BeforeUnloadEvent} event */
    const warn = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => {
      remoteDraftRisk.current = false;
      window.removeEventListener('beforeunload', warn);
    };
  }, [draftAtRisk, remoteDraftRisk]);
  const recoverySession = useState(null), recoveryPending = useRef(false);
  const sourceSetupSession = useState({});
  const [activeTab, setActiveTab] = useState('controls'); // controls, settings, photos
  const activeTabButton = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const [categorySelection, setCategorySelection] = useState({ pending: false, message: '', error: false });
  const categorySelectionInFlight = useRef(false);
  const [googleClientId, setGoogleClientId] = useState('');
  const [googleClientSecret, setGoogleClientSecret] = useState('');
  const [isSavedEnv, setIsSavedEnv] = useState(false);
  const [googleSaveStatus, setGoogleSaveStatus] = useState({ phase: 'idle', message: '' });
  const [googleRecoveryStatus, setGoogleRecoveryStatus] = useState(null);
  const [googleImportStatus, setGoogleImportStatus] = useState(null);
  const googleRecoveryRequest = useRef(null);
  const googleSaveInFlight = useRef(false);
  const googleNavigationOwner = useRef(0), googleOwnerMounted = useRef(true);
  useEffect(() => { googleOwnerMounted.current = true; return () => { googleOwnerMounted.current = false; googleNavigationOwner.current += 1; }; }, []);
  const selectActiveTab = tab => { if (activeTab === 'photos' && tab !== 'photos') googleNavigationOwner.current += 1; setActiveTab(tab); };

  // Caches for orientation and dimensions
  const remoteOrientationCache = useRef({});
  const remoteDimensionsCache = useRef({});

  // Ignore late photo recovery after Remote has been left.
  const remoteMounted = useRef(false);
  useEffect(() => { remoteMounted.current = true; return () => { remoteMounted.current = false; }; }, []);

  // 1. Socket Actions Helper Hook
  const actions = useLuminaActions(setClientState, socket,
    () => remoteMounted.current ? markPhotoPending?.() : undefined, state,
    (expected, snapshot) => { if (remoteMounted.current) applyOfflinePhotoSnapshot(expected, snapshot); },
    (expected, url, patch) => { if (remoteMounted.current) applyConfirmedPhotoPatch(expected, url, patch); });
  const photoBlocked = photoPending || actions.photoEditFailures.some(failure => failure.selectionChanged);
  const canCheckCurrentPhoto = connected && Boolean(socket?.connected) && !photoPending
    && typeof markPhotoPending === 'function';
  const checkCurrentPhoto = () => {
    if (canCheckCurrentPhoto && socket?.connected) markPhotoPending();
  };
  const [deckCast, setDeckCast] = useState({ status: 'idle', title: '' });
  const deckCastPending = useRef(false);
  const castDeckPhoto = async photo => {
    if (deckCastPending.current) return;
    deckCastPending.current = true;
    const title = typeof photo.title === 'string' && photo.title.trim() ? photo.title.trim() : 'Untitled photo';
    setDeckCast({ status: 'pending', title });
    try {
      const confirmed = await actions.setActivePhoto(photo);
      if (remoteMounted.current) setDeckCast({ status: confirmed ? 'idle' : 'unconfirmed', title });
    } catch {
      if (remoteMounted.current) setDeckCast({ status: 'unconfirmed', title });
    } finally { deckCastPending.current = false; }
  };
  const deckCastNotice = deckCast.status === 'unconfirmed'
    ? `Cast not confirmed for ${deckCast.title}. The requested photo may already be on the TV; check before trying again.`
    : '';

  // 2. Active Photo Orientation & Secondary Split Pairing Sync Hook
  const { 
    activePhotoOrientation
  } = useActivePhotoSync(state, remoteDimensionsCache, remoteOrientationCache);
  const frameOrientation = getFrameOrientation(state);
  const primaryPhoto = getFramePhoto(state, 'primary');
  const secondPhoto = getFramePhoto(state, 'secondary');

  // 3. Swipe & Touch Gesture Controller Hook
  const { 
    swipeStatus, 
    handleTouchStart, 
    handleTouchEnd, 
    triggerNext, 
    triggerPrev 
  } = useSwipeGesture(actions);

  // 4. Crop & Vertical Positioning Drag Physics Hook
  const previewContainerRef = useRef(null);
  const [previewDimensions, setPreviewDimensions] = useState(DEFAULT_TV_PREVIEW_DIMENSIONS);
  const tvAspectRatio = getTvAspectRatio(state.tvViewport);
  const tvPreviewDimensions = fitTvPreviewFrame(previewDimensions, tvAspectRatio);
  const tvPreviewMetaLabel = formatTvPreviewMetaLabel(state.tvDisplayInfo, state.tvViewport);
  const { 
    dragState, 
    currentDragY, 
    handleDragStart 
  } = useCropDrag(actions, state, tvPreviewDimensions, photoBlocked);

  // 5. Active Photo Crop (Debounced range input) State
  const [selectedPhotoSide, setSelectedPhotoSide] = useState('left'); // 'left' | 'right'
  const [activePhotoCrop, setActivePhotoCrop] = useState(50);
  const cropTimeoutRef = useRef(null);
  // ponytail: a deck edit outlives its tab, but not the Remote itself.
  const deckCropTimeoutRef = useRef(null);

  const isSplitLayoutActive = isSplitFrameActive(state);

  useEffect(() => {
    if (!isSplitLayoutActive) {
      setSelectedPhotoSide('left');
    }
  }, [isSplitLayoutActive]);

  const selectedPhotoBase = (selectedPhotoSide === 'right' && isSplitLayoutActive) ? secondPhoto : primaryPhoto;
  const selectedPhoto = selectedPhotoBase?.url
    ? findPhotoByUrl(state, selectedPhotoBase.url, selectedPhotoBase)
    : null;

  useEffect(() => {
    if (selectedPhoto) {
      if (selectedPhoto.cropPercent !== undefined) {
        setActivePhotoCrop(selectedPhoto.cropPercent);
      } else if (isSplitLayoutActive) {
        setActivePhotoCrop(state.splitCropPercent !== undefined ? state.splitCropPercent : 50);
      } else {
        setActivePhotoCrop(getDefaultPhotoCropPercent(state.scaleMode));
      }
    }
  }, [selectedPhoto?.url, selectedPhoto?.cropPercent, state.splitCropPercent, state.scaleMode, isSplitLayoutActive, selectedPhotoSide]);

  useLayoutEffect(() => {
    return () => {
      if (cropTimeoutRef.current) clearTimeout(cropTimeoutRef.current.timer);
      if (deckCropTimeoutRef.current) clearTimeout(deckCropTimeoutRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!photoBlocked || !cropTimeoutRef.current) return;
    const { timer, intent } = cropTimeoutRef.current;
    clearTimeout(timer);
    cropTimeoutRef.current = null;
    actions.retainUnsentCrop(intent);
  }, [photoBlocked]);

  const handlePhotoCropChange = (val) => {
    if (photoBlocked) return;
    const numericVal = parseInt(val, 10);
    setActivePhotoCrop(numericVal);

    if (cropTimeoutRef.current) clearTimeout(cropTimeoutRef.current.timer);
    if (!selectedPhoto) return;
    const intent = { url: selectedPhoto.url, cropPercent: numericVal, title: selectedPhoto.title,
      expectedSelection: { revision: state.slideshowRevision, side: selectedPhotoSide === 'right' && isSplitLayoutActive ? 'secondary' : 'primary' } };
    const timer = setTimeout(() => {
      cropTimeoutRef.current = null;
      actions.setPhotoCrop(intent.url, intent.cropPercent, undefined, intent.expectedSelection, intent.title);
    }, 30); // 30ms debounce for near-instant TV feedback!
    cropTimeoutRef.current = { timer, intent };
  };

  useEffect(() => {
    if (!previewContainerRef.current) return;
    const updateDims = () => {
      const rect = previewContainerRef.current.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setPreviewDimensions({ width: rect.width, height: rect.height });
      }
    };
    updateDims();
    window.addEventListener('resize', updateDims);
    return () => window.removeEventListener('resize', updateDims);
  }, [activeTab, primaryPhoto?.url]);

  // 6. Feeds Tab Independent Rating Deck Preloader Hook
  const [galleryCursor, setGalleryCursor] = useState({url:null,index:0});
  const {index:galleryIndex,photo:activeGalleryPhoto}=projectRatingDeck(state.photosList,galleryCursor);
  const setGalleryIndex = next => setGalleryCursor(current => {
    const {index}=projectRatingDeck(state.photosList,current);
    const position=typeof next==='function'?next(index):next;
    return {url:state.photosList?.[position]?.url??null,index:position};
  });
  // Reconcile this same cursor only when its URL disappears or its position moves.
  useEffect(()=>{
    setGalleryCursor(current=>{
      const {index,photo}=projectRatingDeck(state.photosList,current),url=photo?.url??null;
      return current.index===index&&current.url===url?current:{url,index};
    });
  },[state.photosList]);
  const { imageStatus, retryImage } = useImagePreloader(
    activeGalleryPhoto?.url, remoteDimensionsCache, remoteOrientationCache
  );

  // Tab Panel Helpers mapping local variables to abstracted actions
  const [keywordCategory, setKeywordCategory] = useState('Scenic Nature');
  const [poolCreation, setPoolCreation] = useState(emptyPoolCreation);
  const poolCreationBusy = useRef(false);
  const [poolDeletion, setPoolDeletion] = useState(null);
  const poolDeletionBusy = useRef(false);

  useEffect(() => {
    const validKeys = Object.keys(state.searchKeywords || {});
    if (validKeys.length > 0 && !validKeys.includes(keywordCategory)) {
      setKeywordCategory(validKeys[0]);
    }
  }, [state.searchKeywords, keywordCategory]);

  const [manualCity, setManualCity] = useState(state.manualLocation?.city || 'Verdun');
  const [manualRegion, setManualRegion] = useState(state.manualLocation?.regionName || 'Quebec');
  const [manualCountry, setManualCountry] = useState(state.manualLocation?.country || 'Canada');
  const [manualLat, setManualLat] = useState(state.manualLocation?.lat || 45.45);
  const [manualLon, setManualLon] = useState(state.manualLocation?.lon || -73.56);

  const credentialRequests = useRef({
    useapi: { revision: 0, pending: false, draft: '', resetTimer: null },
    tumblr: { revision: 0, pending: false, draft: '', resetTimer: null }
  });
  const credentialOwnerMounted = useRef(true);
  useEffect(() => {
    credentialOwnerMounted.current = true;
    return () => {
      credentialOwnerMounted.current = false;
      Object.values(credentialRequests.current).forEach(request => {
        clearTimeout(request.resetTimer);
        request.resetTimer = null;
      });
    };
  }, []);
  const [recrawl, setRecrawl] = useState(createRecrawlFeedback);
  const recrawlRequestRef = useRef(null);
  useEffect(() => () => { recrawlRequestRef.current = null; }, []);
  const [visionAnalysisStatus, setVisionAnalysisStatus] = useState('idle'); // idle, loading, success, error
  const [visionAnalysisCount, setVisionAnalysisCount] = useState(0);
  const [visionAnalysisMessage, setVisionAnalysisMessage] = useState('');
  const visionResetTimer = useRef(null);
  const visionRequestRef = useRef(null);
  const visionObservedRef = useRef(createRecrawlFeedback());
  useEffect(() => () => { visionRequestRef.current = null; }, []);
  const clearVisionReset = () => {
    clearTimeout(visionResetTimer.current);
    visionResetTimer.current = null;
  };
  const scheduleVisionReset = () => {
    clearVisionReset();
    visionResetTimer.current = setTimeout(() => {
      setVisionAnalysisStatus('idle');
      setVisionAnalysisMessage('');
      visionResetTimer.current = null;
    }, 4000);
  };
  const scheduleTokenStatusReset = (request, setStatus) => {
    clearTimeout(request.resetTimer);
    request.resetTimer = setTimeout(() => {
      request.resetTimer = null;
      if (credentialOwnerMounted.current) setStatus(status => status === 'success' ? 'idle' : status);
    }, 4000);
  };

  useEffect(() => {
    if (state.manualLocation) {
      setManualCity(state.manualLocation.city || '');
      setManualRegion(state.manualLocation.regionName || '');
      setManualCountry(state.manualLocation.country || '');
      setManualLat(state.manualLocation.lat !== undefined ? state.manualLocation.lat : '');
      setManualLon(state.manualLocation.lon !== undefined ? state.manualLocation.lon : '');
    }
  }, [Boolean(state.manualLocation), state.manualLocation?.city, state.manualLocation?.regionName, state.manualLocation?.country,
    state.manualLocation?.lat, state.manualLocation?.lon]);

  useEffect(() => {
    if (!socket) return;

    const jobStatusTargets = {
      'vision-analysis': {
        setStatus: setVisionAnalysisStatus,
        setMessage: setVisionAnalysisMessage,
        setCount: setVisionAnalysisCount
      }
    };

    const applyJobUpdate = (type, update) => {
      const target = jobStatusTargets[type];
      if (!update || !target) {
        return;
      }

      clearVisionReset();
      target.setStatus(update.status);
      target.setMessage(update.message);
      if (update.count !== undefined) {
        target.setCount(update.count);
      }
      if (update.reset) {
        scheduleVisionReset();
      }
    };

    const handleJobEvent = (payload) => {
      setRecrawl(current => observeRecrawlEvent(current, 'job-status', payload));
      const projected = projectJobEvent('job-status', payload);
      const pending = visionRequestRef.current;
      if (projected?.type === 'vision-analysis' && projected.update) {
        const valid = typeof payload?.id === 'string' && payload.id.trim()
          && typeof payload.requestedAt === 'string' && Number.isFinite(Date.parse(payload.requestedAt))
          && ['queued', 'running', 'succeeded', 'failed'].includes(payload.status);
        if (!valid) {
          if (pending) pending.ambiguous = true;
          // Unidentified updates cannot order themselves against an identified job.
          if (visionObservedRef.current.job) return;
        } else {
          const before = visionObservedRef.current;
          const after = observeRecrawlEvent(before, 'job-status', { ...payload, type: 'recrawl' });
          if (after === before) return;
          visionObservedRef.current = after;
          if (pending) pending.feedback = observeRecrawlEvent(pending.feedback, 'job-status', { ...payload, type: 'recrawl' });
        }
        if (pending) pending.seen = true;
      }
      applyJobUpdate(projected?.type, projected?.update);
    };

    const handleGoogleRecovery = result => {
      const request = googleRecoveryRequest.current;
      if (!request || result?.requestId !== request.id || typeof result?.ok !== 'boolean') return;
      if (request.awaitingOpen) { request.result = result; return; }
      googleRecoveryRequest.current = null;
      setGoogleRecoveryStatus(result);
    };
    const handleGoogleImport = result => {
      if (typeof result?.ok === 'boolean') setGoogleImportStatus({ok:result.ok,...(result.reviewRequired === true ? {reviewRequired:true} : {})});
    };
    const handleRecoveryDisconnect = () => {
      if (!googleRecoveryRequest.current) return;
      googleRecoveryRequest.current = null;
      setGoogleRecoveryStatus({ ok: false, message: 'Connection lost. Recovery may still finish; check Gallery before retrying.' });
    };
    socket.on('job-status', handleJobEvent);
    socket.on('google-photos-recovery-result', handleGoogleRecovery);
    socket.on('google-photos-import-result', handleGoogleImport);
    socket.on('disconnect', handleRecoveryDisconnect);

    return () => {
      clearVisionReset();
      socket.off('job-status', handleJobEvent);
      socket.off('google-photos-recovery-result', handleGoogleRecovery);
      socket.off('google-photos-import-result', handleGoogleImport);
      socket.off('disconnect', handleRecoveryDisconnect);
    };
  }, [socket]);

  const startGoogleRecovery = () => {
    if (googleRecoveryRequest.current) return;
    if (!socket?.connected || !globalThis.crypto?.randomUUID) {
      setGoogleRecoveryStatus({ ok: false, message: 'Connect to Lumina before starting recovery.' });
      return;
    }
    const popup = window.open('', '_blank');
    if (!popup) {
      setGoogleRecoveryStatus({ ok: false, message: 'Allow pop-ups to open Google Photos recovery.' });
      return;
    }
    const requestId = globalThis.crypto.randomUUID();
    const request = { id: requestId, awaitingOpen: true, result: null, popup };
    googleRecoveryRequest.current = request;
    setGoogleRecoveryStatus({ pending: true });
    socket.timeout(15000).emit('google-photos-recovery-start', requestId, (error, response) => {
      if (googleRecoveryRequest.current !== request) { popup.close(); return; }
      if (error || !response?.ok) {
        googleRecoveryRequest.current = null;
        popup.close();
        setGoogleRecoveryStatus({ ok: false, message: error
          ? 'Recovery start was not confirmed. Check Gallery before retrying.'
          : response?.message || 'Recovery could not start.' });
        return;
      }
      popup.opener = null;
      popup.location.replace(response.pickerUrl);
      request.awaitingOpen = false;
      if (request.result) { googleRecoveryRequest.current = null; setGoogleRecoveryStatus(request.result); }
    });
  };

  const stopWaitingForGoogleRecovery = () => {
    const request = googleRecoveryRequest.current;
    if (!request) return;
    googleRecoveryRequest.current = null;
    if (request.awaitingOpen) request.popup.close();
    setGoogleRecoveryStatus({ ok: false, message: 'Stopped waiting. Recovery may still finish; check Gallery before retrying.' });
  };

  const handleRecrawl = async () => {
    // ponytail: one explicit request, no automatic retry or extra status polling.
    if (recrawlRequestRef.current) return;
    const request = {};
    recrawlRequestRef.current = request;
    setRecrawl(current => beginRecrawlRequest(current, request));
    const response = await actions.triggerRecrawl();
    if (recrawlRequestRef.current !== request) return;
    recrawlRequestRef.current = null;
    setRecrawl(current => finishRecrawlRequest(current, request, response));
  };

  const handleVisionAnalysis = async () => {
    if (visionRequestRef.current) return;
    clearVisionReset();
    const request = {};
    const pending = { request, feedback: beginRecrawlRequest(createRecrawlFeedback(), request), seen: false, ambiguous: false };
    visionRequestRef.current = pending;
    setVisionAnalysisStatus('loading');
    setVisionAnalysisMessage('Queueing vision analysis...');
    const response = await actions.triggerVisionAnalysis();
    if (visionRequestRef.current !== pending) return;
    visionRequestRef.current = null;
    // The identity reducer validates the receipt before any presentation claim.
    const receipt = response?.job?.type === 'vision-analysis' ? response.job : null;
    const normalized = receipt ? { ...receipt, type: 'recrawl' } : null;
    const valid = normalized && observeRecrawlEvent(createRecrawlFeedback(), 'job-status', normalized).job;
    if (!pending.seen && (!valid || pending.ambiguous)) {
      // No receipt is not proof of failure; never automatically retry.
      setVisionAnalysisStatus('error');
      setVisionAnalysisMessage('Vision request not confirmed; a job may already be running.');
      scheduleVisionReset();
      return;
    }
    // ponytail: reuse the existing identity/phase ordering rather than trusting arrival order.
    if (pending.seen) {
      if (pending.ambiguous || !valid) return;
      const before = pending.feedback;
      const after = finishRecrawlRequest(before, request, { job: normalized });
      if (after.job === before.job) return;
    }
    const before = visionObservedRef.current;
    const after = observeRecrawlEvent(before, 'job-status', normalized);
    if (before.job && after === before) return;
    const update = projectJobEvent('job-status', receipt)?.update;
    if (!update) return;
    visionObservedRef.current = after;
    setVisionAnalysisStatus(update.status);
    setVisionAnalysisMessage(update.message);
    if (update.count !== undefined) setVisionAnalysisCount(update.count);
    if (update.reset) scheduleVisionReset();
  };

  const editCredential = (kind, setValue, setStatus) => value => {
    const request = credentialRequests.current[kind];
    request.revision += 1;
    request.draft = value;
    clearTimeout(request.resetTimer);
    request.resetTimer = null;
    setValue(value);
    setStatus(status => status === 'success' ? 'success-draft' : status);
  };

  const saveCredential = async ({ kind, save, setValue, setStatus, invalidMessage }) => {
    const request = credentialRequests.current[kind];
    if (request.pending) return;
    const value = request.draft.trim();
    if (!value) {
      alert(invalidMessage);
      return;
    }
    request.pending = true;
    clearTimeout(request.resetTimer);
    request.resetTimer = null;
    const submittedRevision = request.revision;
    setStatus('saving');
    try {
      const result = await save(value, state);
      if (!credentialOwnerMounted.current) return;
      if (!result?.success) {
        setStatus('error');
      } else if (request.revision !== submittedRevision) {
        // ponytail: keep newer edits in the existing Remote draft, never replay them.
        setStatus('success-draft');
      } else {
        request.draft = '';
        setValue('');
        setStatus('success');
        scheduleTokenStatusReset(request, setStatus);
      }
    } catch {
      if (credentialOwnerMounted.current) setStatus('error');
    } finally {
      request.pending = false;
    }
  };

  const handleSaveUseapiToken = () => saveCredential({
    kind: 'useapi', save: actions.saveUseapiToken, invalidMessage: 'Please enter a valid token.',
    setValue: setUseapiToken, setStatus: setUseapiStatus
  });

  const handleSaveTumblrApiKey = () => saveCredential({
    kind: 'tumblr', save: actions.saveTumblrApiKey, invalidMessage: 'Please enter a valid Tumblr API key.',
    setValue: setTumblrApiKey, setStatus: setTumblrApiStatus
  });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('googleAuth') === 'success') {
      setIsSavedEnv(true);
    }
  }, []);

  const handleToggleWidget = (widgetName, currentValue) => {
    actions.toggleWidget(widgetName, !currentValue);
  };

  const handleThemeChange = (themeName) => {
    actions.changeTheme(themeName);
  };

  const handleCategoryChange = async (categoryName) => {
    if (categorySelectionInFlight.current) return;
    const selection = toggleCategorySelection(categoryName, state);
    if (JSON.stringify(selection) === JSON.stringify(getSelectedCategories(state))) return;
    categorySelectionInFlight.current = true;
    setCategorySelection({ pending: true, message: 'Updating feed selection…', error: false });
    try {
      await actions.selectCategoriesConfirmed(selection, state, { signal: AbortSignal.timeout(15_000) });
      setCategorySelection({ pending: false, error: false, message: socket?.connected
        ? 'Selection accepted. Check the highlighted feeds if live updates are delayed.'
        : 'Selection accepted. Reconnect or reload to check the current selection.' });
    } catch {
      // ponytail: refresh the observation, never replay the selection.
      if (socket?.connected) socket.emit('request-state-sync');
      setCategorySelection({ pending: false, error: true,
        message: 'Selection not confirmed; it may have changed. Check the current selection before trying again; reconnect or reload if live updates are unavailable.' });
    } finally {
      categorySelectionInFlight.current = false;
    }
  };

  const forceScreensaverToggle = () => {
    actions.setScreensaverActive(!state.screensaverActive);
  };

  const saveGoogleCredentials = async (e) => {
    e.preventDefault();
    if (googleSaveInFlight.current) return;
    if (!googleClientId.trim() || !googleClientSecret.trim()) {
      setGoogleSaveStatus({ phase: 'invalid', message: 'Enter both the client ID and client secret.' });
      return;
    }
    googleSaveInFlight.current = true;
    const navigationOwner = googleNavigationOwner.current;
    const controller = new AbortController();
    let deadline;
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => { controller.abort(); reject(new Error('Credential save timed out')); }, GOOGLE_CREDENTIAL_TIMEOUT_MS);
    });
    setGoogleSaveStatus({ phase: 'pending', message: 'Saving credentials…' });
    try {
      const data = await Promise.race([requestJson('/api/auth/google/credentials', {
        method: 'POST',
        body: { clientId: googleClientId, clientSecret: googleClientSecret },
        signal: controller.signal,
        redirect: 'error'
      }), timeout]);
      if (!googleOwnerMounted.current) return;
      if (data?.success === true && googleNavigationOwner.current === navigationOwner) {
        setGoogleSaveStatus({ phase: 'redirecting', message: 'Credentials saved; opening Google authorization…' });
        window.location.href = '/api/auth/google/login';
      } else if (data?.success === true) {
        setGoogleSaveStatus({ phase: 'saved', message: 'Credentials saved. Continue to Google authorization when ready.' });
      } else {
        setGoogleSaveStatus({ phase: 'error', message: 'Credential save was not confirmed. Your entries are kept. Do not restart; check the saved settings before retrying.' });
      }
    } catch {
      if (googleOwnerMounted.current) setGoogleSaveStatus({ phase: 'error', message: 'Credential save was not confirmed; it may have been saved. Your entries are kept. Do not restart; check the saved settings before retrying.' });
    } finally {
      clearTimeout(deadline);
      googleSaveInFlight.current = false;
    }
  };

  const handleCreateCategory = async (spec) => {
    if (poolCreationBusy.current) return;
    poolCreationBusy.current = true;
    setPoolCreation(current => ({ ...current, pending: true, validation: '', result: { kind: 'pending', spec } }));
    try {
      await actions.addCategory(spec.name, spec.keywords, state);
      setPoolCreation(current => ({ ...current, pending: false, result: { kind: 'reported', spec } }));
    } catch {
      setPoolCreation(current => ({ ...current, pending: false, result: { kind: 'uncertain', spec } }));
    } finally {
      poolCreationBusy.current = false;
    }
  };

  const handleCheckCreatedPool = async () => {
    const spec = poolCreation.result?.spec;
    if (!spec || poolCreationBusy.current) return;
    poolCreationBusy.current = true;
    setPoolCreation(current => ({ ...current, checking: true }));
    try {
      const pools = readPoolCatalogue(await getPools());
      const pool = pools.find(row => row.name === spec.name);
      if (pool) setClientState(current => applyPoolObservation(current, state, pool));
      const kind = !pool ? 'absent' : JSON.stringify(pool.keywords) === JSON.stringify(spec.keywords) ? 'observed' : 'different';
      setPoolCreation(current => ({ ...current, checking: false, result: { kind, spec } }));
    } catch {
      setPoolCreation(current => ({ ...current, checking: false, result: { kind: 'read-error', spec } }));
    } finally {
      poolCreationBusy.current = false;
    }
  };

  const handleResetPoolCreation = () => {
    if (!poolCreationBusy.current) setPoolCreation(emptyPoolCreation());
  };

  const handleDeleteCategory = async (catToDelete) => {
    if (poolDeletionBusy.current || ['pending', 'uncertain', 'checking', 'read-error'].includes(poolDeletion?.kind)) return;
    if (!window.confirm(`Delete the scenic pool "${catToDelete}"? Its saved entries and scores will be removed from Lumina. Manual feeds using those entries may become unavailable and report missing references when checked. This cannot be undone.`)) return;
    poolDeletionBusy.current = true;
    setPoolDeletion({ kind: 'pending', name: catToDelete });
    try {
      await actions.deleteCategory(catToDelete, state);
      setPoolDeletion({ kind: 'reported', name: catToDelete });
    } catch {
      setPoolDeletion({ kind: 'uncertain', name: catToDelete });
    } finally {
      poolDeletionBusy.current = false;
    }
  };

  const handleCheckDeletedPool = async () => {
    if (!poolDeletion || poolDeletionBusy.current) return;
    const { name } = poolDeletion;
    poolDeletionBusy.current = true;
    setPoolDeletion({ kind: 'checking', name });
    try {
      const pools = readPoolCatalogue(await getPools());
      setPoolDeletion({ kind: pools.some(pool => pool.name === name) ? 'present' : 'absent', name });
    } catch {
      setPoolDeletion({ kind: 'read-error', name });
    } finally {
      poolDeletionBusy.current = false;
    }
  };
  const categories = [
    ...Object.keys(state.searchKeywords || {}),
    'Google Photos'
  ];
  const selectedCategories = getSelectedCategories(state);

  const getSplitPreviewStyle = (url, isSecond) => {
    const photoObj = findPhotoByUrl(state, url, isSecond ? secondPhoto : primaryPhoto);
    const cachedDims = photoObj ? remoteDimensionsCache.current[photoObj.url] : null;

    let imageRatio = 0.667;
    if (cachedDims && cachedDims.w && cachedDims.h) {
      imageRatio = cachedDims.w / cachedDims.h;
    } else {
      const isPortrait = isSecond ? true : ((frameOrientation === 'portrait') || activePhotoOrientation === 'portrait');
      imageRatio = isPortrait ? 0.667 : 1.5;
    }
    const padWidth = tvPreviewDimensions.width;
    const padHeight = tvPreviewDimensions.height;

    const halfWidth = (padWidth - ((SPLIT_PREVIEW_PADDING * 2) + SPLIT_PREVIEW_GAP)) / 2;
    const halfHeight = padHeight - (SPLIT_PREVIEW_PADDING * 2);

    const { cropPercent, cropPositionY } = getPhotoCropState(
      state,
      url,
      state.splitCropPercent !== undefined ? state.splitCropPercent : 50,
      50
    );

    const P = !isSecond
      ? (selectedPhotoSide === 'left' ? activePhotoCrop : cropPercent)
      : (selectedPhotoSide === 'right' ? activePhotoCrop : cropPercent);

    const P_y = (dragState.isDragging && dragState.photoUrl === url && currentDragY !== null)
      ? currentDragY
      : cropPositionY;

    const {width: displayWidth, height: displayHeight} = getPhotoCropDimensions({
      imageRatio, frameWidth: halfWidth, frameHeight: halfHeight, cropPercent: P
    });
    return {
      backgroundImage: toCssImageUrl(url),
      backgroundSize: `${Math.round(displayWidth)}px ${Math.round(displayHeight)}px`,
      backgroundPosition: `center ${P_y}%`,
      backgroundRepeat: 'no-repeat',
      borderRadius: '8px',
      backgroundColor: '#0c0a0f'
    };
  };

  const getSinglePreviewStyle = (url) => {
    const photoObj = findPhotoByUrl(state, url, primaryPhoto);
    if (!photoObj) return {};
    const cachedDims = remoteDimensionsCache.current[photoObj.url];

    let imageRatio = 1.5;
    if (cachedDims && cachedDims.w && cachedDims.h) {
      imageRatio = cachedDims.w / cachedDims.h;
    } else {
      imageRatio = (frameOrientation === 'portrait' || activePhotoOrientation === 'portrait') ? 0.667 : 1.5;
    }
    const padWidth = tvPreviewDimensions.width;
    const padHeight = tvPreviewDimensions.height;

    const P = activePhotoCrop;

    const { cropPositionY } = getPhotoCropState(state, url, getDefaultPhotoCropPercent(state.scaleMode), 50);

    const P_y = (dragState.isDragging && dragState.photoUrl === url && currentDragY !== null)
      ? currentDragY
      : cropPositionY;

    const {width: displayWidth, height: displayHeight} = getPhotoCropDimensions({
      imageRatio, frameWidth: padWidth, frameHeight: padHeight, cropPercent: P
    });
    return {
      backgroundImage: toCssImageUrl(url),
      backgroundSize: `${Math.round(displayWidth)}px ${Math.round(displayHeight)}px`,
      backgroundPosition: `center ${P_y}%`,
      backgroundRepeat: 'no-repeat',
      backgroundColor: '#0c0a0f'
    };
  };

  const getGalleryPhotoPreviewStyle = (photo, frameDimensions = tvPreviewDimensions) => {
    if (!photo) return {};
    const cachedDims = remoteDimensionsCache.current[photo.url];

    let imageRatio = 1.5;
    if (cachedDims && cachedDims.w && cachedDims.h) {
      imageRatio = cachedDims.w / cachedDims.h;
    } else {
      const isPortrait = remoteOrientationCache.current[photo.url] === 'portrait';
      imageRatio = isPortrait ? 0.667 : 1.5;
    }
    const padWidth = frameDimensions?.width || DEFAULT_TV_PREVIEW_DIMENSIONS.width;
    const padHeight = frameDimensions?.height || DEFAULT_TV_PREVIEW_DIMENSIONS.height;

    const defaultP = getDefaultPhotoCropPercent(state.scaleMode);
    const P = photo.cropPercent !== undefined ? photo.cropPercent : defaultP;
    const P_y = (dragState.isDragging && dragState.photoUrl === photo.url && currentDragY !== null)
      ? currentDragY
      : (photo.cropPositionY !== undefined ? photo.cropPositionY : 50);

    const {width: displayWidth, height: displayHeight} = getPhotoCropDimensions({
      imageRatio, frameWidth: padWidth, frameHeight: padHeight, cropPercent: P
    });
    return {
      backgroundImage: `linear-gradient(rgba(0,0,0,0.3), rgba(0,0,0,0.6)), ${toCssImageUrl(photo.url)}`,
      backgroundSize: `${Math.round(displayWidth)}px ${Math.round(displayHeight)}px`,
      backgroundPosition: `center ${P_y}%`,
      backgroundRepeat: 'no-repeat',
      backgroundColor: '#0c0a0f'
    };
  };


  const themes = ['Zen Retreat', 'Cosmic Night', 'Art Museum', 'Cyberpunk Rain'];
  const tvPreviewFrameStyle = {
    width: `${Math.round(tvPreviewDimensions.width)}px`,
    height: `${Math.round(tvPreviewDimensions.height)}px`
  };

  return (
    <div className={`lumina-remote-container theme-${state.theme.toLowerCase().replace(' ', '-')}`}>
      <div role="status" aria-live="polite" className="remote-cast-notice"
        style={activeTab === 'photos'
          ? { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }
          : { overflowWrap: 'anywhere' }}>
        {deckCastNotice}
      </div>
      {state.collectionLoadFailed && <div role="alert"><p>Saved local photo collection could not be loaded at startup. Displayed local photos and settings may be defaults. Local collection saves are blocked until the load problem is resolved and Lumina is restarted. Google cache and manual feeds are separate and may still change.</p></div>}
      {state.collectionWriteUncertain && <div role="alert"><p>A local photo reference may have been saved, but could not be confirmed. Local collection saves are paused. Preserve drafts, check storage, and restart Lumina before reviewing again. Google cache and manual feeds are separate and may still change.</p></div>}
      {photoPending && <div>
        <p role="status">Waiting for the current photo update. Finish any active review before reloading if this does not recover.</p>
        <button type="button" className="remote-btn" disabled={!connected}
          onClick={() => { if (socket.connected) socket.emit('request-state-sync', photoRequest); }}>Retry photo update</button>
      </div>}
      {actions.navigationUnconfirmed && <div>
        <p role="alert">Photo navigation not confirmed. The request may already have changed the TV; check the current photo before trying again. Lumina did not repeat it automatically. This notice is lost when you leave Remote.</p>
        <button type="button" className="remote-btn" onClick={() => {
          actions.dismissNavigationUnconfirmed(); activeTabButton.current?.focus();
        }}>Dismiss navigation notice</button>
      </div>}
      {actions.settingsSyncUncertain && <div role="alert">
        <p>A change may have been applied, or state observations disagreed; the latest value could not be confirmed at the time. Check settings or the screen before trying again; reconnect or reload if needed. Lumina did not retry it automatically. This notice is lost when you leave Remote.</p>
        <button type="button" className="remote-btn" onClick={actions.dismissSettingsSyncUncertain}>Dismiss settings notice</button>
      </div>}
      {actions.photoEditFailures.map(failure => <div key={failure.id} role="alert">
        {failure.selectionChanged ? <>
          <p>Photo selection changed or could not be confirmed. This attempt was not applied; an earlier attempt may already have applied: {failure.description}. Review the current photo before editing again. This notice is lost when you leave Remote or reload.</p>
          <button type="button" className="remote-btn" onClick={() => actions.dismissPhotoEdit(failure.id)}>Dismiss {failure.label.toLowerCase()} notice</button>
        </> : <>
          <p>{failure.label} save could not be confirmed. The change may already be in memory. Retrying can replace a newer edit.</p>
          <button type="button" className="remote-btn" disabled={failure.pending || (photoBlocked && failure.guarded)}
            onClick={() => { if (!photoPending || !failure.guarded) actions.retryPhotoEdit(failure); }}>Retry {failure.label.toLowerCase()} save</button>
        </>}
      </div>)}
      {activeTab !== 'photos' && photoLinkUncertain(linkSession[0]) && <p role="alert">A photo-link action is unconfirmed and may have completed. Open Image Feeds, Gallery and Photo links to review it.</p>}
      {/* 2. Navigation Tabs */}
      <div style={{ display: 'flex', flexWrap: 'wrap', width: '100%', maxWidth: '480px', gap: '8px', marginBottom: '16px' }}>
        <button 
          ref={activeTab === 'controls' ? activeTabButton : null}
          onClick={() => selectActiveTab('controls')}
          aria-pressed={activeTab === 'controls'}
          className="remote-btn" 
          style={{ 
            minHeight: '44px',
            background: activeTab === 'controls' ? 'var(--accent-color)' : 'rgba(255,255,255,0.03)',
            borderColor: activeTab === 'controls' ? 'var(--accent-color)' : 'rgba(255,255,255,0.08)'
          }}
        >
          <Smartphone size={16} /> Direct Control
        </button>
        <button 
          ref={activeTab === 'photos' ? activeTabButton : null}
          onClick={() => selectActiveTab('photos')}
          aria-pressed={activeTab === 'photos'}
          className="remote-btn" 
          style={{ 
            minHeight: '44px',
            background: activeTab === 'photos' ? 'var(--accent-color)' : 'rgba(255,255,255,0.03)',
            borderColor: activeTab === 'photos' ? 'var(--accent-color)' : 'rgba(255,255,255,0.08)'
          }}
        >
          <ImageIcon size={16} /> Image Feeds
        </button>
        <button 
          ref={activeTab === 'settings' ? activeTabButton : null}
          onClick={() => selectActiveTab('settings')}
          aria-pressed={activeTab === 'settings'}
          className="remote-btn" 
          style={{ 
            minHeight: '44px',
            background: activeTab === 'settings' ? 'var(--accent-color)' : 'rgba(255,255,255,0.03)',
            borderColor: activeTab === 'settings' ? 'var(--accent-color)' : 'rgba(255,255,255,0.08)'
          }}
        >
          <Sliders size={16} /> System
        </button>
      </div>

      {/* 3. Active Panel Component */}
      {activeTab === 'controls' && (
        <DirectControlTab
          commentSession={commentSession}
          state={state}
          actions={actions}
          activePhotoOrientation={activePhotoOrientation}
          primaryPhoto={primaryPhoto}
          secondPhoto={secondPhoto}
          dragState={dragState}
          currentDragY={currentDragY}
          activePhotoCrop={activePhotoCrop}
          photoBlocked={photoBlocked}
          photoCheckDisabled={!canCheckCurrentPhoto}
          checkCurrentPhoto={checkCurrentPhoto}
          previewContainerRef={previewContainerRef}
          tvPreviewFrameStyle={tvPreviewFrameStyle}
          tvPreviewMetaLabel={tvPreviewMetaLabel}
          swipeStatus={swipeStatus}
          handleTouchStart={handleTouchStart}
          handleTouchEnd={handleTouchEnd}
          handleDragStart={handleDragStart}
          getSplitPreviewStyle={getSplitPreviewStyle}
          getSinglePreviewStyle={getSinglePreviewStyle}
          handlePhotoCropChange={handlePhotoCropChange}
          triggerPrev={triggerPrev}
          triggerNext={triggerNext}
          forceScreensaverToggle={forceScreensaverToggle}
          themes={themes}
          handleThemeChange={handleThemeChange}
          selectedPhotoSide={selectedPhotoSide}
          setSelectedPhotoSide={setSelectedPhotoSide}
          selectedPhoto={selectedPhoto}
          isSplitLayoutActive={isSplitLayoutActive}
        />
      )}

      {activeTab === 'photos' && (
        <ImageFeedsTab
          sourceSetupSession={sourceSetupSession}
          commentSession={commentSession}
          curationSession={curationSession}
          recoverySession={recoverySession}
          recoveryPending={recoveryPending}
          linkSession={linkSession}
          linkPending={linkPending}
          state={state}
          socket={socket}
          googleRecoveryStatus={googleRecoveryStatus}
          googleImportStatus={googleImportStatus}
          onGoogleImportStarted={() => setGoogleImportStatus(null)}
          onGoogleRecoveryStarted={startGoogleRecovery}
          onGoogleRecoveryStopWaiting={stopWaitingForGoogleRecovery}
          actions={actions}
          categories={categories}
          selectedCategories={selectedCategories}
          handleCategoryChange={handleCategoryChange}
          categorySelection={categorySelection}
          handleDeleteCategory={handleDeleteCategory}
          poolDeletion={poolDeletion}
          handleCheckDeletedPool={handleCheckDeletedPool}
          poolCreation={poolCreation}
          setPoolCreation={setPoolCreation}
          handleCreateCategory={handleCreateCategory}
          handleCheckCreatedPool={handleCheckCreatedPool}
          handleResetPoolCreation={handleResetPoolCreation}
          galleryIndex={galleryIndex}
          setGalleryIndex={setGalleryIndex}
          deckCropTimeoutRef={deckCropTimeoutRef}
          deckCast={deckCast}
          castDeckPhoto={castDeckPhoto}
          deckCastNotice={deckCastNotice}
          imageStatus={imageStatus}
          retryImage={retryImage}
          handleDragStart={handleDragStart}
          dragState={dragState}
          getGalleryPhotoPreviewStyle={getGalleryPhotoPreviewStyle}
          tvAspectRatio={tvAspectRatio}
          tvPreviewMetaLabel={tvPreviewMetaLabel}
          remoteOrientationCache={remoteOrientationCache}
          keywordCategory={keywordCategory}
          setKeywordCategory={setKeywordCategory}
          isSavedEnv={isSavedEnv}
          googleClientId={googleClientId}
          setGoogleClientId={value => { setGoogleClientId(value); setGoogleSaveStatus(status => ['invalid', 'saved'].includes(status.phase) ? { phase: 'idle', message: '' } : status); }}
          googleClientSecret={googleClientSecret}
          setGoogleClientSecret={value => { setGoogleClientSecret(value); setGoogleSaveStatus(status => ['invalid', 'saved'].includes(status.phase) ? { phase: 'idle', message: '' } : status); }}
          googleSaveStatus={googleSaveStatus}
          saveGoogleCredentials={saveGoogleCredentials}
        />
      )}

      {activeTab === 'settings' && (
        <SystemSettingsTab
          fallbackAvailable={fallbackAvailable}
          fallbackConsent={fallbackConsent}
          state={state}
          actions={actions}
          connectionInfo={connectionInfo}
          handleToggleWidget={handleToggleWidget}
          manualCity={manualCity}
          setManualCity={setManualCity}
          manualRegion={manualRegion}
          setManualRegion={setManualRegion}
          manualCountry={manualCountry}
          setManualCountry={setManualCountry}
          manualLat={manualLat}
          setManualLat={setManualLat}
          manualLon={manualLon}
          setManualLon={setManualLon}
          useapiToken={useapiToken}
          setUseapiToken={editCredential('useapi', setUseapiToken, setUseapiStatus)}
          tumblrApiKey={tumblrApiKey}
          setTumblrApiKey={editCredential('tumblr', setTumblrApiKey, setTumblrApiStatus)}
          recrawl={recrawl}
          recrawlConnected={Boolean(socket?.connected)}
          visionAnalysisStatus={visionAnalysisStatus}
          setVisionAnalysisStatus={setVisionAnalysisStatus}
          visionAnalysisMessage={visionAnalysisMessage}
          useapiStatus={useapiStatus}
          tumblrApiStatus={tumblrApiStatus}
          visionAnalysisCount={visionAnalysisCount}
          handleRecrawl={handleRecrawl}
          handleVisionAnalysis={handleVisionAnalysis}
          handleSaveTumblrApiKey={handleSaveTumblrApiKey}
          handleSaveUseapiToken={handleSaveUseapiToken}
        />
      )}

      {/* Footer Info */}
      <p style={{ fontSize: '0.75rem', opacity: 0.35, marginTop: '16px', letterSpacing: '0.05em' }}>
        LUMINA SYSTEM v1.0.0
      </p>
    </div>
  );
}

export default RemoteControl;
