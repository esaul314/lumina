import PermanentGallery from './PermanentGallery';
import GooglePhotosReview from './GooglePhotosReview';
import PhotoCurationEditor, { LegacyExternalCuration } from './PhotoCurationEditor';
import { Children, useState, useEffect, useRef } from 'react';
import { HelpCircle, RefreshCw, Trash2, Check, ChevronLeft, ChevronRight, ChevronDown, Plus, Focus, ArrowUp, ArrowDown } from 'lucide-react';
import { getPools } from '../../api/luminaClient.js';
import { DEFAULT_TV_PREVIEW_DIMENSIONS, fitTvPreviewFrame } from './tvPreview';
import {
  DEFAULT_COVER_CROP_PERCENT,
  MAX_PHOTO_CROP_PERCENT,
  getDefaultPhotoCropPercent
} from '../../state/photoCrop';
import { isCategorySelected, getFeedSourceConfig, sameFeedSourceConfig, settleFeedSourceEntry } from '../../state/feedMutations';
import {
  mergePoolPolicyDraft,
  readPoolPolicy,
  readPoolPolicyDraft
} from '../../state/poolPolicyDrafts';
import {
  GOOGLE_PHOTOS_PICKER_COPY,
  getGooglePhotosPickerStatus
} from './googlePhotosPicker';
import { appendUniqueKeywords, parseFeedParameterInput, splitKeywordInput, prepareScenicPool } from '../../state/keywordInput';
import { getPoolLifecycleRows } from '../../state/poolLifecycleView';
import {
  buildUsablePhotoCounts,
  buildStoredPhotoCounts,
  isPoolAtTarget,
  formatAccessibleUsableImageCount,
  formatUsableImageCount
} from '../../state/poolCounts.js';
import {
  createImageFeedsPanelState,
  IMAGE_FEEDS_PANEL_IDS,
  getImageFeedsPanelStorage,
  readImageFeedsPanelPreferences,
  writeImageFeedsPanelPreferences,
  enterImageFeedsPanelFocus,
  exitImageFeedsPanelFocus,
  moveImageFeedsPanelEarlier,
  moveImageFeedsPanelLater,
  toggleImageFeedsPanel,
} from '../../state/imageFeedsPanels';

// ponytail: keyed children keep drafts mounted while saved DOM and visual order agree.
const ImageFeedsWorkspace = ({ order, children }) => (
  <div className="image-feeds-workspace">
    {Children.toArray(children).sort((a, b) => order.indexOf(a.props.panelId) - order.indexOf(b.props.panelId))}
  </div>
);

