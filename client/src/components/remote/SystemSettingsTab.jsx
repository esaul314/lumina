import { 
  Clock, Sun, Sliders, Palette, Sparkles, Maximize, Layout, Moon, 
  CloudRain, MapPin, Trash2, RefreshCw, QrCode, Thermometer
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { patchState } from '../../api/luminaClient';
import { useBadgeSave } from '../../hooks/useBadgeSave';
import { useLayoutSave } from '../../hooks/useLayoutSave';
import { parseConsentRevision } from '../../state/consentRevision.js';
import EnvironmentSettingsTab from './EnvironmentSettingsTab';

function GeneralSettingsTab({
  fallbackAvailable,
  fallbackConsent,
  state,
  actions,
  connectionInfo,
  handleToggleWidget,
  manualCity,
  setManualCity,
  manualRegion,
  setManualRegion,
  manualCountry,
  setManualCountry,
  manualLat,
  setManualLat,
  manualLon,
  setManualLon,
  useapiToken,
  setUseapiToken,
  tumblrApiKey,
  setTumblrApiKey,
  recrawl,
  recrawlConnected,
  visionAnalysisStatus,
  setVisionAnalysisStatus,
  visionAnalysisMessage,
  useapiStatus,
  tumblrApiStatus,
  visionAnalysisCount,
  handleRecrawl,
  handleVisionAnalysis,
  handleSaveTumblrApiKey,
  handleSaveUseapiToken
}) {
  const news = state.newsSentiment;
  const usableNews = ['ready', 'unavailable'].includes(news?.status) && Number.isFinite(news?.score)
    && Number.isInteger(news?.headlinesCount) && news.headlinesCount > 0;
  const newsUnavailable = news?.status === 'unavailable' || (news?.status === 'ready' && !usableNews);
  const newsStatus = usableNews
    ? newsUnavailable ? 'News unavailable; retaining the previous usable result.' : 'Usable headline result.'
    : newsUnavailable ? 'News unavailable; no usable headline observation yet.' : 'No usable headline observation yet.';
  const checkedAt = usableNews && typeof news.observedAt === 'string' && Number.isFinite(Date.parse(news.observedAt))
    ? new Date(news.observedAt) : null;
  const [modelDraft, setModelDraft] = useState(null);
  const [fallbackModelDraft, setFallbackModelDraft] = useState(null);
  const [modelSave, setModelSave] = useState({});
  const saveModel = async (field, draft, setDraft) => {
    if (draft === null || modelSave[field] === 'pending') return;
    setModelSave(current => ({ ...current, [field]: 'pending' }));
    try {
      await actions.updateVisionConfig({ [field]: draft }, state);
      setDraft(null);
      setModelSave(current => ({ ...current, [field]: 'saved' }));
    } catch {
      setModelSave(current => ({ ...current, [field]: 'error' }));
    }
  };
  const [nightDraft, setNightDraft] = useState(null);
  const nightDraftRef = useRef(null);
  const nightPending = useRef(false);
  const [nightSave, setNightSave] = useState({ pending: false, uncertain: false });
  const saveNightPercentage = async () => {
    if (nightPending.current || nightDraftRef.current === null) return;
    const submitted = nightDraftRef.current;
    nightPending.current = true;
    setNightSave({ pending: true, uncertain: false });
    try {
      const receipt = await actions.changeNightPercentage(submitted);
      const confirmed = receipt?.nightPercentage === submitted;
      if (confirmed && nightDraftRef.current === submitted) {
        nightDraftRef.current = null;
        setNightDraft(null);
      }
      setNightSave({ pending: false, uncertain: !confirmed });
    } catch {
      setNightSave({ pending: false, uncertain: true });
    } finally {
      nightPending.current = false;
    }
  };
  const [weightDraft, setWeightDraft] = useState(null);
  const weightDraftRef = useRef(null);
  const [weightSave, setWeightSave] = useState({ pending: false, error: false, saved: false, confirmed: state.unratedPlaybackWeight ?? 10 });
  useEffect(() => {
    setWeightSave(current => ({ ...current, confirmed: state.unratedPlaybackWeight ?? 10 }));
  }, [state.unratedPlaybackWeight]);
  const saveWeight = async event => {
    event.preventDefault();
    if (weightSave.pending || weightDraftRef.current === null) return;
    const submitted = weightDraftRef.current;
    setWeightSave(current => ({ ...current, pending: true, error: false, saved: false }));
    try {
      const confirmed = await patchState({ unratedPlaybackWeight: Number(submitted) });
      if (confirmed.unratedPlaybackWeight !== Number(submitted)) throw new Error('Playback weight not confirmed');
      if (weightDraftRef.current === submitted) {
        weightDraftRef.current = null;
        setWeightDraft(null);
      }
      setWeightSave({ pending: false, error: false, saved: true, confirmed: confirmed.unratedPlaybackWeight });
    } catch {
      setWeightSave(current => ({ ...current, pending: false, error: true, saved: false }));
    }
  };
  const exclusionForm = useRef(null);
  const exclusionPending = useRef(false);
  const [exclusionSave, setExclusionSave] = useState({ pending: false, retry: null });
  const saveExclusions = async (keywords, added = null) => {
    if (exclusionPending.current) return;
    exclusionPending.current = true;
    setExclusionSave({ pending: true, retry: null });
    try {
      await actions.updateExcludedKeywords(keywords);
      // ponytail: don't erase a draft typed after a failed request.
      const input = exclusionForm.current?.elements.exKey;
      if (added && input?.value.trim() === added) input.value = '';
      setExclusionSave({ pending: false, retry: null });
    } catch {
      setExclusionSave({ pending: false, retry: { keywords, added } });
    } finally {
      exclusionPending.current = false;
    }
  };
  const layoutSave = useLayoutSave(actions, state);
  const badgeSave = useBadgeSave();
  const locationSave = useBadgeSave('weatherLocation');
  // ponytail: share the widget receipt and explicit retry boundary.
  const filterSave = useBadgeSave('blueLightFilter');
  return (
    <>
      <form className="remote-card unrated-playback-control" onSubmit={saveWeight}>
        <label htmlFor="unrated-playback-weight" className="remote-section-title">Unrated playback weight</label>
        <p id="unrated-playback-help">Effective weight for unrated photos in smart playback, not a human rating. Default10 matches previous playback; lower values favor rated photos within each pool. Stored Unrated, bans and sequential playback stay unchanged.</p>
        <div className="unrated-playback-fields">
          <select id="unrated-playback-weight" aria-describedby="unrated-playback-help" value={weightDraft ?? weightSave.confirmed}
            onChange={event => {
              weightDraftRef.current = event.target.value;
              setWeightDraft(event.target.value);
              setWeightSave(current => ({ ...current, error: false, saved: false }));
            }}>
            {Array.from({ length: 9 }, (_, index) => index + 2).map(value => <option key={value} value={value}>{value} / 10</option>)}
          </select>
          <button type="submit" className="remote-btn" disabled={weightSave.pending || weightDraft === null}>
            {weightSave.error ? 'Retry save weight' : 'Save weight'}
          </button>
        </div>
        <span role="status">{weightSave.pending ? 'Saving… Draft kept' : weightSave.error ? 'Save not confirmed. Draft kept; retry.'
          : weightDraft !== null ? 'Draft — not saved' : weightSave.saved ? 'Weight saved' : ''}</span>
      </form>
      <div className="remote-card">
        <span className="remote-section-title">TV Widgets Switchboard</span>
        <div className="widget-toggle-list">
          <div className="widget-toggle-item blue-light-control">
            <div className="toggle-info">
              <Moon size={18} aria-hidden="true" style={{ color: '#fbbf24' }} />
              <div>
                <div className="toggle-label">Blue light filter</div>
                <div className="toggle-desc">Manual warm tint on TV only; previews stay original</div>
                <span role="status">{filterSave.pending ? 'Saving…' : filterSave.retry !== null ? 'Save not confirmed' : ''}</span>
                {filterSave.retry !== null && <button type="button" onClick={() => filterSave.save(filterSave.retry)}>Retry save</button>}
              </div>
            </div>
            <button type="button" role="switch" aria-label="Blue light filter"
              aria-checked={state.widgets.blueLightFilter === true} disabled={filterSave.pending}
              className="switch-wrapper" style={{ padding: 0, border: 0, background: 'transparent', minWidth: 44, minHeight: 44 }}
              onClick={() => filterSave.save(state.widgets.blueLightFilter !== true)}>
              <span className={`switch-slider ${state.widgets.blueLightFilter === true ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Clock size={18} style={{ color: 'var(--accent-color)' }} />
              <div>
                <div className="toggle-label">Cinematic Clock</div>
                <div className="toggle-desc">Overlay current local time and date</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Cinematic Clock"
              aria-checked={Boolean(state.widgets.clock)} className="switch-wrapper tv-widget-switch"
              onClick={() => handleToggleWidget('clock', state.widgets.clock)}>
              <span className={`switch-slider ${state.widgets.clock ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Thermometer size={18} style={{ color: '#fb923c' }} />
              <div>
                <div className="toggle-label">Indoor Environment</div>
                <div className="toggle-desc">Quietly show temperature, humidity, and pressure</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Indoor Environment"
              aria-checked={Boolean(state.widgets.indoorEnvironment)} className="switch-wrapper tv-widget-switch"
              onClick={() => handleToggleWidget('indoorEnvironment', state.widgets.indoorEnvironment)}>
              <span className={`switch-slider ${state.widgets.indoorEnvironment ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Sun size={18} style={{ color: '#fbbf24' }} />
              <div>
                <div className="toggle-label">Live Weather Hub</div>
                <div className="toggle-desc">Show temperature and 3-day forecast</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Live Weather Hub"
              aria-checked={Boolean(state.widgets.weather)} className="switch-wrapper tv-widget-switch"
              onClick={() => handleToggleWidget('weather', state.widgets.weather)}>
              <span className={`switch-slider ${state.widgets.weather ? 'checked' : ''}`}></span>
            </button>
          </div>


          <div className="widget-toggle-item">
            <div className="toggle-info">
              <MapPin size={18} style={{ color: '#fbbf24' }} />
              <div>
                <div className="toggle-label">Show weather location</div>
                <div className="toggle-desc">City and region on the TV; forecasts stay enabled</div>
                {(locationSave.pending || locationSave.retry !== null) && <span role="status">{locationSave.pending
                  ? 'Saving…' : 'Save not confirmed. The server may have changed it in memory; retry sends the same value and may replace newer changes.'}</span>}
                {locationSave.retry !== null && <button type="button" className="remote-btn" style={{ minHeight: 44 }} aria-label="Retry weather location save"
                  onClick={() => locationSave.save(locationSave.retry)}>Retry save</button>}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Show weather location"
              aria-checked={state.widgets.weatherLocation !== false}
              aria-disabled={locationSave.pending}
              className="switch-wrapper tv-widget-switch"
              onClick={() => locationSave.save(state.widgets.weatherLocation === false)}
            >
              <span className={`switch-slider ${state.widgets.weatherLocation !== false ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <QrCode size={18} style={{ color: '#38bdf8' }} />
              <div>
                <div className="toggle-label">QR & IP Badge</div>
                <div className="toggle-desc">Show QR code and connection IP for remote</div>
                {(badgeSave.pending || badgeSave.retry !== null) && <span role="status">{badgeSave.pending
                  ? 'Saving…' : 'Save not confirmed. The server may have changed it in memory; retry sends the same value and may replace newer changes.'}</span>}
                {badgeSave.retry !== null && <button type="button" className="remote-btn" style={{ minHeight: 44 }} aria-label="Retry QR badge save"
                  onClick={() => badgeSave.save(badgeSave.retry)}>Retry save</button>}
              </div>
            </div>
            <button type="button" role="switch" aria-label="QR & IP Badge"
              aria-checked={Boolean(state.widgets.qrcode)} aria-disabled={badgeSave.pending}
              className="switch-wrapper tv-widget-switch"
              onClick={() => badgeSave.save(!state.widgets.qrcode)}>
              <span className={`switch-slider ${state.widgets.qrcode ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Sliders size={18} style={{ color: '#a855f7' }} />
              <div>
                <div className="toggle-label">Bokeh Particle Glow</div>
                <div className="toggle-desc">Floating glowing dust motes</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Bokeh Particle Glow"
              aria-checked={Boolean(state.widgets.particles)} className="switch-wrapper tv-widget-switch"
              onClick={() => handleToggleWidget('particles', state.widgets.particles)}>
              <span className={`switch-slider ${state.widgets.particles ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Palette size={18} style={{ color: '#ec4899' }} />
              <div>
                <div className="toggle-label">Dynamic Backlight Aura</div>
                <div className="toggle-desc">Soft colors breathing on borders</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Dynamic Backlight Aura"
              aria-checked={Boolean(state.widgets.auraglow)} className="switch-wrapper tv-widget-switch"
              onClick={() => handleToggleWidget('auraglow', state.widgets.auraglow)}>
              <span className={`switch-slider ${state.widgets.auraglow ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Sparkles size={18} style={{ color: '#eab308' }} />
              <div>
                <div className="toggle-label">Cinematic Pan & Zoom</div>
                <div className="toggle-desc">Ken Burns motion effect</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Cinematic Pan & Zoom"
              aria-checked={Boolean(state.widgets.animations)} className="switch-wrapper tv-widget-switch"
              onClick={() => handleToggleWidget('animations', state.widgets.animations)}>
              <span className={`switch-slider ${state.widgets.animations ? 'checked' : ''}`}></span>
            </button>
          </div>
        </div>
      </div>

      <div className="remote-card">
        <span className="remote-section-title general-settings-title">Display Layout & Scaling</span>
        {layoutSave.pending && <p role="status">Saving display setting…</p>}
        {layoutSave.retry && <div role="alert">
          <p>Save not confirmed. The setting may have changed in memory. Retrying may replace a newer change.</p>
          <button type="button" className="remote-btn" style={{ minHeight: 44, minWidth: 44 }} onClick={() => void layoutSave.save(layoutSave.retry.field, layoutSave.retry.value)}>Retry display save</button>
        </div>}
        <div className="widget-toggle-list">
          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Maximize size={18} style={{ color: '#3b82f6' }} />
              <div>
                <div className="toggle-label">Fit to Screen</div>
                <div className="toggle-desc">Fit full image without cropping (Contain)</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Fit to Screen"
              aria-checked={state.scaleMode === 'contain'} className="switch-wrapper tv-widget-switch"
              aria-disabled={layoutSave.pending}
              onClick={() => void layoutSave.save('scaleMode', state.scaleMode === 'contain' ? 'cover' : 'contain')}>
              <span className={`switch-slider ${state.scaleMode === 'contain' ? 'checked' : ''}`}></span>
            </button>
          </div>

          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Layout size={18} style={{ color: '#10b981' }} />
              <div>
                <div className="toggle-label">Split Portrait Display</div>
                <div className="toggle-desc">Display two portrait images side-by-side</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Split Portrait Display"
              aria-checked={Boolean(state.splitPortrait)} className="switch-wrapper tv-widget-switch"
              aria-disabled={layoutSave.pending}
              onClick={() => void layoutSave.save('splitPortrait', !state.splitPortrait)}>
              <span className={`switch-slider ${state.splitPortrait ? 'checked' : ''}`}></span>
            </button>
          </div>

          {state.splitPortrait && (
            <div style={{ marginTop: '12px', borderTop: '1px solid rgba(255,255,255,0.06)', paddingTop: '12px' }}>
              <div className="settings-range-heading" style={{ fontSize: '0.85rem', marginBottom: '6px' }}>
                <span style={{ opacity: 0.7 }}>Split Crop/Zoom Balance</span>
                <span style={{ color: 'var(--accent-color)', fontWeight: 600 }}>{layoutSave.cropDraft ?? state.splitCropPercent ?? 50}%</span>
              </div>
              <div className="settings-split-range-row">
                <span style={{ fontSize: '0.75rem', opacity: 0.5 }}>Fit (0%)</span>
                <input 
                  type="range"
                  aria-label="Split Crop/Zoom Balance"
                  min="0"
                  max="100"
                  value={layoutSave.cropDraft ?? state.splitCropPercent ?? 50}
                  onChange={e => layoutSave.setCropDraft(Number(e.target.value))}
                  style={{ flex: '1 1 6rem', cursor: 'pointer' }}
                  className="split-crop-slider settings-range"
                />
                <span style={{ fontSize: '0.75rem', opacity: 0.5 }}>Fill (100%)</span>
              </div>
              {layoutSave.cropDraft !== null && <p role="status">Draft — not saved; leaving this section discards it.</p>}
              <button type="button" className="remote-btn" style={{ minHeight: 44, minWidth: 44 }}
                aria-disabled={layoutSave.pending || layoutSave.cropDraft === null}
                onClick={() => { if (layoutSave.cropDraft !== null) void layoutSave.save('splitCropPercent', layoutSave.cropDraft); }}>
                Save crop/zoom balance
              </button>
              <div style={{ fontSize: '0.7rem', opacity: 0.4, marginTop: '4px', textAlign: 'center' }}>
                Blends side pillarboxing and top/bottom cropping when saved.
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="remote-card">
        <span className="remote-section-title general-settings-title">Environmental Smart Alignment</span>
        <div className="widget-toggle-list">
          <div className="widget-toggle-item">
            <div className="toggle-info">
              <Moon size={18} style={{ color: '#818cf8' }} />
              <div>
                <div className="toggle-label">Align with Time of Day</div>
                <div className="toggle-desc">Show dark/night pictures during evening & night</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Align with Time of Day"
              aria-checked={Boolean(state.alignTimeOfDay)} className="switch-wrapper tv-widget-switch"
              onClick={() => actions.toggleAlignTime(!state.alignTimeOfDay)}>
              <span className={`switch-slider ${state.alignTimeOfDay ? 'checked' : ''}`}></span>
            </button>
          </div>

          {state.alignTimeOfDay && (
            <div style={{ padding: '10px 14px', background: 'rgba(0, 0, 0, 0.25)', borderRadius: '12px', marginBottom: '12px', border: '1px solid rgba(255,255,255,0.05)' }}>
              <div className="settings-range-heading" style={{ fontSize: '0.8rem', marginBottom: '6px' }}>
                <span style={{ opacity: 0.6 }}>Evening/Night Photo Ratio</span>
                <span style={{ fontWeight: 600, color: 'var(--accent-color)' }}>{nightDraft ?? state.nightPercentage ?? 50}%</span>
              </div>
              <input 
                type="range"
                aria-label="Evening/Night Photo Ratio"
                min="0"
                max="100"
                step="5"
                value={nightDraft ?? state.nightPercentage ?? 50}
                onChange={(e) => {
                  const value = parseInt(e.target.value, 10);
                  nightDraftRef.current = value;
                  setNightDraft(value);
                }}
                className="settings-range"
                style={{ width: '100%', accentColor: 'var(--accent-color)', cursor: 'pointer' }}
              />
              <div style={{ fontSize: '0.7rem', opacity: 0.4, marginTop: '6px', textAlign: 'center' }}>
                Determines what % of images served at night will be dark/night-themed
              </div>
              <button type="button" className="remote-btn" style={{ minHeight: 44 }}
                disabled={nightSave.pending || nightDraft === null} onClick={saveNightPercentage}>Save night photo ratio</button>
              <span role="status">{nightSave.pending ? 'Saving… Draft kept'
                : nightSave.uncertain ? 'Save not confirmed. Draft kept; it may already have applied. Review before saving again.'
                : nightDraft !== null ? 'Draft — not saved; leaving this section discards it.' : ''}</span>
            </div>
          )}

          <div className="widget-toggle-item news-mood-toggle">
            <div className="toggle-info">
              <CloudRain size={18} style={{ color: '#60a5fa' }} />
              <div>
                <div className="toggle-label">News & Weather Mood</div>
                <div className="toggle-desc">Prefer photo moods using weather and the configured news edition</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="News & weather mood" aria-checked={Boolean(state.alignWeather)}
              className="mood-alignment-switch" onClick={() => actions.toggleAlignWeather(!state.alignWeather)}>
              <span className="switch-wrapper" aria-hidden="true"><span className={`switch-slider ${state.alignWeather ? 'checked' : ''}`}></span></span>
              <span>{state.alignWeather ? 'On' : 'Off'}</span>
            </button>
          </div>

          {state.alignWeather && (
            <div className="news-mood-details" style={{
              padding: '12px 14px', 
              background: 'rgba(0, 0, 0, 0.25)', 
              borderRadius: '12px', 
              border: '1px solid rgba(255,255,255,0.05)', 
              display: 'flex', 
              flexDirection: 'column', 
              gap: '8px',
              marginTop: '4px',
              marginBottom: '10px'
            }}>
              <section className="news-mood-signal" role="region" aria-label="Mood signal status">
              <div className="news-mood-reading"><span>Weather mood preference</span>
                <strong>{state.physicalWeather?.condition || 'Cloudy fallback'}</strong></div>
              <p className="news-mood-source">Canadian English Google News edition</p>
              <p className="news-mood-note">This edition can include stories from outside Canada; it is not a global sample.</p>
              <p className="news-mood-status" role="status">{newsStatus}</p>
              {usableNews && <p className="news-mood-result">{news.label} · score {news.score} · {news.headlinesCount} usable {news.headlinesCount === 1 ? 'headline' : 'headlines'}</p>}
              {checkedAt && <p className="news-mood-note">Last usable check: <time dateTime={news.observedAt}>{checkedAt.toLocaleString()}</time>. This is check time, not headline publication time.</p>}
              <div className="news-mood-reading"><span>Mood preference</span>
                <strong>{state.physicalWeather?.weatherMatch === 'Snowy' || state.physicalWeather?.weatherMatch === 'Rainy'
                  ? state.physicalWeather.weatherMatch : news?.weatherMatch || 'Cloudy'}</strong></div>
              <p className="news-mood-note">Matching photos are preferred when available, not guaranteed. Snow or rain takes priority; otherwise the news mood or Cloudy fallback is used.</p>
              </section>
            </div>
          )}
          <section className="vision-api-settings" aria-label="Vision API settings">
            <span className="vision-api-heading">Vision API Settings</span>
            <p>Primary API URL: {state.visionConfig?.hasApiUrl ? 'configured locally' : 'not configured'}</p>
            <p id="vision-endpoint-key-note">API URLs and keys can only be changed in local configuration; the remote cannot edit or clear them.</p>
            <div className="vision-api-fields">
              <label>Model ID
                <input className="vision-api-input" type="text" placeholder="qwen-vl"
                  value={modelDraft ?? ''}
                  disabled={modelSave.model === 'pending'}
                  onChange={(e) => setModelDraft(e.target.value)}
                  onBlur={() => saveModel('model', modelDraft, setModelDraft)} />
              </label>
              {modelSave.model === 'error' && <p role="alert">Save not confirmed; the value may be in memory. Focus and leave the field to retry.</p>}
              <p>Model: {state.visionConfig?.hasModel ? 'configured' : 'automatic'}. Enter a replacement; the current value is private.</p>
              <p>Primary key: {state.visionConfig?.hasApiKey ? 'configured' : 'not configured'}</p>
            </div>
            <p id="vision-fallback-privacy" className="vision-fallback-privacy">Fallback enabling is unavailable until a trusted consent mechanism is added. If already enabled, turn it off here; photos may otherwise be sent to the fallback provider. Fallback API URL: {typeof state.visionConfig?.hasFallbackUrl !== 'boolean' ? 'status unavailable' : state.visionConfig.hasFallbackUrl ? 'configured locally' : 'default (OpenAI)'}.</p>
            <div className="vision-api-fallback-toggle">
              <span>Allow Fallback API</span>
              <button type="button" role="switch" aria-label="Allow Fallback API" aria-describedby="vision-fallback-privacy"
                aria-checked={Boolean(state.allowOpenAiFallback)} className="switch-wrapper tv-widget-switch"
                disabled={!state.allowOpenAiFallback || !fallbackAvailable || !parseConsentRevision(state.fallbackConsentRevision) || fallbackConsent.consentChange.phase !== 'ready'}
                onClick={fallbackConsent.changeFallbackConsent}>
                <span className={`switch-slider ${state.allowOpenAiFallback ? 'checked' : ''}`}></span>
              </button>
            </div>
            <p role="status">{!fallbackAvailable && 'Unavailable until connected and settings are refreshed.'} {fallbackConsent.consentChange.phase === 'uncertain' && 'Change not confirmed; it may still apply. This switch remains locked in this tab, including after reload.'} {['pending', 'confirmed'].includes(fallbackConsent.consentChange.phase) && 'Waiting for confirmation and synchronized settings.'} {fallbackConsent.consentNotice}</p>
            {['pending', 'confirmed', 'uncertain'].includes(fallbackConsent.consentChange.phase) && <button type="button" disabled={!fallbackAvailable} onClick={fallbackConsent.revokeFallbackAndUnlock}>Turn off fallback and unlock this switch</button>}
            {fallbackConsent.consentChange.phase === 'recovering' && <p role="status">Turning off fallback…</p>}
            <p>Fallback key: {state.visionConfig?.hasFallbackApiKey ? 'configured' : 'not configured'}</p>
            {state.allowOpenAiFallback && (
              <div className="vision-api-fallback">
                <div className="vision-api-fields">
                  <label>Fallback Model
                    <input className="vision-api-input" type="text" placeholder="gpt-4o"
                      value={fallbackModelDraft ?? ''}
                      disabled={modelSave.fallbackModel === 'pending'}
                      onChange={(e) => setFallbackModelDraft(e.target.value)}
                      onBlur={() => saveModel('fallbackModel', fallbackModelDraft, setFallbackModelDraft)} />
                  </label>
                  {modelSave.fallbackModel === 'error' && <p role="alert">Save not confirmed; the value may be in memory. Focus and leave the field to retry.</p>}
                  <p>Fallback model: {state.visionConfig?.hasFallbackModel ? 'configured' : 'default'}. Enter a replacement; the current value is private.</p>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      <div className="remote-card">
        <span className="remote-section-title general-settings-title">TV Geolocation Settings</span>
        <div className="widget-toggle-list">
          <div className="widget-toggle-item">
            <div className="toggle-info">
              <MapPin size={18} style={{ color: '#22d3ee' }} />
              <div>
                <div className="toggle-label">Auto IP Geolocation</div>
                <div className="toggle-desc">Automatically detect location using IP address</div>
              </div>
            </div>
            <button type="button" role="switch" aria-label="Auto IP Geolocation"
              aria-checked={Boolean(state.autoLocation)} className="switch-wrapper tv-widget-switch"
              onClick={() => actions.toggleAutoLocation(!state.autoLocation)}>
              <span className={`switch-slider ${state.autoLocation ? 'checked' : ''}`}></span>
            </button>
          </div>

          {!state.autoLocation && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '4px', borderTop: '1px solid rgba(255, 255, 255, 0.05)', paddingTop: '12px' }}>
              <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--accent-color)', opacity: 0.9 }}>Manual Coordinates Override</span>

              <div className="manual-location-grid">
                <div>
                  <label htmlFor="manual-location-latitude" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>LATITUDE</label>
                  <input
                    type="number"
                    step="any"
                    id="manual-location-latitude" className="manual-location-input" placeholder="e.g. 45.45" aria-required="true" aria-describedby="manual-location-latitude-hint"
                    value={manualLat}
                    onChange={(e) => setManualLat(e.target.value)}

                  />
                  <span id="manual-location-latitude-hint" className="manual-location-hint">Latitude must be between -90 and 90 degrees.</span>
                </div>
                <div>
                  <label htmlFor="manual-location-longitude" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>LONGITUDE</label>
                  <input
                    type="number"
                    step="any"
                    id="manual-location-longitude" className="manual-location-input" placeholder="e.g. -73.56" aria-required="true" aria-describedby="manual-location-longitude-hint"
                    value={manualLon}
                    onChange={(e) => setManualLon(e.target.value)}

                  />
                  <span id="manual-location-longitude-hint" className="manual-location-hint">Longitude must be between -180 and 180 degrees.</span>
                </div>
              </div>

              <div>
                <label htmlFor="manual-location-city" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>CITY NAME</label>
                <input
                  type="text"
                  id="manual-location-city" className="manual-location-input" placeholder="e.g. Verdun" aria-required="true"
                  value={manualCity}
                  onChange={(e) => setManualCity(e.target.value)}

                />
              </div>

              <div className="manual-location-grid">
                <div>
                  <label htmlFor="manual-location-region" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>PROVINCE / STATE</label>
                  <input
                    type="text"
                    id="manual-location-region" className="manual-location-input" placeholder="e.g. Quebec"
                    value={manualRegion}
                    onChange={(e) => setManualRegion(e.target.value)}

                  />
                </div>
                <div>
                  <label htmlFor="manual-location-country" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>COUNTRY</label>
                  <input
                    type="text"
                    id="manual-location-country" className="manual-location-input" placeholder="e.g. Canada"
                    value={manualCountry}
                    onChange={(e) => setManualCountry(e.target.value)}

                  />
                </div>
              </div>

              <button
                type="button"
                className="remote-btn manual-location-save"
                onClick={() => {
                  const latVal = parseFloat(manualLat);
                  const lonVal = parseFloat(manualLon);
                  if (isNaN(latVal) || latVal < -90 || latVal > 90) {
                    alert('Please enter a valid Latitude between -90 and 90.');
                    return;
                  }
                  if (isNaN(lonVal) || lonVal < -180 || lonVal > 180) {
                    alert('Please enter a valid Longitude between -180 and 180.');
                    return;
                  }
                  if (!manualCity.trim()) {
                    alert('Please enter a City name.');
                    return;
                  }
                  actions.updateManualLocation({
                    lat: latVal,
                    lon: lonVal,
                    city: manualCity.trim(),
                    regionName: manualRegion.trim(),
                    country: manualCountry.trim()
                  });
                }}
                style={{ background: 'var(--accent-color)', borderColor: 'var(--accent-color)', fontWeight: 600, marginTop: '4px' }}
              >
                Update Coordinates & Refresh Weather
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="remote-card">
        <span className="remote-section-title">Slideshow Cycle Interval</span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
          {[
            { label: '15s', value: 15000 },
            { label: '1m', value: 60000 },
            { label: '2m', value: 120000 },
            { label: '5m', value: 300000 }
          ].map((opt) => {
            const isActive = (state.slideshowInterval || 120000) === opt.value;
            return (
              <button
                key={opt.value}
                onClick={() => actions.changeInterval(opt.value)}
                className="remote-btn"
                style={{
                  background: isActive ? 'var(--accent-color)' : 'rgba(255, 255, 255, 0.03)',
                  borderColor: isActive ? 'var(--accent-color)' : 'rgba(255, 255, 255, 0.08)',
                  padding: '8px 4px',
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  color: isActive ? '#fff' : 'rgba(255, 255, 255, 0.7)'
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <p style={{ fontSize: '0.75rem', color: 'rgba(255, 255, 255, 0.4)', marginTop: '8px', textAlign: 'center' }}>
          Current: {state.slideshowInterval === 15000 ? '15 seconds (Demo mode)' : `${(state.slideshowInterval || 120000) / 60000} minutes`}
        </p>
      </div>

      <div className="remote-card">
        <span className="remote-section-title">Exclusion Keywords</span>
        <p style={{ fontSize: '0.75rem', color: 'rgba(255, 255, 255, 0.4)', marginTop: '-8px', lineHeight: 1.3 }}>
          Exclude matching wallpapers globally from slideshow feeds (e.g. &quot;anime&quot;, &quot;hentai&quot;, &quot;car&quot;).
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', margin: '12px 0' }}>
          {(state.excludedKeywords || []).length === 0 ? (
            <span style={{ fontSize: '0.75rem', opacity: 0.4, fontStyle: 'italic' }}>No active exclusion filters.</span>
          ) : (
            state.excludedKeywords.map((kw, i) => (
              <span
                key={i}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: 'rgba(239, 68, 68, 0.15)',
                  border: '1px solid rgba(239, 68, 68, 0.25)',
                  color: '#f87171',
                  padding: '4px 10px',
                  borderRadius: '16px',
                  fontSize: '0.75rem',
                  fontWeight: 500
                }}
              >
                {kw}
                <button
                  type="button"
                  disabled={exclusionSave.pending}
                  aria-label={`Remove exclusion ${kw}`}
                  onClick={() => {
                    const updated = state.excludedKeywords.filter(k => k !== kw);
                    void saveExclusions(updated);
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'inherit',
                    cursor: 'pointer',
                    padding: 0,
                    display: 'flex',
                    alignItems: 'center'
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </span>
            ))
          )}
        </div>
        <form
          ref={exclusionForm}
          onSubmit={(e) => {
            e.preventDefault();
            const kw = e.currentTarget.elements.exKey.value.trim();
            const current = state.excludedKeywords || [];
            if (kw && !current.includes(kw) && !exclusionSave.pending) {
              void saveExclusions([...current, kw], kw);
            }
          }}
          style={{ display: 'flex', gap: '8px' }}
        >
          <input
            type="text"
            name="exKey"
            disabled={exclusionSave.pending}
            placeholder="Add exclusion keyword..."
            style={{
              flex: 1,
              padding: '10px',
              background: 'rgba(0,0,0,0.4)',
              border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: '8px',
              color: '#fff',
              fontSize: '0.85rem',
              outline: 'none'
            }}
          />
          <button
            type="submit"
            disabled={exclusionSave.pending}
            className="remote-btn"
            style={{
              background: 'rgba(239, 68, 68, 0.1)',
              borderColor: 'rgba(239, 68, 68, 0.2)',
              color: '#ef4444',
              fontWeight: 600,
              width: 'auto',
              padding: '0 16px'
            }}
          >
            Add
          </button>
        </form>
        {exclusionSave.pending && <p role="status">Saving exclusions…</p>}
        {exclusionSave.retry && <div role="alert">
          <p>Save not confirmed. The exclusions may have changed in memory. Retrying this list may replace newer changes.</p>
          <button type="button" className="remote-btn" style={{ minHeight: 44, minWidth: 44 }} onClick={() => void saveExclusions(exclusionSave.retry.keywords, exclusionSave.retry.added)}>
            Retry exclusion save
          </button>
        </div>}
      </div>

      <div className="remote-card">
        <span className="remote-section-title">Vision Metadata Analysis</span>
        <p style={{ fontSize: '0.75rem', color: 'rgba(255, 255, 255, 0.4)', marginTop: '-8px', lineHeight: 1.3 }}>
          Re-run the background vision tagger across the curated library to refresh night, rain, sunny, cloudy, and snowy metadata through the REST job queue.
        </p>
        {visionAnalysisStatus === 'loading' ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', padding: '12px', background: 'rgba(255,255,255,0.03)', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.08)' }}>
            <RefreshCw size={18} className="animate-spin" style={{ color: 'var(--accent-color)' }} />
            <span style={{ fontSize: '0.85rem', color: 'rgba(255,255,255,0.7)' }}>
              {visionAnalysisMessage || 'Analyzing photo metadata...'}
            </span>
          </div>
        ) : visionAnalysisStatus === 'success' ? (
          <div style={{ background: 'rgba(16, 185, 129, 0.12)', border: '1px solid #10b981', padding: '12px', borderRadius: '12px', color: '#10b981', textAlign: 'center', fontSize: '0.85rem', fontWeight: 500 }}>
            ✓ {visionAnalysisMessage || 'Vision analysis completed successfully.'} Tagged {visionAnalysisCount} photos.
          </div>
        ) : visionAnalysisStatus === 'error' ? (
          <div style={{ background: 'rgba(239, 68, 68, 0.12)', border: '1px solid #ef4444', padding: '12px', borderRadius: '12px', color: '#ef4444', textAlign: 'center', fontSize: '0.85rem', fontWeight: 500 }}>
            ✗ {visionAnalysisMessage || 'Vision analysis failed. Check the configured API endpoint.'}
          </div>
        ) : (
          <button
            onClick={async () => {
              setVisionAnalysisStatus('loading');
              await handleVisionAnalysis();
            }}
            className="remote-btn"
            style={{ background: 'rgba(34, 211, 238, 0.18)', borderColor: 'rgba(34, 211, 238, 0.35)', color: '#67e8f9', fontWeight: 600 }}
          >
            <RefreshCw size={16} /> Run Vision Analysis
          </button>
        )}
      </div>

      <section className="remote-card recrawl-feedback" aria-labelledby="recrawl-title">
        <h2 id="recrawl-title" className="remote-section-title">Database &amp; Feed Management</h2>
        <p>Request the existing background feed crawl. Enabled sources and provider availability determine its results; fresh images are not guaranteed.</p>
        <div className={`recrawl-feedback-status is-${recrawl.status}`} role="status" aria-live="polite">
          <p>{recrawl.message}</p>
          {recrawl.count !== null && <p>Reported visible images at completion: {recrawl.count}. This is not a new-image count or the current playback count.</p>}
        </div>
        <button type="button" className="remote-btn" aria-disabled={Boolean(recrawl.request)} aria-busy={Boolean(recrawl.request)}
          onClick={() => { if (!recrawl.request) void handleRecrawl(); }}>
          <RefreshCw size={16} aria-hidden="true" />
          {recrawl.request ? 'Request pending…' : recrawl.status === 'idle' ? 'Force Dynamic Feed Recrawl' : 'Request recrawl again'}
        </button>
        {!recrawlConnected && <p>Live job updates disconnected; the displayed result may be older. Reconnection receives the server’s latest job.</p>}
        <p className="recrawl-request-help">Requesting again reuses an active server job. If it has finished, it starts another crawl. No automatic retry is made.</p>
      </section>

      <div className="remote-card">
        <span className="remote-section-title">Midjourney Integration</span>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
          <span style={{ fontSize: '0.8rem', opacity: 0.6 }}>Connection Status</span>
          <span style={{ 
            fontSize: '0.75rem', 
            fontWeight: 600, 
            color: state.hasUseApiToken ? '#10b981' : '#eab308', 
            background: state.hasUseApiToken ? 'rgba(16, 185, 129, 0.1)' : 'rgba(234, 179, 8, 0.1)', 
            padding: '2px 8px', 
            borderRadius: '12px',
            border: state.hasUseApiToken ? '1px solid rgba(16, 185, 129, 0.2)' : '1px solid rgba(234, 179, 8, 0.2)'
          }}>
            {state.hasUseApiToken ? '● Connected (UseAPI)' : '● Lexica Fallback Active'}
          </span>
        </div>
        <p style={{ fontSize: '0.75rem', color: 'rgba(255, 255, 255, 0.4)', marginTop: '-4px', lineHeight: 1.3 }}>
          Lumina crawls Midjourney AI landscape creations via UseAPI.net. Saving this token writes it to Lumina&apos;s shared `.env` file.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div>
            <label htmlFor="useapi-token" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>USEAPI.NET BEARER TOKEN</label>
            <input 
              id="useapi-token" className="credential-draft-input" type="password"
              placeholder={state.hasUseApiToken ? '••••••••••••••••••••' : 'Enter UseAPI.net Token'} 
              value={useapiToken}
              onChange={(e) => setUseapiToken(e.target.value)}
              style={{ width: '100%', padding: '10px', background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.85rem', outline: 'none' }} 
            />
          </div>
          <div id="useapi-save-status" role="status" aria-live="polite" style={{ color: useapiStatus === 'error' ? '#ef4444' : '#10b981', fontSize: '0.8rem', textAlign: 'center', fontWeight: 500, position: useapiStatus === 'idle' ? 'absolute' : 'static' }}>
            {useapiStatus === 'saving' && 'Saving token…'}
            {useapiStatus === 'success' && '✓ Token saved and loaded successfully!'}
            {useapiStatus === 'success-draft' && '✓ Earlier submission confirmed. Your latest edits were not submitted.'}
            {useapiStatus === 'error' && '✗ Token save not confirmed; it may have been saved. Your current entry is kept. Retrying may replace a newer value.'}
          </div>
          <button 
            aria-disabled={useapiStatus === 'saving'}
            aria-describedby={useapiStatus === 'saving' ? 'useapi-save-status' : undefined}
            onClick={handleSaveUseapiToken}
            className="remote-btn credential-draft-save"
            style={{ background: 'rgba(255, 255, 255, 0.05)', borderColor: 'rgba(255, 255, 255, 0.1)', fontSize: '0.85rem', opacity: useapiStatus === 'saving' ? 0.6 : 1, cursor: useapiStatus === 'saving' ? 'not-allowed' : 'pointer' }}
          >
            Update Midjourney Token
          </button>
        </div>
      </div>

      <div className="remote-card">
        <span className="remote-section-title">Tumblr API Integration</span>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
          <span style={{ fontSize: '0.8rem', opacity: 0.6 }}>Connection Status</span>
          <span style={{
            fontSize: '0.75rem',
            fontWeight: 600,
            color: state.hasTumblrApiKey ? '#10b981' : '#eab308',
            background: state.hasTumblrApiKey ? 'rgba(16, 185, 129, 0.1)' : 'rgba(234, 179, 8, 0.1)',
            padding: '2px 8px',
            borderRadius: '12px',
            border: state.hasTumblrApiKey ? '1px solid rgba(16, 185, 129, 0.2)' : '1px solid rgba(234, 179, 8, 0.2)'
          }}>
            {state.hasTumblrApiKey ? '● Connected (Tumblr Tags)' : '● Blog-Only Mode'}
          </span>
        </div>
        <p style={{ fontSize: '0.75rem', color: 'rgba(255, 255, 255, 0.4)', marginTop: '-4px', lineHeight: 1.3 }}>
          Store your Tumblr API key in Lumina&apos;s shared `.env` file to enable authenticated Tumblr tag crawling.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div>
            <label htmlFor="tumblr-api-key" style={{ display: 'block', fontSize: '0.75rem', color: 'rgba(255,255,255,0.5)', marginBottom: '4px' }}>TUMBLR API KEY</label>
            <input
              id="tumblr-api-key" className="credential-draft-input" type="password"
              placeholder={state.hasTumblrApiKey ? '••••••••••••••••••••' : 'Enter Tumblr API Key'}
              value={tumblrApiKey}
              onChange={(e) => setTumblrApiKey(e.target.value)}
              style={{ width: '100%', padding: '10px', background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', color: '#fff', fontSize: '0.85rem', outline: 'none' }}
            />
          </div>
          <div id="tumblr-save-status" role="status" aria-live="polite" style={{ color: tumblrApiStatus === 'error' ? '#ef4444' : '#10b981', fontSize: '0.8rem', textAlign: 'center', fontWeight: 500, position: tumblrApiStatus === 'idle' ? 'absolute' : 'static' }}>
            {tumblrApiStatus === 'saving' && 'Saving Tumblr key…'}
            {tumblrApiStatus === 'success' && '✓ Tumblr API key saved to `.env`.'}
            {tumblrApiStatus === 'success-draft' && '✓ Earlier submission confirmed. Your latest edits were not submitted.'}
            {tumblrApiStatus === 'error' && '✗ Tumblr key save not confirmed; it may have been saved. Your current entry is kept. Retrying may replace a newer value.'}
          </div>
          <button
            aria-disabled={tumblrApiStatus === 'saving'}
            aria-describedby={tumblrApiStatus === 'saving' ? 'tumblr-save-status' : undefined}
            onClick={handleSaveTumblrApiKey}
            className="remote-btn credential-draft-save"
            style={{ background: 'rgba(255, 255, 255, 0.05)', borderColor: 'rgba(255, 255, 255, 0.1)', fontSize: '0.85rem', opacity: tumblrApiStatus === 'saving' ? 0.6 : 1, cursor: tumblrApiStatus === 'saving' ? 'not-allowed' : 'pointer' }}
          >
            Update Tumblr API Key
          </button>
        </div>
      </div>

      <div className="remote-card">
        <span className="remote-section-title">TV Connection Info</span>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '0.9rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
            <span style={{ opacity: 0.5 }}>Local IP Address</span>
            <span style={{ fontFamily: 'monospace' }}>{connectionInfo.localIps[0] || 'localhost'}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
            <span style={{ opacity: 0.5 }}>Server Sync Port</span>
            <span>{connectionInfo.port}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0' }}>
            <span style={{ opacity: 0.5 }}>Inactivity Timeout</span>
            <span>10 Minutes (600s)</span>
          </div>
        </div>
      </div>
    </>
  );
}

function SystemSettingsTab(props) {
  const [section, setSection] = useState('general');
  const sections = [
    ['general', 'General'],
    ['environment', 'Environment']
  ];

  return (
    <>
      <div className={`system-subtabs ${section === 'environment' ? 'environment-width' : ''}`} role="tablist" aria-label="System settings sections">
        {sections.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={section === value}
            className={section === value ? 'active' : ''}
            onClick={() => setSection(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {section === 'general' ? <GeneralSettingsTab {...props} /> : <EnvironmentSettingsTab {...props} />}
    </>
  );
}

export default SystemSettingsTab;
