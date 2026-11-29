import PermanentGallery from './PermanentGallery';
import PhotoRatingControl from './PhotoRatingControl';
import { Children, useState, useEffect, useRef } from 'react';
import { HelpCircle, RefreshCw, Trash2, Check, ChevronLeft, ChevronRight, ChevronDown, Plus, Focus, ArrowUp, ArrowDown } from 'lucide-react';
import { getPools } from '../../api/luminaClient.js';
import { DEFAULT_TV_PREVIEW_DIMENSIONS, fitTvPreviewFrame } from './tvPreview';
import {
  DEFAULT_COVER_CROP_PERCENT,
  MAX_PHOTO_CROP_PERCENT,
  getDefaultPhotoCropPercent
} from '../../state/photoCrop';
import { isCategorySelected } from '../../state/feedMutations';
import {
  mergePoolPolicyDraft,
  readPoolPolicy,
  readPoolPolicyDraft
} from '../../state/poolPolicyDrafts';
import {
  GOOGLE_PHOTOS_PICKER_COPY,
  getGooglePhotosPickerStatus
} from './googlePhotosPicker';
import { parseFeedParameterInput, splitKeywordInput } from '../../state/keywordInput';
import { getPoolLifecycleRows } from '../../state/poolLifecycleView';
import {
  buildUsablePhotoCounts,
  formatAccessibleUsableImageCount,
  formatUsableImageCount
} from '../../state/poolCounts.js';
import {
  createImageFeedsPanelState,
  IMAGE_FEEDS_PANEL_IDS,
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

function ImageFeedsTab({
  commentSession,
  curationSession,
  state,
  actions,
  categories,
  selectedCategories,
  handleCategoryChange,
  handleDeleteCategory,
  newCategoryName,
  setNewCategoryName,
  newCategoryKeyword,
  setNewCategoryKeyword,
  handleCreateCategory,
  galleryIndex,
  setGalleryIndex,
  imageStatus,
  setImageStatus,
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
  saveGoogleCredentials
}) {
  const [keywordInput, setKeywordInput] = useState('');
  const [policyDrafts, setPolicyDrafts] = useState({});
  const [policySaves, setPolicySaves] = useState({});
  const policyRequestsRef = useRef({});
  const [usablePhotoCounts, setUsablePhotoCounts] = useState({});
  const policyDraftsRef = useRef({});
  const [localCrop, setLocalCrop] = useState(50);
  const cropTimeoutRef = useRef(null);
  const ratingDeckPreviewContainerRef = useRef(null);
  const [ratingDeckPreviewBounds, setRatingDeckPreviewBounds] = useState(DEFAULT_TV_PREVIEW_DIMENSIONS);
  const panelStorage = typeof window === 'undefined' ? null : window.localStorage;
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
    return () => {
      if (cropTimeoutRef.current) {
        clearTimeout(cropTimeoutRef.current);
      }
    };
  }, []);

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
    setUsablePhotoCounts({});

    getPools()
      .then((pools) => {
        if (!cancelled) setUsablePhotoCounts(buildUsablePhotoCounts(pools));
      })
      .catch(() => {
        if (!cancelled) setUsablePhotoCounts({});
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

    const words = splitKeywordInput(clean);
    const uniqueNewWords = words.filter(w => !activeChips.some(existing => existing.toLowerCase() === w.toLowerCase()));

    if (uniqueNewWords.length > 0) {
      const nextChips = [...activeChips, ...uniqueNewWords];
      setNewCategoryKeyword(nextChips.join(', '));
    }
  };

  const handleRemoveChip = (chipToRemove) => {
    const nextChips = activeChips.filter(c => c !== chipToRemove);
    setNewCategoryKeyword(nextChips.join(', '));
  };

  return (
    <div className="image-feeds-page">
      <PermanentGallery commentSession={commentSession} curationSession={curationSession} />
      <details className="image-feeds-arrangement">
        <summary>Arrange panels</summary>
        <p>Move panels earlier or later below. Order and open panels are remembered on this browser.</p>
      </details>
      <ImageFeedsWorkspace order={panelState.order}>
      <ImageFeedsPanel
        panelId={IMAGE_FEEDS_PANEL_IDS.CATEGORIES}
        title="Curated Scenic Categories"
        description="Choose scenic pools and manage their lifecycle policies."
        summary={`${categories.length} pools · ${selectedCategories?.length || 0} active`}
        {...panelProps}
      >
        <div className="image-feed-category-list">
          {categories.map((cat) => {
            const isActive = isCategorySelected(selectedCategorySnapshot, cat);
            const usableImageCount = formatUsableImageCount(usablePhotoCounts[cat]);
            const accessibleUsableImageCount = formatAccessibleUsableImageCount(usablePhotoCounts[cat]);
            return (
              <div
                key={cat}
                style={{
                  background: isActive ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
                  border: `1px solid ${isActive ? 'var(--accent-color)' : 'rgba(255, 255, 255, 0.06)'}`,
                  borderRadius: '8px',
                  display: 'flex',
                  alignItems: 'center',
                  width: '100%'
                }}
              >
                <button
                  type="button"
                  className="image-feed-category-select"
                  aria-pressed={isActive}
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
                    <span style={{ fontWeight: 500 }}>{cat} Feed</span>
                    {usableImageCount && <span className="image-feed-category-count">· {usableImageCount}</span>}
                  </span>
                  {isActive && <Check size={18} style={{ color: 'var(--accent-color)' }} aria-hidden="true" />}
                </button>
                {cat !== 'Google Photos' && !['Scenic Nature', 'Cosmic Space', 'Abstract Art', 'Liminal Spaces', 'AI Creations'].includes(cat) && (
                  <button
                    type="button"
                    className="image-feed-category-delete"
                    onClick={() => handleDeleteCategory(cat)}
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

        <section className="pool-lifecycle-section" aria-labelledby="pool-lifecycle-title">
          <span id="pool-lifecycle-title" className="remote-section-title">Pool Lifecycle</span>
          <p style={{ color: 'rgba(255,255,255,0.55)', fontSize: '0.78rem', margin: '4px 0 12px' }}>
            Saving a policy does not clean up stored photos. Age rules run on later crawls; crawl size is a target, not a current limit. Existing oversized pools may stay oversized. Loved photos are protected and can exceed the target. Missing or invalid acquisition dates skip age expiry only, not size capping.
          </p>
          <div className="pool-lifecycle-grid">
          {lifecycleRows.map(({ category, policy, summary }) => {
            return (
              <details className="pool-lifecycle-card" key={category}>
                <summary className="pool-lifecycle-summary-row">
                  <span className="pool-lifecycle-summary-content">
                    <span className="pool-lifecycle-summary-name" role="heading" aria-level="3">{category}</span>
                    <span className="pool-lifecycle-summary-pills" aria-label={`${category} lifecycle summary`}>
                      <span>{summary.retention}</span>
                      <span>{summary.maximum}</span>
                      <span className={policy.schedule?.enabled ? 'is-scheduled' : ''}>{summary.schedule}</span>
                    </span>
                  </span>
                  <span className="pool-lifecycle-summary-action">
                    Configure <ChevronDown className="pool-lifecycle-chevron" size={18} aria-hidden="true" />
                  </span>
                </summary>
                <div className="pool-lifecycle-panel">
                  <p className="pool-lifecycle-help">
                    {category === 'Google Photos'
                      ? 'Google Photos also applies age and size rules when syncing, importing, or rebuilding the cached feed. Its visible feed can change after saving; this is not an immediate cache cleanup.'
                      : 'Crawls retain up to 12 initial curated entries and loved photos. Size capping is published only when a crawl grows the pool; lowering this target alone does not shrink it.'}
                  </p>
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

        {/* Create New Scenic Pool Form */}
        <div style={{
          marginTop: '16px',
          paddingTop: '16px',
          borderTop: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px'
        }}>
          <span className="image-feeds-form-title">Create New Scenic Pool</span>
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
          <button
            onClick={() => {
              if (keywordInput.trim()) {
                const clean = keywordInput.trim();
                const words = splitKeywordInput(clean);
                const uniqueNewWords = words.filter(w => !activeChips.some(existing => existing.toLowerCase() === w.toLowerCase()));
                const nextChips = [...activeChips, ...uniqueNewWords];
                const nextKeywordStr = nextChips.join(', ');
                
                const name = newCategoryName.trim();
                if (!name || nextChips.length === 0) {
                  alert('Please fill out both pool name and initial keyword(s).');
                  return;
                }
                const cleanName = name.replace(/,/g, ' ');
                if (cleanName.toLowerCase() === 'google photos') {
                  alert('Reserved name. Please choose a different name.');
                  return;
                }
                actions.addCategory(cleanName, nextKeywordStr);
                setNewCategoryName('');
                setNewCategoryKeyword('');
                setKeywordInput('');
              } else {
                handleCreateCategory();
              }
            }}
            style={{
              background: 'var(--accent-color)',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              padding: '8px 16px',
              fontSize: '0.85rem',
              fontWeight: '500',
              cursor: 'pointer',
              width: 'fit-content'
            }}
          >
            Create Pool
          </button>
        </div>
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
                        <span style={{ fontSize: '0.72rem', opacity: 0.6, lineHeight: 1.3 }}>
                          Source link is broken or restricted. Rate as 1 or use Ban & Next to skip.
                        </span>
                        
                        <div style={{ display: 'flex', gap: '8px', width: '100%', marginTop: '6px', maxWidth: '240px' }}>
                          <button 
                            className="remote-btn" 
                            onClick={() => {
                              setImageStatus('loading');
                              const img = new window.Image();
                              img.onload = () => setImageStatus('loaded');
                              img.onerror = () => setImageStatus('failed');
                              img.src = photo.url;
                            }}
                            style={{ flex: 1, padding: '4px 0', fontSize: '0.75rem', background: 'rgba(255,255,255,0.02)' }}
                          >
                            Retry
                          </button>
                          <button 
                            className="remote-btn" 
                            onClick={() => {
                              actions.ratePhoto(photo.url, 1);
                              setGalleryIndex((prev) => (prev + 1) % state.photosList.length);
                            }}
                            style={{ flex: 1.3, padding: '4px 0', fontSize: '0.75rem', borderColor: '#ef4444', color: '#ef4444', background: 'rgba(239,68,68,0.05)' }}
                          >
                            🛑 Ban & Next
                          </button>
                        </div>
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
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                  <button 
                    className="remote-btn" 
                    onClick={() => setGalleryIndex((prev) => (prev - 1 + state.photosList.length) % state.photosList.length)}
                    style={{ flex: 1, padding: '8px 0', fontSize: '0.85rem' }}
                  >
                    <ChevronLeft size={16} /> Previous
                  </button>
                  <button 
                    className="remote-btn" 
                    onClick={() => actions.setActivePhoto(photo)}
                    style={{ flex: 1.2, padding: '8px 0', fontSize: '0.85rem', borderColor: 'var(--accent-color)', background: 'rgba(255,255,255,0.03)' }}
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

                <PhotoRatingControl photo={photo} onRate={actions.ratePhoto} />

                {/* Photo Crop/Zoom range slider */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', fontWeight: 600 }}>
                    <span style={{ opacity: 0.6 }}>Photo Crop/Zoom (Rating Deck)</span>
                    <span style={{ color: 'var(--accent-color)' }}>
                      {localCrop}%
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <span style={{ fontSize: '0.72rem', opacity: 0.5 }}>Contain</span>
                    <input
                      type="range"
                      min="0"
                      max={MAX_PHOTO_CROP_PERCENT}
                      value={localCrop}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10);
                        setLocalCrop(val);
                        if (cropTimeoutRef.current) {
                          clearTimeout(cropTimeoutRef.current);
                        }
                        cropTimeoutRef.current = setTimeout(() => {
                          actions.setPhotoCrop(photo.url, val);
                        }, 30); // 30ms debounce for real-time TV zoom
                      }}
                      className="split-crop-slider"
                      style={{
                        flex: 1,
                        height: '6px',
                        borderRadius: '3px',
                        background: 'rgba(255,255,255,0.1)',
                        outline: 'none',
                        WebkitAppearance: 'none',
                        cursor: 'pointer'
                      }}
                    />
                    <span style={{ fontSize: '0.72rem', opacity: 0.5 }}>Zoom+</span>
                  </div>
                  <div style={{ fontSize: '0.68rem', opacity: 0.42, textAlign: 'center' }}>
                    Cover lands at {DEFAULT_COVER_CROP_PERCENT}%.
                  </div>
                </div>

                {/* Allow Side-by-Side Pairing toggle (slider) if photo is portrait */}
                {remoteOrientationCache.current[photo.url] === 'portrait' && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '6px' }}>
                    <div>
                      <div style={{ fontSize: '0.8rem', fontWeight: 600 }}>Allow Side-by-Side Pairing</div>
                      <div style={{ fontSize: '0.7rem', opacity: 0.5 }}>Pair this portrait with another side-by-side</div>
                    </div>
                    <button
                      type="button"
                      className="switch-wrapper"
                      aria-label={`${photo.preventPairing ? 'Allow' : 'Disallow'} side-by-side pairing`}
                      aria-pressed={!photo.preventPairing}
                      onClick={() => actions.setPreventPairing(photo.url, !photo.preventPairing)}
                      style={{
                        cursor: 'pointer',
                        padding: 0,
                        border: 0,
                        background: 'transparent'
                      }}
                    >
                      <span className={`switch-slider ${!photo.preventPairing ? 'checked' : ''}`}></span>
                    </button>
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '6px' }}>
                  <div>
                    <div style={{ fontSize: '0.8rem', fontWeight: 600 }}>Permanent Collection</div>
                    <div style={{ fontSize: '0.7rem', opacity: 0.5 }}>Loved photos will never be pruned during crawls</div>
                  </div>
                  <button
                    type="button"
                    className="switch-wrapper"
                    aria-label={`${photo.loved ? 'Remove' : 'Add'} photo ${photo.loved ? 'from' : 'to'} Permanent Collection`}
                    aria-pressed={Boolean(photo.loved)}
                    onClick={() => actions.setLoved(photo.url, !photo.loved)}
                    style={{ cursor: 'pointer', padding: 0, border: 0, background: 'transparent' }}
                  >
                    <span className={`switch-slider ${photo.loved ? 'checked' : ''}`}></span>
                  </button>
                </div>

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
        <p style={{ fontSize: '0.72rem', opacity: 0.5, lineHeight: '1.35', marginTop: '6px', marginBottom: '12px' }}>
          Configure search keywords, subreddits, Tumblr blogs, or Tumblr tags for each image source in this scenic pool.
        </p>
        
        {/* Category Dropdown Selector */}
        <div style={{ marginBottom: '12px' }}>
          <label style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>
            SELECT SCENIC POOL
          </label>
          <select
            value={keywordCategory}
            onChange={(e) => setKeywordCategory(e.target.value)}
            style={{
              width: '100%',
              padding: '10px',
              background: 'rgba(0,0,0,0.4)',
              border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: '8px',
              color: '#fff',
              fontSize: '0.85rem',
              outline: 'none'
            }}
          >
            {categories.filter(cat => cat !== 'Google Photos').map(cat => (
              <option key={cat} value={cat} style={{ background: '#1c1917', color: '#fff' }}>
                {cat} Pool
              </option>
            ))}
          </select>
        </div>

        {/* List of feed sources */}
        <div className="image-feed-source-grid">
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
            const feedConfig = (state.feedConfigs && state.feedConfigs[keywordCategory]) || {};
            const srcConfig = feedConfig[src.key] || { enabled: false };
            const isEnabled = srcConfig.enabled;
            const hasParams = src.param !== null;
            const paramsList = hasParams ? (srcConfig[src.param] || []) : [];

            return (
              <div
                key={src.key}
                style={{
                  background: 'rgba(255, 255, 255, 0.02)',
                  border: '1px solid rgba(255, 255, 255, 0.05)',
                  borderRadius: '12px',
                  padding: '12px',
                  transition: 'all 0.3s ease'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ fontWeight: 600, fontSize: '0.85rem', color: '#f5f5f7' }}>
                    {src.name}
                  </div>
                  <button
                    onClick={() => {
                      actions.updateFeedConfig(keywordCategory, src.key, { enabled: !isEnabled });
                    }}
                    style={{
                      background: isEnabled ? 'var(--accent-color)' : 'rgba(255,255,255,0.1)',
                      color: '#fff',
                      border: 'none',
                      borderRadius: '16px',
                      padding: '4px 12px',
                      fontSize: '0.72rem',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      transition: 'all 0.2s ease'
                    }}
                  >
                    {isEnabled ? 'ENABLED' : 'DISABLED'}
                  </button>
                </div>

                {src.key === 'tumblrTags' && (
                  <div style={{ marginTop: '8px', fontSize: '0.72rem', lineHeight: 1.35, color: 'rgba(255,255,255,0.45)' }}>
                    Requires `TUMBLR_API_KEY` in the Lumina server environment. Without it, recrawls skip Tumblr tag lookups safely.
                  </div>
                )}

                {isEnabled && hasParams && (
                  <div style={{ marginTop: '10px', borderTop: '1px solid rgba(255,255,255,0.05)', paddingTop: '10px' }}>
                    {/* Param pills */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                      {paramsList.map((val, idx) => (
                        <div
                          key={idx}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            padding: '4px 10px',
                            background: 'rgba(255, 255, 255, 0.05)',
                            border: '1px solid rgba(255, 255, 255, 0.08)',
                            borderRadius: '20px',
                            fontSize: '0.75rem',
                            color: 'rgba(255,255,255,0.85)'
                          }}
                        >
                          <span>
                            {typeof val === 'string'
                              ? val
                              : `[${val.timeStart}-${val.timeEnd}] ${(Array.isArray(val.keywords) ? val.keywords : [val.keywords]).join(', ')}`
                            }
                          </span>
                          <button
                            type="button"
                            aria-label={`Remove ${typeof val === 'string' ? val : 'this parameter'}`}
                            onClick={() => {
                              const nextParams = paramsList.filter((_, pIdx) => pIdx !== idx);
                              actions.updateFeedConfig(keywordCategory, src.key, { [src.param]: nextParams });
                            }}
                            style={{
                              border: 'none',
                              background: 'transparent',
                              cursor: 'pointer',
                              fontWeight: 'bold',
                              color: 'rgba(239, 68, 68, 0.8)',
                              padding: '0 2px',
                              fontSize: '0.85rem'
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                      {paramsList.length === 0 && (
                        <div style={{ fontSize: '0.75rem', color: 'rgba(255,255,255,0.4)', fontStyle: 'italic' }}>
                          No active parameters. Please add one below.
                        </div>
                      )}
                    </div>

                    {/* Inline Input to add parameter */}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const inputVal = e.target.elements[src.key + '_input'].value.trim();
                        if (!inputVal) return;

                        const timeRangeRegex = /^\[((?:[0-1]?[0-9]|2[0-3]):[0-5][0-9])-((?:[0-1]?[0-9]|2[0-3]):[0-5][0-9])\]\s+(.+)$/;
                        const newVals = parseFeedParameterInput(inputVal, timeRangeRegex);

                        // Filter out duplicates
                        const uniqueNewVals = newVals.filter(newVal => {
                          return !paramsList.some(item => {
                            if (typeof item === 'string' && typeof newVal === 'string') {
                              return item.toLowerCase() === newVal.toLowerCase();
                            }
                            if (item && typeof item === 'object' && newVal && typeof newVal === 'object') {
                              return item.timeStart === newVal.timeStart &&
                                     item.timeEnd === newVal.timeEnd &&
                                     JSON.stringify(item.keywords) === JSON.stringify(newVal.keywords);
                            }
                            return false;
                          });
                        });

                        if (uniqueNewVals.length === 0) {
                          alert('The entered parameter(s) already exist.');
                          return;
                        }

                        const nextParams = [...paramsList, ...uniqueNewVals];
                        actions.updateFeedConfig(keywordCategory, src.key, { [src.param]: nextParams });
                        e.target.reset();
                      }}
                      style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}
                    >
                      {src.param === 'keywords' ? <textarea
                        rows="2"
                        name={src.key + '_input'}
                        placeholder={`${src.placeholder} One phrase per line or separated by commas.`}
                        style={{
                          flex: 1,
                          padding: '6px 10px',
                          background: 'rgba(0,0,0,0.4)',
                          border: '1px solid rgba(255,255,255,0.1)',
                          borderRadius: '6px',
                          color: '#fff',
                          fontSize: '0.8rem',
                          outline: 'none',
                          minWidth: '150px',
                          resize: 'vertical'
                        }}
                      /> : <input
                        type="text"
                        name={src.key + '_input'}
                        placeholder={src.placeholder}
                        style={{
                          flex: 1,
                          padding: '6px 10px',
                          background: 'rgba(0,0,0,0.4)',
                          border: '1px solid rgba(255,255,255,0.1)',
                          borderRadius: '6px',
                          color: '#fff',
                          fontSize: '0.8rem',
                          outline: 'none',
                          minWidth: '150px'
                        }}
                      />}
                      <button
                        type="submit"
                        style={{
                          background: 'rgba(255,255,255,0.1)',
                          color: '#fff',
                          border: '1px solid rgba(255,255,255,0.15)',
                          borderRadius: '6px',
                          fontWeight: 600,
                          padding: '0 12px',
                          fontSize: '0.8rem',
                          cursor: 'pointer',
                          height: '31px'
                        }}
                      >
                        Add
                      </button>
                      {src.param === 'keywords' && (
                        <div style={{ width: '100%', fontSize: '0.65rem', opacity: 0.4, marginTop: '4px', lineHeight: '1.2' }}>
                          Hint: Add one phrase per line or separated by commas. Time-based keywords use <code>[06:00-12:00] morning, sunrise</code>.
                        </div>
                      )}
                    </form>
                  </div>
                )}
              </div>
            );
          })}
        </div>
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
              <form onSubmit={saveGoogleCredentials} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>CLIENT ID</label>
                  <input
                    type="password"
                    placeholder="Enter Google Client ID"
                    value={googleClientId}
                    onChange={(e) => setGoogleClientId(e.target.value)}
                    style={{ width: '100%', padding: '10px', background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.85rem' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>CLIENT SECRET</label>
                  <input
                    type="password"
                    placeholder="Enter Google Client Secret"
                    value={googleClientSecret}
                    onChange={(e) => setGoogleClientSecret(e.target.value)}
                    style={{ width: '100%', padding: '10px', background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.85rem' }}
                  />
                </div>
                <button type="submit" className="remote-btn" style={{ background: '#4285f4', borderColor: '#4285f4', fontWeight: 600 }}>
                  {googlePhotosPickerStatus.actionLabel}
                </button>
              </form>
            )}
          </div>
      </ImageFeedsPanel>
      </ImageFeedsWorkspace>

    </div>
  );
}

export default ImageFeedsTab;