const ImageFeedsPanel = ({
  panelId,
  title,
  description,
  summary,
  panelState,
  setPanelState,
  children,
  style,
  onFocusPanel,
  onExitFocus,
  onMovePanel
}) => {
  const isOpen = Boolean(panelState.open?.[panelId]);
  const isFocused = panelState.focused === panelId;
  const panelIndex = panelState.order.indexOf(panelId);
  const titleId = `image-feeds-${panelId}-title`;
  const contentId = `image-feeds-${panelId}-content`;
  const panelClassName = [
    'remote-card',
    'image-feeds-card',
    'image-feeds-panel',
    `image-feeds-${panelId}`,
    !isOpen && 'is-panel-collapsed',
    isFocused && 'is-panel-focused'
  ].filter(Boolean).join(' ');

  return (
    <section className={panelClassName} style={style} aria-labelledby={titleId}>
      <header className="image-feeds-panel-header">
        <div className="image-feeds-panel-heading">
          <h2 id={titleId} className="remote-section-title">{title}</h2>
          {description && <span className="image-feeds-panel-description">{description}</span>}
          {summary && <span className="image-feeds-panel-summary">{summary}</span>}
        </div>
        <div className="image-feeds-panel-actions">
          <button
            type="button"
            className="image-feeds-panel-action"
            aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${title}`}
            title={`${isOpen ? 'Collapse' : 'Expand'} ${title}`}
            aria-expanded={isOpen}
            aria-controls={contentId}
            onClick={() => setPanelState((state) => toggleImageFeedsPanel(state, panelId))}
          >
            <ChevronDown className="image-feeds-panel-chevron" size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="image-feeds-panel-action image-feeds-panel-focus-action"
            aria-pressed={isFocused}
            aria-label={isFocused ? `Exit focus mode for ${title}` : `Focus ${title}`}
            title={isFocused ? `Exit focus mode for ${title}` : `Focus ${title}`}
            onClick={(event) => isFocused ? onExitFocus() : onFocusPanel(panelId, event.currentTarget)}
          >
            <Focus size={15} aria-hidden="true" />
          </button>
          {isFocused && (
            <button type="button" className="image-feeds-panel-action image-feeds-panel-show-all" onClick={onExitFocus}>
              Show all panels
            </button>
          )}
        </div>
      </header>
      <div className="image-feeds-panel-order-bar" role="toolbar" aria-label={`Reorder ${title} panel`}>
        <span className="image-feeds-panel-order-label">Panel {panelIndex + 1} of {panelState.order.length}</span>
        <button
          type="button"
          className="image-feeds-panel-action image-feeds-panel-order-action"
          aria-label={`Move ${title} earlier`}
          title={`Move ${title} earlier`}
          disabled={panelIndex <= 0}
          onClick={(event) => onMovePanel(panelId, 'earlier', event.currentTarget)}
        >
          <ArrowUp size={15} aria-hidden="true" />
          <span>Move earlier</span>
        </button>
        <button
          type="button"
          className="image-feeds-panel-action image-feeds-panel-order-action"
          aria-label={`Move ${title} later`}
          title={`Move ${title} later`}
          disabled={panelIndex < 0 || panelIndex >= panelState.order.length - 1}
          onClick={(event) => onMovePanel(panelId, 'later', event.currentTarget)}
        >
          <ArrowDown size={15} aria-hidden="true" />
          <span>Move later</span>
        </button>
      </div>
      {isOpen && <div id={contentId} className="image-feeds-panel-body">{children}</div>}
    </section>
  );
};

const sourceTimeRangePattern = /^\[((?:[0-1]?[0-9]|2[0-3]):[0-5][0-9])-((?:[0-1]?[0-9]|2[0-3]):[0-5][0-9])\]\s+(.+)$/;
const sourceParameterValid = value => typeof value === 'string' || Boolean(value && typeof value === 'object'
  && typeof value.timeStart === 'string' && typeof value.timeEnd === 'string'
  && (typeof value.keywords === 'string' || Array.isArray(value.keywords) && value.keywords.every(word => typeof word === 'string')));
const sourceParameterLabel = value => typeof value === 'string' ? value
  : `[${value.timeStart}-${value.timeEnd}] ${(Array.isArray(value.keywords) ? value.keywords : [value.keywords]).join(', ')}`;
const sameSourceParameter = (a, b) => typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase()
  : Boolean(a && b && typeof a === 'object' && typeof b === 'object'
    && a.timeStart === b.timeStart && a.timeEnd === b.timeEnd && JSON.stringify(a.keywords) === JSON.stringify(b.keywords));

// A deliberate, partial data download; no automatic copy or restore.
function LocalPoolMetadataExport() {
  const [includePrivateComments,setIncludePrivateComments]=useState(false);
  const [busy,setBusy]=useState(false), [notice,setNotice]=useState('');
  const pending=useRef(null);
  useEffect(()=>()=>{pending.current?.abort();pending.current=null;},[]);
  const download=async () => {
    if (pending.current) return;
    const request=new AbortController();pending.current=request;setBusy(true);setNotice('Preparing local pool metadata…');
    const timeout=setTimeout(()=>request.abort(),15000);
    try {
      const response=await fetch('/api/admin/local-pools/export',{method:'POST',cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({includePrivateComments}),signal:request.signal});
      if (!response.ok || response.headers.get('X-Lumina-Export') !== 'local-pools-v1') throw new Error('Export unavailable.');
      const file=await response.blob();
      if (!file.size || file.size > 8 * 1024 * 1024 + 1024) throw new Error('Export unavailable.');
      if (pending.current !== request) return;
      const url=URL.createObjectURL(file);
      try { Object.assign(document.createElement('a'),{href:url,download:'lumina-local-pools.json'}).click(); }
      finally { setTimeout(()=>URL.revokeObjectURL(url),1000); }
      setNotice('Download requested. Store it securely; this is not a complete backup.');
    } catch {
      if (pending.current === request) setNotice('Download was not confirmed. This export does not change saved data; try again.');
    } finally {
      clearTimeout(timeout);
      if (pending.current === request) {pending.current=null;setBusy(false);}
    }
  };
  return <details className="local-pool-export">
    <summary>Export local pool metadata</summary>
    <p>Download saved local pool entries, including ratings, Permanent flags, image links and custom metadata. This does not include separate image files, Google cache, manual-feed membership, app settings or credential files. The saved collection must be at most 8 MiB. This is not a complete backup, and there is no in-app import yet. Image links or custom metadata may contain private information or secrets; keep the file secure.</p>
    <label><input type="checkbox" checked={includePrivateComments} disabled={busy}
      onChange={event=>setIncludePrivateComments(event.target.checked)} /> Include separate private photo notes</label>
    <button type="button" className="remote-btn" disabled={busy} onClick={download}>Download local pool metadata</button>
    {notice && <p role="status" aria-live="polite">{notice}</p>}
  </details>;
}

function ImageFeedsTab({
  sourceSetupSession,
  commentSession,
  curationSession,
  recoverySession,
  recoveryPending,
  linkSession,
  linkPending,
  state,
  socket,
  actions,
  categories,
  selectedCategories,
  handleCategoryChange,
  categorySelection,
  handleDeleteCategory,
  poolDeletion,
  handleCheckDeletedPool,
  poolCreation,
  setPoolCreation,
  handleCreateCategory,
  handleCheckCreatedPool,
  handleResetPoolCreation,
  galleryIndex,
  setGalleryIndex,
  deckCropTimeoutRef,
  deckCast,
  castDeckPhoto,
  deckCastNotice,
  imageStatus,
  retryImage,
  handleDragStart,
  dragState,
  getGalleryPhotoPreviewStyle,
  tvAspectRatio,
  tvPreviewMetaLabel,
  remoteOrientationCache,
  keywordCategory,
  setKeywordCategory,
  isSavedEnv,
  googleClientId,
  setGoogleClientId,
  googleClientSecret,
  setGoogleClientSecret,
  googleSaveStatus,
  googleRecoveryStatus,
  googleImportStatus,
  onGoogleImportStarted,
  onGoogleRecoveryStarted,
  onGoogleRecoveryStopWaiting,
  saveGoogleCredentials
}) {
  const { name: newCategoryName, keywords: newCategoryKeyword, input: keywordInput } = poolCreation;
  const setCreationField = (field, value) => setPoolCreation(current => ({ ...current, [field]: value, validation: '' }));
  const setNewCategoryName = value => setCreationField('name', value);
  const setNewCategoryKeyword = value => setCreationField('keywords', value);
  const setKeywordInput = value => setCreationField('input', value);
  const creationSpec = prepareScenicPool(poolCreation);
  const creationResult = poolCreation.result, creationBusy = poolCreation.pending || poolCreation.checking;
  const forDraftName = creationResult?.spec?.name === creationSpec.name;
  const unresolvedCreation = forDraftName && ['uncertain', 'read-error'].includes(creationResult.kind);
  const repeatedCreation = forDraftName && ['reported', 'observed', 'different'].includes(creationResult.kind);
  const knownPoolName = categories.includes(creationSpec.name);
  const creationBlocked = creationBusy || unresolvedCreation || repeatedCreation || knownPoolName;
  const submittedPool = creationResult?.spec?.name;
  const creationMessages = {
    pending: `Creating “${submittedPool}”… Draft kept. The existing crawl may still be running.`,
    reported: `Server reported pool “${submittedPool}” with requested keywords. Draft kept. Disk storage is not verified.`,
    uncertain: `Creation of “${submittedPool}” is not confirmed. Draft kept; it may already exist. Check pool status before retrying.`,
    'read-error': `Read not confirmed for “${submittedPool}”. Draft kept; check again.`,
    absent: `No pool named “${submittedPool}” observed on server. Draft kept; you may explicitly retry. Disk storage is not verified.`,
    observed: `Observed pool “${submittedPool}” with requested keywords. Draft kept. Disk storage is not verified.`,
    different: `Observed pool “${submittedPool}” with different keywords. It was not changed. Draft kept. Disk storage is not verified.`
  };
  const creationNotice = poolCreation.checking ? `Checking pool “${submittedPool}”… Draft kept.` : creationMessages[creationResult?.kind] || '';
  const [sourceEdits, setSourceEdits] = sourceSetupSession;
  const sourceEditsRef = useRef(sourceEdits), sourceMounted = useRef(true);
  const sourceContext = useRef({ state, categories, pool: keywordCategory });
  sourceEditsRef.current = sourceEdits;
  sourceContext.current = { state, categories, pool: keywordCategory };
  const sourceKey = (pool, source) => JSON.stringify([pool, source]);
  const sourceEntry = key => sourceEditsRef.current[key] ?? { text: '', revision: 0 };
  const setSourceEntry = (key, patch) => {
    const next = { ...sourceEditsRef.current, [key]: { ...sourceEntry(key), ...patch } };
    sourceEditsRef.current = next;
    setSourceEdits(current => ({ ...current, [key]: { ...(current[key] ?? { text: '', revision: 0 }), ...patch } }));
  };
  useEffect(() => {
    sourceMounted.current = true;
    return () => {
      sourceMounted.current = false;
      // Keep the per-source lock until transport settles, even if this tab remounts first.
      Object.values(sourceEditsRef.current).forEach(entry => {
        if (entry.request) entry.request.valid = false;
      });
    };
  }, [setSourceEdits]);
  useEffect(() => {
    Object.values(sourceEditsRef.current).forEach(entry => {
      if (entry.request && !categories.includes(entry.request.pool)) entry.request.valid = false;
    });
  }, [categories]);
  // Receipt settlement follows the committed snapshot projection, with the latest session revision.
  useEffect(() => {
    if (!Object.values(sourceEdits).some(entry => entry.receipt || entry.observation)) return;
    setSourceEdits(current => {
      const next = Object.fromEntries(Object.entries(current).map(([key, entry]) => {
        const [pool, source] = JSON.parse(key);
        return [key, settleFeedSourceEntry(state, pool, source, entry)];
      }));
      return Object.keys(current).some(key => next[key] !== current[key]) ? next : current;
    });
  }, [sourceEdits, state, setSourceEdits]);
  const editSource = async (src, renderedConfig, makePatch, control, { reload = false, clearInput = false } = {}) => {
    const pool = keywordCategory, key = sourceKey(pool, src.key), submitted = sourceEntry(key);
    const expected = getFeedSourceConfig(sourceContext.current.state, pool, src.key);
    if (!categories.includes(pool) || pool === 'Google Photos' || submitted.request || expected === null) return;
    if (!reload && submitted.error) return;
    if (!reload && !sameFeedSourceConfig(expected, renderedConfig)) { setSourceEntry(key, { error: 'changed' }); return; }
    const patch = reload ? null : makePatch(expected, submitted);
    if (!reload && !patch) return;
    const request = { pool, source: src.key, valid: true, revision: submitted.revision, clearInput };
    const accept = () => sourceMounted.current && request.valid && sourceEntry(key).request === request
      && sourceContext.current.categories.includes(pool);
    const settleUnobserved = () => setSourceEdits(current => current[key]?.request !== request ? current
      : { ...current, [key]: { ...current[key], request: undefined, error: 'request' } });
    // Move only the initiating focus before native disable can discard it; receipts never move focus.
    if (document.activeElement === control) {
      const card = control.closest('[data-source]');
      (card?.querySelector('.source-parameter-editor[open] textarea, .source-parameter-editor[open] input') ?? card?.querySelector('.source-status'))?.focus({ preventScroll: true });
    }
    setSourceEntry(key, { request, receipt: undefined, observation: undefined, outcome: '', reading: reload, error: '', notice: '' });
    try {
      const observed = reload ? await actions.reloadFeedSource(pool, src.key, expected, accept)
        : await actions.updateFeedSource(pool, src.key, patch, expected, accept);
      if (!sourceMounted.current) { settleUnobserved(); return; }
      setSourceEdits(current => current[key]?.request !== request ? current
        : { ...current, [key]: { ...current[key], receipt: observed } });
    } catch {
      if (!sourceMounted.current) { settleUnobserved(); return; }
      if (sourceEntry(key).request === request) setSourceEntry(key, { request: undefined, error: 'request' });
    }
  };
  const addSourceParameters = (src, config, control) => editSource(src, config, (current, entry) => {
    const key = sourceKey(keywordCategory, src.key), values = parseFeedParameterInput(entry.text, sourceTimeRangePattern);
    const existing = current[src.param] ?? [];
    if (!values.length) { setSourceEntry(key, { notice: 'Enter one or more parameters. Input kept.' }); return null; }
    const additions = values.filter(value => !existing.some(item => sameSourceParameter(item, value)));
    if (!additions.length) { setSourceEntry(key, { notice: 'Parameters already configured. Input kept.' }); return null; }
    return { [src.param]: [...existing, ...additions] };
  }, control, { clearInput: true });

  const [policyDrafts, setPolicyDrafts] = useState({});
  const [policySaves, setPolicySaves] = useState({});
  const policyRequestsRef = useRef({});
  const [{ usable: usablePhotoCounts, stored: storedPhotoCounts }, setPoolPhotoCounts] = useState({ usable: {}, stored: {} });
  const policyDraftsRef = useRef({});
  const [localCrop, setLocalCrop] = useState(50);
  const ratingDeckPreviewContainerRef = useRef(null);
  const [ratingDeckPreviewBounds, setRatingDeckPreviewBounds] = useState(DEFAULT_TV_PREVIEW_DIMENSIONS);
  const panelStorage = getImageFeedsPanelStorage(typeof window === 'undefined' ? null : window);
  const [panelState, setPanelState] = useState(() => createImageFeedsPanelState(
    readImageFeedsPanelPreferences(panelStorage)
  ));
  const focusOriginRef = useRef(null);

  const activeGalleryPhoto = state.photosList && state.photosList[galleryIndex] ? state.photosList[galleryIndex] : null;
  const ratingDeckTvFrame = fitTvPreviewFrame(ratingDeckPreviewBounds, tvAspectRatio);
  const ratingDeckTvFrameStyle = {
    width: `${Math.round(ratingDeckTvFrame.width)}px`,
    height: `${Math.round(ratingDeckTvFrame.height)}px`
  };
  const tvFrameShellStyle = {
    ...ratingDeckTvFrameStyle,
    position: 'relative',
    borderRadius: '14px',
    overflow: 'hidden',
    backgroundColor: '#000',
    border: '1px solid rgba(255,255,255,0.2)',
    boxShadow: '0 0 0 1px rgba(255,255,255,0.06), 0 18px 36px rgba(0,0,0,0.35)'
  };

  useEffect(() => {
    if (activeGalleryPhoto) {
      const defaultP = getDefaultPhotoCropPercent(state.scaleMode);
      setLocalCrop(activeGalleryPhoto.cropPercent !== undefined ? activeGalleryPhoto.cropPercent : defaultP);
    }
  }, [activeGalleryPhoto?.url, activeGalleryPhoto?.cropPercent, state.scaleMode]);

  useEffect(() => {
    if (!ratingDeckPreviewContainerRef.current) {
      return undefined;
    }

    const updatePreviewBounds = () => {
      const rect = ratingDeckPreviewContainerRef.current.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setRatingDeckPreviewBounds({
          width: rect.width,
          height: rect.height
        });
      }
    };

    updatePreviewBounds();
    window.addEventListener('resize', updatePreviewBounds);

    return () => window.removeEventListener('resize', updatePreviewBounds);
  }, [galleryIndex, imageStatus, panelState.focused]);

  useEffect(() => {
    writeImageFeedsPanelPreferences(panelStorage, panelState);
  }, [panelState.open, panelState.order, panelStorage]);

  useEffect(() => {
    if (!panelState.focused) return undefined;

    const handleKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setPanelState(exitImageFeedsPanelFocus);
      window.requestAnimationFrame(() => focusOriginRef.current?.focus());
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [panelState.focused]);

  const activeChips = splitKeywordInput(newCategoryKeyword);
  const categoryKey = categories.join('\u0000');
  const selectedCategorySnapshot = selectedCategories?.length
    ? { playback: { selectedCategories } }
    : state;
  const googlePhotosPickerStatus = getGooglePhotosPickerStatus(isSavedEnv);

  useEffect(() => {
    let cancelled = false;
    setPoolPhotoCounts({ usable: {}, stored: {} });

    getPools()
      .then((pools) => {
        if (!cancelled) setPoolPhotoCounts({ usable: buildUsablePhotoCounts(pools), stored: buildStoredPhotoCounts(pools) });
      })
      .catch(() => {
        if (!cancelled) setPoolPhotoCounts({ usable: {}, stored: {} });
      });

    return () => {
      cancelled = true;
    };
  }, [categoryKey]);

  const poolPolicy = (category) => readPoolPolicy(state.poolPolicies, category);
  const getDraftPolicy = readPoolPolicyDraft(poolPolicy);
  const draftPolicy = (category) => getDraftPolicy(policyDrafts, category);
  const lifecycleRows = getPoolLifecycleRows(categories, draftPolicy);
  const updatePolicyDraft = (category, field, value) => {
    const nextDrafts = mergePoolPolicyDraft(poolPolicy)(policyDraftsRef.current, category, field, value);
    policyDraftsRef.current = nextDrafts;
    setPolicyDrafts(nextDrafts);
    setPolicySaves(current => ({ ...current, [category]: 'Draft — not saved' }));
  };
  const savePoolPolicy = async (category) => {
    // ponytail: serialize each pool, retaining newer edits instead of a save queue.
    if (policyRequestsRef.current[category]) return;
    const submitted = policyDraftsRef.current[category];
    if (!submitted) return;
    policyRequestsRef.current[category] = submitted;
    setPolicySaves(current => ({ ...current, [category]: 'Saving…' }));
    try {
      const confirmed = await actions.updatePoolPolicy(category, submitted);
      if (policyDraftsRef.current[category] !== submitted) return;
      const nextDrafts = { ...policyDraftsRef.current, [category]: confirmed };
      policyDraftsRef.current = nextDrafts;
      setPolicyDrafts(nextDrafts);
      setPolicySaves(current => ({ ...current, [category]: 'Saved' }));
    } catch {
      setPolicySaves(current => ({ ...current, [category]:
        'Save not confirmed. Draft kept; retry. The server may have applied it in memory.' }));
    } finally {
      delete policyRequestsRef.current[category];
      // Render the newly available retry even when a newer edit superseded the save.
      setPolicySaves(current => ({ ...current }));
    }
  };
  const handleFocusPanel = (panelId, control) => {
    focusOriginRef.current = control;
    setPanelState((state) => enterImageFeedsPanelFocus(state, panelId));
  };
  const handleExitFocus = () => {
    setPanelState(exitImageFeedsPanelFocus);
    window.requestAnimationFrame(() => focusOriginRef.current?.focus());
  };
  const handleMovePanel = (panelId, direction, control) => {
    setPanelState((state) => direction === 'earlier'
      ? moveImageFeedsPanelEarlier(state, panelId)
      : moveImageFeedsPanelLater(state, panelId));
    window.requestAnimationFrame(() => (control.disabled
      ? control.parentElement.querySelector('button:not(:disabled)') : control)?.focus());
  };
  const panelProps = { panelState, setPanelState, onFocusPanel: handleFocusPanel, onExitFocus: handleExitFocus, onMovePanel: handleMovePanel };

  const handleAddChip = (text) => {
    const clean = text.trim();
    if (!clean) return;

    const nextChips = appendUniqueKeywords(activeChips, clean);
    if (nextChips.length > activeChips.length) {
      setNewCategoryKeyword(nextChips.join(', '));
    }
  };

  const handleRemoveChip = (chipToRemove) => {
    const nextChips = activeChips.filter(c => c !== chipToRemove);
    setNewCategoryKeyword(nextChips.join(', '));
  };

  return (
    <div className="image-feeds-page">
      <PermanentGallery commentSession={commentSession} curationSession={curationSession} recoverySession={recoverySession} recoveryPending={recoveryPending} linkSession={linkSession} linkPending={linkPending}
        selectedCategories={selectedCategories}
        onPlayManual={id => actions.selectCategoriesConfirmed([`manual:${id}`], state)}
        onStopManual={id => {
          const remaining = (selectedCategories || []).filter(category => category !== `manual:${id}`);
          return actions.selectCategoriesConfirmed(remaining.length ? remaining : [categories[0] || 'Google Photos'], state);
        }}
        fallbackCategory={categories[0] || 'Google Photos'}>
      {(galleryOpen, openGalleryScope) => <>
      <details className="image-feeds-arrangement">
        <summary>Arrange panels</summary>
        <p>Move panels earlier or later below. This browser may remember panel order and open panels.</p>
      </details>
      <ImageFeedsWorkspace order={panelState.order}>
      <ImageFeedsPanel
        panelId={IMAGE_FEEDS_PANEL_IDS.CATEGORIES}
        title="Curated Scenic Categories"
        description="Choose scenic pools and manage their lifecycle policies."
        summary={`${categories.length} pools · ${selectedCategories?.length || 0} active`}
        {...panelProps}
      >
        {categorySelection.message && <p role={categorySelection.error ? 'alert' : 'status'}>{categorySelection.message}</p>}
        <div className="image-feed-category-list" aria-busy={categorySelection.pending}>
          {categories.map((cat) => {
            const isActive = isCategorySelected(selectedCategorySnapshot, cat);
            const usableImageCount = formatUsableImageCount(usablePhotoCounts[cat]);
            const accessibleUsableImageCount = formatAccessibleUsableImageCount(usablePhotoCounts[cat]);
            return (
              <div key={cat} className={`image-feed-category-card${isActive ? ' is-active' : ''}`}>
                <button
                  type="button"
                  className="image-feed-category-select"
                  aria-pressed={isActive}
                  aria-disabled={categorySelection.pending}
                  aria-label={`${cat} Feed${accessibleUsableImageCount ? `, ${accessibleUsableImageCount}` : ''}`}
                  onClick={() => handleCategoryChange(cat)}
                >
                  <span className="image-feed-category-label">
                    <span style={{ fontSize: '1.2rem' }}>
                      {cat === 'Scenic Nature' ? '⛰️' :
                       cat === 'Cosmic Space' ? '✨' :
                       cat === 'Abstract Art' ? '🎨' :
                       cat === 'Liminal Spaces' ? '🚪' :
                       cat === 'AI Creations' ? '🤖' :
                       cat === 'Google Photos' ? '📸' : '🖼️'}
                    </span>
                    <span className="image-feed-category-text">
                      <span className="image-feed-category-title">{cat} Feed</span>
                      {usableImageCount && <span className="image-feed-category-count">{usableImageCount}</span>}
                    </span>
                  </span>
                  {isActive && <Check size={18} style={{ color: 'var(--accent-color)' }} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className="image-feed-category-browse"
                  aria-label={`Browse ${cat} gallery`}
                  onClick={() => {
                    setPanelState(exitImageFeedsPanelFocus);
                    openGalleryScope(cat === 'Google Photos' ? 'google-cache' : `local:${cat}`);
                  }}
                >Browse</button>
                {cat !== 'Google Photos' && !['Scenic Nature', 'Cosmic Space', 'Abstract Art', 'Liminal Spaces', 'AI Creations'].includes(cat) && (
                  <button
                    type="button"
                    className="image-feed-category-delete"
                    onClick={() => handleDeleteCategory(cat)}
                    disabled={['pending', 'uncertain', 'checking', 'read-error'].includes(poolDeletion?.kind)}
                    title={`Delete ${cat} Pool`}
                    aria-label={`Delete ${cat} Pool`}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {poolDeletion && <div role="status">
          {({
            pending: `Deleting “${poolDeletion.name}”…`,
            reported: `Server reported “${poolDeletion.name}” deleted.`,
            uncertain: `Deletion of “${poolDeletion.name}” was not confirmed and may have completed. Check pool status before retrying.`,
            checking: `Checking “${poolDeletion.name}”…`,
            'read-error': 'Pool status could not be checked. Check again before retrying.',
            present: `“${poolDeletion.name}” is present on the server. You may choose to retry deletion. Disk storage is not verified.`,
            absent: `“${poolDeletion.name}” is absent on the server. Disk storage is not verified.`
          })[poolDeletion.kind]}
          {['uncertain', 'read-error'].includes(poolDeletion.kind) && <button type="button" onClick={handleCheckDeletedPool}>Check pool status</button>}
        </div>}

        <section className="pool-lifecycle-section" aria-labelledby="pool-lifecycle-title">
          <span id="pool-lifecycle-title" className="remote-section-title">Pool Lifecycle</span>
          <p style={{ color: 'rgba(255,255,255,0.55)', fontSize: '0.78rem', margin: '4px 0 12px' }}>
            Saving a policy does not clean up stored photos. Age rules run on later crawls; crawl size is a target, not a current limit. Existing oversized pools may stay oversized. Loved photos are protected and can exceed the target. Missing or invalid acquisition dates skip age expiry only, not size capping. At-target notices use the last pool count and a reported target; either can be stale or unavailable.
          </p>
          <div className="pool-lifecycle-grid">
          {lifecycleRows.map(({ category, policy, summary }) => {
            const reportedTarget = poolPolicy(category).maxPhotos;
            const atTarget = category !== 'Google Photos' && isPoolAtTarget(storedPhotoCounts[category], reportedTarget);
            return (
              <details className="pool-lifecycle-card" key={category}>
                <summary className="pool-lifecycle-summary-row">
                  <span className="pool-lifecycle-summary-content">
                    <span className="pool-lifecycle-summary-name" role="heading" aria-level="3">{category}</span>
                    <span className="pool-lifecycle-summary-pills" aria-label={`${category} lifecycle summary`}>
                      <span>{summary.retention}</span>
                      <span>{summary.maximum}</span>
                      <span className={policy.schedule?.enabled ? 'is-scheduled' : ''}>{summary.schedule}</span>
                      {atTarget && <span>Last count at or above reported target</span>}
                    </span>
                  </span>
                  <span className="pool-lifecycle-summary-action">
                    Configure <ChevronDown className="pool-lifecycle-chevron" size={18} aria-hidden="true" />
                  </span>
                </summary>
                <div className="pool-lifecycle-panel">
                  <p className="pool-lifecycle-help">
                    {category === 'Google Photos'
                      ? 'Google Photos applies age and size rules when syncing and in its visible feed. Current Lumina versions keep existing cache entries and files referenced by manual feeds from automatic sync cleanup; the size target can be exceeded. A retained entry may still be hidden from the Google feed. Older backends or a rollback may not provide this protection; refresh after changing versions.'
                      : 'Crawls retain up to 12 initial curated entries and loved photos. Current Lumina versions also keep local rows referenced by manual feeds from automatic cleanup; unsafe source or reference checks can stop a crawl. Size capping is published only when a crawl grows the pool; lowering this target alone does not shrink it. Older backends or a rollback may not provide reference protection; refresh after changing versions.'}
                  </p>
                  {atTarget && <p className="pool-lifecycle-help">The last pool check reported {storedPhotoCounts[category]} entries; the latest reported target is {reportedTarget}. A future crawl may find new images without adding them. Counts and targets can change; review the target and retention rules before changing them.</p>}
                  <div className="pool-lifecycle-limits">
                    <label className="pool-lifecycle-field">Age threshold
                      <span className="pool-lifecycle-input-wrap">
                        <input type="number" min="1" max="3650" value={policy.retentionDays} onChange={(event) => updatePolicyDraft(category, 'retentionDays', event.target.value)} onBlur={() => savePoolPolicy(category)} />
                        <span>days</span>
                      </span>
                    </label>
                    <label className="pool-lifecycle-field">Crawl size target
                      <span className="pool-lifecycle-input-wrap">
                        <input type="number" min="12" max="10000" value={policy.maxPhotos} onChange={(event) => updatePolicyDraft(category, 'maxPhotos', event.target.value)} onBlur={() => savePoolPolicy(category)} />
                        <span>photos</span>
                      </span>
                    </label>
                  </div>
                  <fieldset className="pool-schedule-fieldset">
                    <legend>Automatic activation</legend>
                    <p className="pool-lifecycle-help">Daily local-time scheduling takes effect after saving, independently of crawls.</p>
                    <label className="pool-schedule-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(policy.schedule?.enabled)}
                        onChange={(event) => updatePolicyDraft(category, 'schedule', { ...policy.schedule, enabled: event.target.checked })}
                        onBlur={() => savePoolPolicy(category)}
                      />
                      <span>Enable daily window</span>
                    </label>
                    <div className="pool-schedule-fields">
                      <label className="pool-lifecycle-field">From
                        <input type="time" value={policy.schedule?.start || '22:00'} onChange={(event) => updatePolicyDraft(category, 'schedule', { ...policy.schedule, start: event.target.value })} onBlur={() => savePoolPolicy(category)} />
                      </label>
                      <label className="pool-lifecycle-field">Until
                        <input type="time" value={policy.schedule?.end || '06:00'} onChange={(event) => updatePolicyDraft(category, 'schedule', { ...policy.schedule, end: event.target.value })} onBlur={() => savePoolPolicy(category)} />
                      </label>
                      <label className="pool-lifecycle-field">Priority
                        <input type="number" min="-10000" max="10000" value={policy.schedule?.priority ?? 0} onChange={(event) => updatePolicyDraft(category, 'schedule', { ...policy.schedule, priority: event.target.value })} onBlur={() => savePoolPolicy(category)} />
                      </label>
                    </div>
                  </fieldset>
                  <div className="pool-lifecycle-footer">
                    <span role="status" aria-live="polite">{policySaves[category] || 'Fields save when you leave them. Drafts stay in this editor.'}{policyRequestsRef.current[category] && policySaves[category] !== 'Saving…' ? ' Earlier save pending; save your new draft after it finishes.' : ''}</span>
                    <button type="button" className="remote-btn pool-lifecycle-save" disabled={Boolean(policyRequestsRef.current[category]) || policySaves[category] === 'Saved'} onClick={() => savePoolPolicy(category)}>Save changes</button>
                  </div>
                </div>
              </details>
            );
          })}
          </div>
        </section>

        <LocalPoolMetadataExport />

        {/* Create New Scenic Pool Form */}
        <form className="scenic-pool-create" aria-label="Create scenic pool" aria-busy={creationBusy} aria-describedby="scenic-pool-create-help"
          onSubmit={event => {
            event.preventDefault();
            if (creationBlocked) return;
            if (creationSpec.error) {
              setPoolCreation(current => ({ ...current, validation: creationSpec.error }));
              event.currentTarget.querySelector(!creationSpec.name || creationSpec.name.toLowerCase() === 'google photos' ? '#new-scenic-pool-name' : '#new-scenic-pool-keywords')?.focus();
              return;
            }
            void handleCreateCategory({ name: creationSpec.name, keywords: creationSpec.keywords });
          }}>
          <h3 className="image-feeds-form-title">Create New Scenic Pool</h3>
          <p id="scenic-pool-create-help">Keyword-driven scenic pool, not a manual image selection. Creating it starts its existing crawl; provider availability is not verified.</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <label className="image-feeds-form-label" htmlFor="new-scenic-pool-name">Pool name</label>
            <input
              id="new-scenic-pool-name"
              type="text"
              placeholder="Pool Name (e.g. Classic Art)"
              value={newCategoryName}
              onChange={(e) => setNewCategoryName(e.target.value)}
              style={{
                width: '100%',
                padding: '8px 12px',
                background: 'rgba(0,0,0,0.3)',
                border: '1px solid rgba(255,255,255,0.1)',
                borderRadius: '6px',
                color: '#fff',
                fontSize: '0.85rem',
                outline: 'none',
                boxSizing: 'border-box'
              }}
            />
            
            {/* Tag/Chip Input for Pool Keywords */}
            <label className="image-feeds-form-label" htmlFor="new-scenic-pool-keywords">Initial keywords</label>
            <div style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              background: 'rgba(0,0,0,0.3)',
              border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: '6px',
              padding: '6px 12px',
              boxSizing: 'border-box'
            }}>
              {/* Chips container */}
              {activeChips.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {activeChips.map((chip, idx) => (
                    <div
                      key={idx}
                      className="scenic-pool-chip"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        background: 'rgba(255, 255, 255, 0.08)',
                        border: '1px solid rgba(255, 255, 255, 0.12)',
                        color: '#fff',
                        padding: '2px 8px',
                        borderRadius: '12px',
                        fontSize: '0.75rem'
                      }}
                    >
                      <span>{chip}</span>
                      <button
                        type="button"
                        aria-label={`Remove keyword ${chip}`}
                        onClick={() => handleRemoveChip(chip)}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          cursor: 'pointer',
                          fontWeight: 'bold',
                          color: 'rgba(255, 255, 255, 0.5)',
                          transition: 'color 0.2s',
                          fontSize: '0.9rem',
                          lineHeight: '1'
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
              
              {/* Input field */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <textarea
                  id="new-scenic-pool-keywords"
                  aria-label="Initial pool keywords"
                  rows="2"
                  placeholder={activeChips.length === 0 ? 'Keywords (one phrase per line or comma-separated)' : 'Add more keywords...'}
                  value={keywordInput}
                  onChange={(e) => {
                    const val = e.target.value;
                    // Delimiters make pasted or typed phrases into separate chips.
                    if (/[;,\n]$/.test(val)) {
                      handleAddChip(val.slice(0, -1));
                      setKeywordInput('');
                    } else {
                      setKeywordInput(val);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddChip(keywordInput);
                      setKeywordInput('');
                    }
                  }}
                  style={{
                    flex: 1,
                    background: 'none',
                    border: 'none',
                    color: '#fff',
                    fontSize: '0.85rem',
                    outline: 'none',
                    padding: '4px 0',
                    resize: 'vertical'
                  }}
                />
                <button
                  type="button"
                  onClick={() => {
                    handleAddChip(keywordInput);
                    setKeywordInput('');
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--accent-color)',
                    cursor: 'pointer',
                    fontSize: '0.75rem',
                    fontWeight: 'bold',
                    display: 'flex',
                    alignItems: 'center',
                    padding: '4px'
                  }}
                >
                  <Plus size={14} style={{ marginRight: '2px' }} /> ADD
                </button>
              </div>
            </div>
          </div>
          {poolCreation.validation && <p className="scenic-pool-create-error" role="alert">{poolCreation.validation}</p>}
          {knownPoolName && !forDraftName && <p>A pool named “{creationSpec.name}” already exists. Choose another name; its settings have not changed.</p>}
          <button type="submit" className="remote-btn" disabled={creationBlocked}>Create Pool</button>
          <p id="scenic-pool-create-status" role="status">{creationNotice}</p>
          {creationResult && <button type="button" className="remote-btn" disabled={creationBusy} onClick={handleCheckCreatedPool}>Check pool status</button>}
          <button type="button" className="remote-btn" disabled={creationBusy} onClick={handleResetPoolCreation}>{creationResult ? 'Start another pool' : 'Clear form'}</button>
        </form>
      </ImageFeedsPanel>

      <ImageFeedsPanel
        panelId={IMAGE_FEEDS_PANEL_IDS.RATING}
        title="Independent Rating Deck"
        description={tvPreviewMetaLabel ? `📺 ${tvPreviewMetaLabel}` : undefined}
        summary={state.photosList?.length ? `${state.photosList.length} photos · card ${galleryIndex + 1}` : 'No photos in the active pool'}
        {...panelProps}
      >
        {state.photosList && state.photosList.length > 0 ? (
          (() => {
            const photo = state.photosList[galleryIndex];
            if (!photo) return null;
            
            return (
              <div className="image-feeds-rating-content" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {/* Thumbnail Preview with loading and error boundaries */}
                {imageStatus === 'loading' && (
                  <div 
                    ref={ratingDeckPreviewContainerRef}
                    className="image-feeds-rating-preview"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      aspectRatio: tvAspectRatio
                    }}
                  >
                    <div style={tvFrameShellStyle}>
                      <div style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '8px',
                        background: 'rgba(255,255,255,0.03)'
                      }}>
                        <RefreshCw size={24} className="animate-spin" style={{ color: 'var(--accent-color)', opacity: 0.8 }} />
                        <span style={{ fontSize: '0.8rem', opacity: 0.5 }}>Preloading preview...</span>
                      </div>
                      <div style={{
                        position: 'absolute',
                        inset: 0,
                        border: '1px solid rgba(255,255,255,0.12)',
                        borderRadius: '14px',
                        pointerEvents: 'none'
                      }} />
                    </div>
                  </div>
                )}

                {imageStatus === 'failed' && (
                  <div 
                    ref={ratingDeckPreviewContainerRef}
                    className="image-feeds-rating-preview"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      aspectRatio: tvAspectRatio
                    }}
                  >
                    <div style={tvFrameShellStyle}>
                      <div style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '12px',
                        gap: '6px',
                        textAlign: 'center',
                        background: 'rgba(239, 68, 68, 0.05)'
                      }}>
                        <HelpCircle size={24} style={{ color: '#ef4444' }} />
                        <span style={{ fontSize: '0.85rem', fontWeight: 600, color: '#ef4444' }}>Preview Unavailable</span>

                      </div>
                      <div style={{
                        position: 'absolute',
                        inset: 0,
                        border: '1px solid rgba(255,255,255,0.12)',
                        borderRadius: '14px',
                        pointerEvents: 'none'
                      }} />
                    </div>
                  </div>
                )}

                {imageStatus === 'failed' && <div role="status" aria-label="Rating Deck preview status">
                  <small>Preview failed here, not proof of a broken source. Skip only changes this deck. To ban playback, explicitly save score 1 below when eligible.</small>
                  <div className="photo-comment-actions">
                    <button type="button" className="remote-btn" onClick={retryImage}>Retry preview</button>
                    <button type="button" className="remote-btn" onClick={()=>setGalleryIndex(index=>(index+1)%state.photosList.length)}>Skip preview</button>
                  </div>
                </div>}

                {imageStatus === 'loaded' && (
                  <div 
                    ref={ratingDeckPreviewContainerRef}
                    className="image-feeds-rating-preview"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      aspectRatio: tvAspectRatio
                    }}
                  >
                    <div style={tvFrameShellStyle}>
                      <div
                        onMouseDown={(e) => handleDragStart(e, photo.url, false)}
                        onTouchStart={(e) => handleDragStart(e, photo.url, false)}
                        style={{
                          position: 'absolute',
                          inset: 0,
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'flex-end',
                          padding: '12px',
                          cursor: dragState.isDragging && dragState.photoUrl === photo.url ? 'grabbing' : 'ns-resize',
                          ...getGalleryPhotoPreviewStyle(photo, ratingDeckTvFrame)
                        }}
                      >
                        <span style={{ 
                          fontSize: '0.9rem', 
                          fontWeight: 600, 
                          color: '#fff',
                          textShadow: '0 2px 4px rgba(0,0,0,0.8)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          zIndex: 2,
                          pointerEvents: 'none'
                        }}>
                          {photo.title}
                        </span>
                        <span style={{ 
                          fontSize: '0.75rem', 
                          opacity: 0.8, 
                          color: '#fff',
                          textShadow: '0 1px 2px rgba(0,0,0,0.8)',
                          zIndex: 2,
                          pointerEvents: 'none'
                        }}>
                          by {photo.author} • Pool: {photo.category || 'Default'}
                        </span>
                      </div>
                      <div style={{
                        position: 'absolute',
                        inset: 0,
                        border: '1px solid rgba(255,255,255,0.12)',
                        borderRadius: '14px',
                        pointerEvents: 'none'
                      }} />
                    </div>
                  </div>
                )}

                {/* Navigation Row */}
                <div className="deck-photo-navigation">
                  <button 
                    className="remote-btn" 
                    aria-label="Previous"
                    onClick={() => setGalleryIndex((prev) => (prev - 1 + state.photosList.length) % state.photosList.length)}
                    style={{ flex: 1, padding: '8px 0', fontSize: '0.85rem' }}
                  >
                    <ChevronLeft size={16} /> Prev
                  </button>
                  <button 
                    className="remote-btn" 
                    onClick={() => { void castDeckPhoto(photo); }}
                    aria-disabled={deckCast.status === 'pending'}
                    aria-busy={deckCast.status === 'pending'}
                    style={{
                      flex: 1.2, padding: '8px 0', fontSize: '0.85rem',
                      borderColor: 'var(--accent-color)', background: 'rgba(255,255,255,0.03)',
                      opacity: deckCast.status === 'pending' ? 0.6 : 1
                    }}
                  >
                    📺 Cast to TV
                  </button>
                  <button 
                    className="remote-btn" 
                    onClick={() => setGalleryIndex((prev) => (prev + 1) % state.photosList.length)}
                    style={{ flex: 1, padding: '8px 0', fontSize: '0.85rem' }}
                  >
                    Next <ChevronRight size={16} />
                  </button>
                </div>
                {deckCastNotice && <p className="deck-cast-notice" style={{ overflowWrap: 'anywhere' }}>{deckCastNotice}</p>}

                <div className="photo-curation-controls">
                  <p className="direct-curation-context">Editing deck photo: {photo.title || 'Untitled photo'}</p>
                  {galleryOpen ? <small>Close the gallery to edit this deck photo; session drafts are kept.</small> : <PhotoCurationEditor url={photo.url} session={curationSession} compactDeck
                    refreshKey={JSON.stringify([photo.rating,photo.loved])}
                    legacyControls={<LegacyExternalCuration key={photo.url} photo={photo} actions={actions} />} />}
                </div>

                {/* Photo Crop/Zoom range slider */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                  <div className="deck-crop-heading" style={{ fontSize: '0.78rem', fontWeight: 600 }}>
                    <span style={{ opacity: 0.6 }}>Photo Crop/Zoom (Rating Deck)</span>
                    <span style={{ color: 'var(--accent-color)' }}>
                      {localCrop}%
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <span style={{ fontSize: '0.72rem', opacity: 0.5 }}>Contain</span>
                    <input
                      type="range"
                      aria-label="Photo crop/zoom (Rating Deck)"
                      min="0"
                      max={MAX_PHOTO_CROP_PERCENT}
                      value={localCrop}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10);
                        setLocalCrop(val);
                        if (deckCropTimeoutRef.current) {
                          clearTimeout(deckCropTimeoutRef.current);
                        }
                        deckCropTimeoutRef.current = setTimeout(() => {
                          deckCropTimeoutRef.current = null;
                          actions.setPhotoCrop(photo.url, val);
                        }, 30); // 30ms debounce for real-time TV zoom
                      }}
                      className="split-crop-slider deck-photo-crop"
                      style={{ flex: 1, cursor: 'pointer' }}
                    />
                    <span style={{ fontSize: '0.72rem', opacity: 0.5 }}>Zoom+</span>
                  </div>
                  <div style={{ fontSize: '0.68rem', opacity: 0.42, textAlign: 'center' }}>
                    Cover lands at {DEFAULT_COVER_CROP_PERCENT}%.
                  </div>
                </div>

                {/* Allow Side-by-Side Pairing toggle (slider) if photo is portrait */}
                {remoteOrientationCache.current[photo.url] === 'portrait' && (
                  <div className="deck-pairing-row" style={{ marginTop: '6px' }}>
                    <div>
                      <div style={{ fontSize: '0.8rem', fontWeight: 600 }}>Allow Side-by-Side Pairing</div>
                      <div style={{ fontSize: '0.7rem', opacity: 0.5 }}>Pair this portrait with another side-by-side</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      className="switch-wrapper tv-widget-switch"
                      aria-label="Allow Side-by-Side Pairing (Rating Deck)"
                      aria-checked={!photo.preventPairing}
                      onClick={() => actions.setPreventPairing(photo.url, !photo.preventPairing)}
                    >
                      <span className={`switch-slider ${!photo.preventPairing ? 'checked' : ''}`}></span>
                    </button>
                  </div>
                )}


                <div style={{ fontSize: '0.72rem', opacity: 0.4, textAlign: 'center' }}>
                  Card {galleryIndex + 1} of {state.photosList.length} (Pool: {photo.category || 'Default'})
                </div>
              </div>
            );
          })()
        ) : (
          <div style={{ opacity: 0.5, textAlign: 'center', padding: '20px' }}>
            No photos in active pool to display.
          </div>
        )}
      </ImageFeedsPanel>

      <ImageFeedsPanel
        panelId={IMAGE_FEEDS_PANEL_IDS.SOURCES}
        title="Scenic Feed Source Manager"
        description="Configure search keywords and public feeds for the selected scenic pool."
        {...panelProps}
      >
        <div className="source-setup-context">
          <label htmlFor="source-setup-pool">Scenic pool</label>
          <select id="source-setup-pool" value={categories.includes(keywordCategory) && keywordCategory !== 'Google Photos' ? keywordCategory : ''}
            onChange={event => setKeywordCategory(event.target.value)} disabled={!categories.some(cat => cat !== 'Google Photos')}>
            <option value="" disabled>Choose a scenic pool</option>
            {categories.filter(cat => cat !== 'Google Photos').map(cat => <option key={cat} value={cat}>{cat} Pool</option>)}
          </select>
          <p>Configure sources for <strong>{keywordCategory || 'a scenic pool'}</strong>. On means enabled for future crawls, not verified provider availability. This panel does not start a crawl.</p>
          <p>Browse stored images filters the pool by its recorded source field, which may be defaulted or unverified; it does not contact a provider or prove availability.</p>
          <small>Server receipts describe current runtime settings; disk storage is not verified. Drafts stay in this admin session until reload.</small>
        </div>
        {!categories.includes(keywordCategory) || keywordCategory === 'Google Photos'
          ? <p role="status">Choose a current scenic pool. Create one in Curated Scenic Categories if needed; Google Photos uses its separate Picker.</p>
          : <div className="image-feed-source-grid">
          {[
            { key: 'unsplash', name: 'Unsplash Scenic', param: 'keywords', placeholder: 'Add keyword (e.g. mountains)...' },
            { key: 'wallhaven', name: 'Wallhaven SFW', param: 'keywords', placeholder: 'Add keyword (e.g. nature)...' },
            { key: 'metmuseum', name: 'Metropolitan Museum of Art', param: 'keywords', placeholder: 'Add keyword (e.g. oil painting)...' },
            { key: 'artic', name: 'Art Institute of Chicago', param: 'keywords', placeholder: 'Add keyword (e.g. impressionism)...' },
            { key: 'reddit', name: 'Reddit Subreddits', param: 'subreddits', placeholder: 'Add subreddit (e.g. EarthPorn)...' },
            { key: 'tumblr', name: 'Tumblr Public Blogs', param: 'blogs', placeholder: 'Add blog name (e.g. nasaimages)...' },
            { key: 'tumblrTags', name: 'Tumblr Tag Search', param: 'tags', placeholder: 'Add tag (e.g. landscape)...' },
            { key: 'nasaApod', name: 'NASA APOD', param: null },
            { key: 'bing', name: 'Bing Daily Wallpaper', param: null },
            { key: 'picsum', name: 'Lorem Picsum', param: null },
            { key: 'midjourney', name: 'Midjourney & Lexica AI', param: null }
          ].map(src => {
            const config = getFeedSourceConfig(state, keywordCategory, src.key);
            const observedSource = ({tumblrTags:'tumblr_tagged',nasaApod:'nasa_apod',midjourney:'ai'})[src.key] ?? src.key;
            const key = sourceKey(keywordCategory, src.key), entry = sourceEdits[key] ?? { text: '', revision: 0 };
            const isEnabled = Boolean(config?.enabled), hasParams = src.param !== null;
            const params = hasParams ? config?.[src.param] ?? [] : [];
            const validParams = Array.isArray(params) && params.every(sourceParameterValid);
            const parameterLabels = validParams ? params.map(sourceParameterLabel) : [];
            const repeatedLabels = new Set(parameterLabels.filter((label, index) => parameterLabels.indexOf(label) !== index));
            const blocked = Boolean(entry.error || config === null), busy = Boolean(entry.request);
            const canSaveCurrent = config !== null && Object.keys(config).length > 0;
            const message = busy ? !entry.request.valid ? 'Earlier request still pending. Input kept; wait before reloading.'
              : entry.reading ? 'Reading current server settings…' : 'Updating source…'
              : entry.error === 'request' ? 'Request not confirmed. It may already have applied. Reload current settings before another change. Input kept.'
                : entry.error ? 'Settings changed while the request was pending. Reload current settings before another change. Input kept.'
                  : entry.notice || (entry.outcome === 'accepted' ? 'Server accepted request; storage not verified.'
                    : entry.outcome === 'observed' ? `Current server settings reloaded; storage not verified.${canSaveCurrent ? ' Saving current values may replace newer changes.' : ''}`
                      : hasParams ? validParams ? params.length ? 'Configured parameters below.' : `No ${src.param} yet. Add parameters below.`
                        : 'Parameter data unavailable; no replacement will be sent.' : 'No parameters required.');
            return <section key={src.key} className="image-feed-source-card" data-source={src.key}
              aria-label={`${src.name} for ${keywordCategory}`} aria-busy={busy}>
              <header className="source-card-header">
                <h3>{src.name}</h3>
                <button type="button" role="switch" aria-label={`Use ${src.name} for ${keywordCategory}`} aria-checked={isEnabled}
                  disabled={busy || blocked} className={`source-enable ${isEnabled ? 'is-enabled' : ''}`}
                  onClick={event => editSource(src, config, current => ({ enabled: !current.enabled }), event.currentTarget)}>
                  {isEnabled ? 'On' : 'Off'}
                </button>
              </header>
              <button type="button" aria-label={`Browse stored images · ${src.name} · ${keywordCategory}`}
                onClick={() => {setPanelState(exitImageFeedsPanelFocus);openGalleryScope(`local:${keywordCategory}`,observedSource);}}>Browse stored images</button>
              {src.key === 'tumblrTags' && <p className="source-availability">Requires TUMBLR_API_KEY in the server environment. Without it, recrawls skip Tumblr tag lookups safely.</p>}
              {hasParams && <details className="source-parameter-editor" open={Boolean(entry.expanded)}>
                <summary aria-label={`Edit ${src.param} · ${validParams ? params.length : 'unknown'} for ${src.name}`} onClick={event => { event.preventDefault(); setSourceEntry(key, { expanded: !sourceEntry(key).expanded }); }}>
                  Edit {src.param} · {validParams ? params.length : 'unknown'}
                </summary>
                <p className="source-parameter-heading">Configured {src.param}{validParams ? ` (${params.length})` : ' · unknown'}</p>
                {validParams && params.length > 0 && <ul className="source-parameter-list">
                  {params.map((value, index) => <li key={index}>
                    <span>{parameterLabels[index]}</span>
                    <button type="button" aria-label={`Remove ${parameterLabels[index]} from ${src.name}${repeatedLabels.has(parameterLabels[index]) ? `, item ${index + 1} of ${params.length}` : ''}`} disabled={busy || blocked}
                      onClick={event => editSource(src, config, current => ({ [src.param]: current[src.param].filter((_, i) => i !== index) }), event.currentTarget)}>Remove</button>
                  </li>)}
                </ul>}
                <form className="source-parameter-form" onSubmit={event => {
                  event.preventDefault(); if (validParams) addSourceParameters(src, config, event.currentTarget.querySelector('button[type="submit"]'));
                }}>
                  <label htmlFor={`source-${src.key}-input`}>Add {src.param}</label>
                  {src.param === 'keywords' ? <textarea id={`source-${src.key}-input`} aria-label={`Add ${src.param} for ${src.name}`} rows="2" name={src.key + '_input'}
                    placeholder={`${src.placeholder} One phrase per line or separated by commas.`} value={entry.text}
                    onChange={event => setSourceEntry(key, { text: event.target.value, revision: sourceEntry(key).revision + 1, notice: '' })} />
                    : <input id={`source-${src.key}-input`} aria-label={`Add ${src.param} for ${src.name}`} type="text" name={src.key + '_input'} placeholder={src.placeholder} value={entry.text}
                      onChange={event => setSourceEntry(key, { text: event.target.value, revision: sourceEntry(key).revision + 1, notice: '' })} />}
                  <button type="submit" aria-label={`Add ${src.param} to ${src.name}`} disabled={busy || blocked || !validParams}>Add</button>
                </form>
                {src.param === 'keywords' && <details className="source-format-help"><summary>Parameter format</summary>
                  <p>One phrase per line, comma or semicolon. Timed keywords use <code>[06:00-12:00] morning, sunrise</code>.</p>
                </details>}
              </details>}
              <p className="source-status" role="status" tabIndex={-1}>{message}</p>
              {!busy && (blocked || entry.outcome) && <button type="button" className="source-reload"
                onClick={event => editSource(src, config, null, event.currentTarget, { reload: true })}>Reload current settings</button>}
              {!busy && entry.outcome === 'observed' && canSaveCurrent && <button type="button" className="source-reload"
                onClick={event => editSource(src, config, current => ({ ...current }), event.currentTarget)}>Save current settings</button>}
            </section>;
          })}
        </div>}
      </ImageFeedsPanel>
      <ImageFeedsPanel
        panelId={IMAGE_FEEDS_PANEL_IDS.GOOGLE}
        title={GOOGLE_PHOTOS_PICKER_COPY.title}
        description={GOOGLE_PHOTOS_PICKER_COPY.eyebrow}
        summary="Optional · independent of scenic pools"
        style={{ background: 'rgba(66, 133, 244, 0.05)', borderColor: 'rgba(66, 133, 244, 0.15)' }}
        {...panelProps}
      >
          <div>
            <p style={{ fontSize: '0.85rem', lineHeight: 1.4, color: 'rgba(255,255,255,0.7)', marginBottom: '8px' }}>
              {googlePhotosPickerStatus.description}
            </p>
            <p id="google-account-identity-warning">Use the same Google account as before. Lumina cannot verify which account older Google data belongs to. If IDs overlap, selecting from a different account may associate a photo with earlier cached image bytes, private notes or manual-feed references. This warning does not prevent that.</p>
            <GooglePhotosReview socket={socket} />
            <p>To recover photos already saved in Lumina, choose photos with review above. Select photos in Google, then choose Review selected photos for recovery; this check does not add new photos. For each eligible missing image, acknowledge that the old image cannot be compared and associate its source. Then review each pending source in Gallery and choose Keep new source to attempt a download.</p>
            <p id="google-quick-import-help">Quick import requires configured manual feeds; otherwise choose photos with review above. When available, it applies the configured retention policy and may clean old cached files. Selections with existing history may require review instead.</p>
            <form method="post" action="/api/auth/google/picker" target="_blank" className="google-picker-form" onSubmit={onGoogleImportStarted}>
              <button type="submit" className="remote-btn google-picker-continue" aria-describedby="google-account-identity-warning google-quick-import-help">{GOOGLE_PHOTOS_PICKER_COPY.readyActionLabel}</button>
            </form>
            {googleImportStatus && <p role={googleImportStatus.ok ? 'status' : 'alert'}>
              Last Google sync report received in this tab; it may refer to an earlier selection. {googleImportStatus.ok
                ? 'A sync finished. Image downloads may still be in progress; check the Gallery.'
                : googleImportStatus.reviewRequired ? 'Some selections have existing history and need review. Check the Gallery before using the review flow.'
                  : 'A sync was not confirmed. Some changes may already be saved; check the Gallery and manual-feed access before retrying.'}
            </p>}
            <div className="google-picker-form">
              <button type="button" className="remote-btn google-picker-continue" onClick={onGoogleRecoveryStarted} disabled={googleRecoveryStatus?.pending} aria-describedby="google-account-identity-warning google-no-cleanup-help">Choose new photos without cleanup</button>
              <p id="google-no-cleanup-help">For new photos, this option does not apply retention or remove existing files. Photos already known to Lumina may require the reviewed flow above.</p>
              {googleRecoveryStatus?.pending && <button type="button" className="remote-btn" onClick={onGoogleRecoveryStopWaiting}>Stop waiting</button>}
            </div>
            <p>Uses saved Google authorization and opens a new tab. Finish within five minutes; choose in batches if needed.</p>
            {googleRecoveryStatus && <p role={googleRecoveryStatus.ok || googleRecoveryStatus.pending ? 'status' : 'alert'}>
              {googleRecoveryStatus.pending ? 'Waiting for Google Photos selection…' : googleRecoveryStatus.ok
                ? googleRecoveryStatus.items.length
                  ? googleRecoveryStatus.items.map(item => `${item.filename || `Unnamed item ${item.index}`} (names may repeat): ${item.localStatus === 'nonempty' ? 'local bytes present (not image-validated)' : item.localStatus === 'missing' ? 'local file missing' : 'local file unavailable'}`).join('; ')
                  : 'No image items were selected; nothing changed.'
                : googleRecoveryStatus.message}
            </p>}
            {!isSavedEnv && (
              <p style={{ fontSize: '0.75rem', lineHeight: 1.4, color: 'rgba(255,255,255,0.5)', marginBottom: '16px' }}>
                {GOOGLE_PHOTOS_PICKER_COPY.credentialNote}
              </p>
            )}
            {isSavedEnv ? (
              <div style={{ background: 'rgba(16, 185, 129, 0.15)', border: '1px solid #10b981', padding: '12px', borderRadius: '12px', color: '#10b981', textAlign: 'center', fontSize: '0.9rem' }}>
                ✓ {googlePhotosPickerStatus.heading}.
              </div>
            ) : (
              <form onSubmit={saveGoogleCredentials} noValidate className="google-picker-form" aria-busy={googleSaveStatus.phase === 'pending'}>
                <div>
                  <label htmlFor="google-picker-client-id">Client ID</label>
                  <input
                    id="google-picker-client-id" className="google-picker-input" required
                    aria-invalid={googleSaveStatus.phase === 'invalid' && !googleClientId.trim()}
                    aria-describedby="google-picker-save-status" disabled={googleSaveStatus.phase === 'pending'}
                    type="password"
                    placeholder="Enter Google Client ID"
                    value={googleClientId}
                    onChange={(e) => setGoogleClientId(e.target.value)}
                    style={{ width: '100%', padding: '10px', background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.85rem' }}
                  />
                </div>
                <div>
                  <label htmlFor="google-picker-client-secret">Client secret</label>
                  <input
                    id="google-picker-client-secret" className="google-picker-input" required
                    aria-invalid={googleSaveStatus.phase === 'invalid' && !googleClientSecret.trim()}
                    aria-describedby="google-picker-save-status" disabled={googleSaveStatus.phase === 'pending'}
                    type="password"
                    placeholder="Enter Google Client Secret"
                    value={googleClientSecret}
                    onChange={(e) => setGoogleClientSecret(e.target.value)}
                    style={{ width: '100%', padding: '10px', background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.85rem' }}
                  />
                </div>
                <p id="google-picker-save-status" role={googleSaveStatus.phase === 'invalid' || googleSaveStatus.phase === 'error' ? 'alert' : 'status'}>{googleSaveStatus.message}</p>
                <button type="submit" className="remote-btn" aria-describedby="google-account-identity-warning" disabled={googleSaveStatus.phase === 'pending' || googleSaveStatus.phase === 'redirecting'} style={{ background: '#4285f4', borderColor: '#4285f4', fontWeight: 600 }}>
                  {googleSaveStatus.phase === 'pending' ? 'Saving…' : googlePhotosPickerStatus.actionLabel}
                </button>
                {googleSaveStatus.phase === 'saved' && <a className="remote-btn google-picker-continue" href="/api/auth/google/login" aria-describedby="google-account-identity-warning">Continue to Google authorization</a>}
              </form>
            )}
          </div>
      </ImageFeedsPanel>
      </ImageFeedsWorkspace>
      </>}
      </PermanentGallery>

    </div>
  );
}

export default ImageFeedsTab;
