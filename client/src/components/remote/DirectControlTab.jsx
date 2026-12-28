import PhotoRatingControl from './PhotoRatingControl';
import PhotoCommentEditor from './PhotoCommentEditor';
import { ChevronLeft, ChevronRight, Eye, EyeOff } from 'lucide-react';
import {
  DEFAULT_COVER_CROP_PERCENT,
  MAX_PHOTO_CROP_PERCENT
} from '../../state/photoCrop';

function DirectControlTab({
  commentSession,
  state,
  actions,
  activePhotoOrientation,
  primaryPhoto,
  secondPhoto,
  dragState,
  activePhotoCrop,
  photoBlocked,
  photoCheckDisabled,
  checkCurrentPhoto,
  previewContainerRef,
  tvPreviewFrameStyle,
  tvPreviewMetaLabel,
  swipeStatus,
  handleTouchStart,
  handleTouchEnd,
  handleDragStart,
  getSplitPreviewStyle,
  getSinglePreviewStyle,
  handlePhotoCropChange,
  triggerPrev,
  triggerNext,
  forceScreensaverToggle,
  themes,
  handleThemeChange,
  selectedPhotoSide,
  setSelectedPhotoSide,
  selectedPhoto,
  isSplitLayoutActive
}) {
  const sideLabel = isSplitLayoutActive ? (selectedPhotoSide === 'left' ? ' (Left Photo)' : ' (Right Photo)') : '';
  const selectedContext = { expectedSelection: { revision: state.slideshowRevision,
    side: selectedPhotoSide === 'right' && isSplitLayoutActive ? 'secondary' : 'primary' }, title: selectedPhoto?.title };
  const handlePairingToggle = () => {
    if (!selectedPhoto) {
      return;
    }

    const nextPreventPairing = !selectedPhoto.preventPairing;
    actions.setPreventPairing(selectedPhoto.url, nextPreventPairing, {
      // Preserve the focused portrait as a single-image preview instead of
      // collapsing back to the other half of the split frame immediately.
      preserveActive: isSplitLayoutActive && nextPreventPairing,
      ...selectedContext
    });
  };

  return (
    <>
      <div className="remote-card">
        <span className="remote-section-title">TV Gesture Controller</span>
        {tvPreviewMetaLabel && (
          <div style={{
            fontSize: '0.72rem',
            color: 'rgba(255,255,255,0.4)',
            marginTop: '-14px',
            marginBottom: '4px',
            letterSpacing: '0.02em'
          }}>
            📺 {tvPreviewMetaLabel}
          </div>
        )}
        <div 
          ref={previewContainerRef}
          className="swipe-pad"
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          style={{
            position: 'relative',
            backgroundColor: '#06050b',
            border: primaryPhoto ? '1px solid rgba(255,255,255,0.18)' : '2px dashed rgba(255,255,255,0.1)',
            color: '#fff',
            textShadow: '0 2px 8px rgba(0,0,0,0.8)',
            overflow: 'hidden'
          }}
        >
          <p role="status" style={{ margin: 0, padding: '0 16px', textAlign: 'center', fontSize: '0.85rem' }}>
            {!primaryPhoto && 'No current photo is available in this view. Photo controls appear when one is available.'}
          </p>
          {primaryPhoto && (
            <div style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              height: '100%',
              zIndex: 0,
              display: 'flex',
              backgroundColor: '#000'
            }}>
              <div style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxSizing: 'border-box'
              }}>
                <div style={{
                  ...tvPreviewFrameStyle,
                  position: 'relative',
                  borderRadius: '14px',
                  overflow: 'hidden',
                  backgroundColor: '#000',
                  border: '1px solid rgba(255,255,255,0.2)',
                  boxShadow: '0 0 0 1px rgba(255,255,255,0.06), 0 18px 36px rgba(0,0,0,0.35)'
                }}>
                  {isSplitLayoutActive ? (
                    <div style={{ display: 'flex', width: '100%', height: '100%', gap: '6px', padding: '6px', boxSizing: 'border-box' }}>
                      <div role="button" tabIndex={0} aria-label="Select left photo"
                        onKeyDown={event => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedPhotoSide('left');
                          }
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedPhotoSide('left');
                        }}
                        onMouseDown={(e) => {
                          e.stopPropagation();
                          handleDragStart(e, primaryPhoto.url, false);
                          setSelectedPhotoSide('left');
                        }}
                        onTouchStart={(e) => {
                          e.stopPropagation();
                          handleDragStart(e, primaryPhoto.url, false);
                          setSelectedPhotoSide('left');
                        }}
                        onTouchEnd={(e) => {
                          e.stopPropagation();
                        }}
                        style={{
                          flex: 1,
                          height: '100%',
                          cursor: dragState.isDragging && !dragState.isSecond ? 'grabbing' : 'ns-resize',
                          boxSizing: 'border-box',
                          border: selectedPhotoSide === 'left' ? '2px solid var(--accent-color)' : '2px solid rgba(255,255,255,0.12)',
                          boxShadow: selectedPhotoSide === 'left' ? '0 0 10px var(--accent-color)' : 'none',
                          transition: 'border-color 0.2s, box-shadow 0.2s',
                          ...getSplitPreviewStyle(primaryPhoto.url, false)
                        }} 
                      />
                      <div role="button" tabIndex={0} aria-label="Select right photo"
                        onKeyDown={event => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedPhotoSide('right');
                          }
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedPhotoSide('right');
                        }}
                        onMouseDown={(e) => {
                          e.stopPropagation();
                          handleDragStart(e, secondPhoto.url, true);
                          setSelectedPhotoSide('right');
                        }}
                        onTouchStart={(e) => {
                          e.stopPropagation();
                          handleDragStart(e, secondPhoto.url, true);
                          setSelectedPhotoSide('right');
                        }}
                        onTouchEnd={(e) => {
                          e.stopPropagation();
                        }}
                        style={{
                          flex: 1,
                          height: '100%',
                          cursor: dragState.isDragging && dragState.isSecond ? 'grabbing' : 'ns-resize',
                          boxSizing: 'border-box',
                          border: selectedPhotoSide === 'right' ? '2px solid var(--accent-color)' : '2px solid rgba(255,255,255,0.12)',
                          boxShadow: selectedPhotoSide === 'right' ? '0 0 10px var(--accent-color)' : 'none',
                          transition: 'border-color 0.2s, box-shadow 0.2s',
                          ...getSplitPreviewStyle(secondPhoto.url, true)
                        }} 
                      />
                    </div>
                  ) : (
                    <div 
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        handleDragStart(e, primaryPhoto.url, false);
                      }}
                      onTouchStart={(e) => {
                        e.stopPropagation();
                        handleDragStart(e, primaryPhoto.url, false);
                      }}
                      onTouchEnd={(e) => {
                        e.stopPropagation();
                      }}
                      style={{
                        width: '100%',
                        height: '100%',
                        cursor: dragState.isDragging ? 'grabbing' : 'ns-resize',
                        ...getSinglePreviewStyle(primaryPhoto.url)
                      }} 
                    />
                  )}
                  <div style={{
                    position: 'absolute',
                    inset: 0,
                    border: '1px solid rgba(255,255,255,0.12)',
                    borderRadius: '14px',
                    pointerEvents: 'none'
                  }} />
                </div>
              </div>
            </div>
          )}

          {primaryPhoto && (
            <span style={{ 
              position: 'absolute',
              zIndex: 2,
              bottom: '12px',
              left: '16px',
              right: '16px',
              fontSize: '0.72rem',
              opacity: 0.85,
              textShadow: '0 1px 3px rgba(0,0,0,0.9)',
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              textAlign: 'center',
              pointerEvents: 'none'
            }}>
              {isSplitLayoutActive && selectedPhoto
                ? `FOCUS: ${selectedPhoto.title} (${selectedPhotoSide === 'left' ? 'LEFT' : 'RIGHT'})`
                : `SELECTED PHOTO: ${primaryPhoto.title}`}
            </span>
          )}
        </div>

        <div style={{
          textAlign: 'center',
          fontSize: '0.78rem',
          color: 'rgba(255, 255, 255, 0.45)',
          marginTop: '10px',
          fontWeight: 500,
          letterSpacing: '0.02em',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '6px'
        }}>
          <span>👆</span> {swipeStatus}
        </div>
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: '10px' }}>
          <button type="button" className="remote-btn" aria-disabled={photoCheckDisabled}
            style={{ opacity: photoCheckDisabled ? 0.55 : 1 }} onClick={checkCurrentPhoto}>
            Check current photo
          </button>
        </div>

        {selectedPhoto && (
          <div style={{ marginTop: '16px', padding: '0 4px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', fontWeight: 600, marginBottom: '6px' }}>
              <span style={{ opacity: 0.6 }}>
                {isSplitLayoutActive
                  ? `Zoom/Crop (${selectedPhotoSide === 'left' ? 'Left Photo' : 'Right Photo'})`
                  : 'Photo Crop/Zoom'}
              </span>
              <span style={{ color: 'var(--accent-color)' }}>{activePhotoCrop}%</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <span style={{ fontSize: '0.72rem', opacity: 0.5 }}>Contain</span>
              <input
                type="range"
                aria-label={`Photo crop/zoom${sideLabel}`}
                min="0"
                max={MAX_PHOTO_CROP_PERCENT}
                value={activePhotoCrop}
                disabled={photoBlocked}
                onChange={(e) => handlePhotoCropChange(e.target.value)}
                className="split-crop-slider direct-photo-crop"
                style={{ flex: 1 }}
              />
              <span style={{ fontSize: '0.72rem', opacity: 0.5 }}>Zoom+</span>
            </div>
            <div style={{ fontSize: '0.68rem', opacity: 0.42, marginTop: '6px', textAlign: 'center' }}>
              Cover lands at {DEFAULT_COVER_CROP_PERCENT}%.
            </div>
          </div>
        )}

        {selectedPhoto && (selectedPhotoSide === 'right' || activePhotoOrientation === 'portrait') && (
          <div style={{ marginTop: '16px', padding: '0 4px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontSize: '0.82rem', fontWeight: 600 }}>
                Allow Side-by-Side Pairing{isSplitLayoutActive ? ` (${selectedPhotoSide === 'left' ? 'Left' : 'Right'})` : ''}
              </div>
              <div style={{ fontSize: '0.72rem', opacity: 0.5 }}>Pair this portrait with another side-by-side</div>
            </div>
            <button type="button" role="switch"
              aria-label={`Allow Side-by-Side Pairing${sideLabel}`}
              aria-checked={!selectedPhoto.preventPairing}
              className="switch-wrapper tv-widget-switch"
              disabled={photoBlocked}
              onClick={handlePairingToggle}>
              <span className={`switch-slider ${!selectedPhoto.preventPairing ? 'checked' : ''}`}></span>
            </button>
          </div>
        )}

        {selectedPhoto?.url && (
          <div className="photo-curation-controls">
            <p className="direct-curation-context">
              Editing {isSplitLayoutActive ? (selectedPhotoSide === 'left' ? 'selected left photo' : 'selected right photo') : 'selected photo'}:
              {' '}{selectedPhoto.title || 'Untitled photo'}
            </p>
            <p className="direct-transition-hint">The TV may still show the previous image while this selection loads.</p>
            <PhotoRatingControl photo={selectedPhoto} disabled={photoBlocked}
              onRate={(url, rating) => actions.ratePhoto(url, rating, selectedContext)} sideLabel={sideLabel} />
            <p id="direct-permanent-help" className="direct-curation-context">
              A rating alone does not prevent routine cleanup. Photos saved as Permanent are protected from age and size limits.
            </p>
            <div className="direct-permanent-control">
              <span>Permanent collection</span>
              <button type="button" className="remote-btn" role="switch"
                aria-label={`Permanent collection${sideLabel}`}
                aria-describedby="direct-permanent-help"
                aria-checked={Boolean(selectedPhoto.loved)}
                disabled={photoBlocked}
                onClick={() => actions.setLoved(selectedPhoto.url, !selectedPhoto.loved, selectedContext)}>
                {selectedPhoto.loved ? 'Included' : 'Not included'}
              </button>
            </div>
            <PhotoCommentEditor url={selectedPhoto.url} session={commentSession} paused={photoBlocked} />
          </div>
        )}

        <div className="manual-controls-row">
          <button className="remote-btn" onClick={triggerPrev}>
            <ChevronLeft size={18} /> Prev
          </button>
          <button 
            className="remote-btn" 
            onClick={forceScreensaverToggle}
            style={{ 
              background: state.screensaverActive ? 'rgba(239, 68, 68, 0.25)' : 'rgba(16, 185, 129, 0.25)',
              borderColor: state.screensaverActive ? '#ef4444' : '#10b981'
            }}
          >
            {state.screensaverActive ? <EyeOff size={16} /> : <Eye size={16} />}
            {state.screensaverActive ? 'STOP SCENIC' : 'START SCENIC'}
          </button>
          <button className="remote-btn" onClick={triggerNext}>
            Next <ChevronRight size={18} />
          </button>
        </div>
      </div>

      <div className="remote-card">
        <details style={{ width: '100%' }}>
          <summary 
            className="remote-section-title mood-summary"
            style={{ margin: 0 }}
          >
            <span>TV Mood Aesthetics</span>
            <span style={{ fontSize: '0.82rem', opacity: 0.5, fontWeight: 'normal', textTransform: 'none', letterSpacing: 'normal' }}>
              ({state.theme || 'Zen Retreat'}) ▾
            </span>
          </summary>
          <div className="theme-selector-grid" style={{ marginTop: '16px' }}>
            {themes.map(t => {
              const isActive = (state.theme || 'Zen Retreat') === t;
              return (
                <button type="button"
                  key={t}
                  className={`mood-chip ${isActive ? 'active' : ''}`}
                  aria-pressed={isActive}
                  onClick={() => handleThemeChange(t)}
                >
                  <div className="mood-icon" aria-hidden="true">
                    {t === 'Zen Retreat' && '🌿'}
                    {t === 'Cosmic Night' && '🪐'}
                    {t === 'Art Museum' && '🏛️'}
                    {t === 'Cyberpunk Rain' && '🌧️'}
                  </div>
                  <span>{t}</span>
                </button>
              );
            })}
          </div>
        </details>
      </div>
    </>
  );
}

export default DirectControlTab;
