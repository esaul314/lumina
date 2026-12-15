import { unsynchronizedQuickSettings } from '../state/quickSettingSave.js';
import { useBadgeSave } from '../hooks/useBadgeSave';
import { useLayoutSave } from '../hooks/useLayoutSave';
import { useQuickSettingSave } from '../hooks/useQuickSettingSave';
import { useLuminaActions } from '../hooks/useLuminaActions';
import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Sun, Cloud, CloudRain, CloudSnow, MapPin, Settings, X, Check, RefreshCw, Droplets } from 'lucide-react';
import { postJson, readJson } from '../api/jsonClient.js';
import { parseConsentRevision } from '../state/consentRevision.js';
import { patchState, selectCategories, setScreensaverActive as requestScreensaverState } from '../api/luminaClient';
import {
  isCategorySelected,
  serializeCategorySelection,
  toggleCategorySelection
} from '../state/feedMutations';
import {
  findPhotoByUrl,
  getCurrentFrame,
  getFramePhoto,
  getPhotoCropState,
  isSplitFrameActive
} from '../state/frameSelectors';
import { toCssImageUrl } from '../state/cssImage.js';
import { formatClockParts } from '../state/clock.js';
import { convertPressure, convertTemperature, projectIndoorSparkline, updateIndoorEnvironment, matchIndoorHistoryLocation, clearIndoorHistory, formatEnvironmentMetric, projectForecastDays } from '../state/environmentHistory.js';
import { isEscapeKey, isScreensaverDismissalActivity } from '../state/screensaverActivity.js';
import { decideMediaFailure } from '../state/mediaRecovery.js';
import { getPhotoSlideTitle, projectSplitSlideTitles } from '../state/photoTitles.js';

/**
 * 🖼️ loadImageMeta
 * Browser image loader: decode a loaded image before presenting its dimensions.
 * Always binds event handlers before setting src to ensure cached loads are handled correctly.
 */
const loadImageMeta = (url, timeoutMs = 8000) => new Promise((resolve, reject) => {
  const img = new window.Image();
  let timer = null;

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    img.onload = null;
    img.onerror = null;
  };

  timer = setTimeout(() => {
    cleanup();
    reject(new Error(`Image load timed out after ${timeoutMs}ms.`));
  }, timeoutMs);

  img.onload = async () => {
    if (img.naturalWidth === 0 || img.naturalHeight === 0) {
      cleanup();
      reject(new Error('Image loaded with zero dimensions.'));
      return;
    }
    try {
      // ponytail: present only after the browser has decoded the loaded image.
      await img.decode();
      cleanup();
      resolve({
        url,
        w: img.naturalWidth,
        h: img.naturalHeight,
        orientation: img.naturalHeight > img.naturalWidth ? 'portrait' : 'landscape'
      });
    } catch {
      cleanup();
      reject(new Error('Failed to decode image.'));
    }
  };

  img.onerror = () => {
    cleanup();
    reject(new Error('Failed to load image.'));
  };

  img.src = url;
});

function IndoorSparkline({ chart }) {
  return <figure className="indoor-sparkline" role="img" aria-label={chart.summary}>
    <svg viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
      {chart.series.map(series => <g key={series.key} className={series.key}>
        {series.path && <path d={series.path} vectorEffect="non-scaling-stroke" />}
        {series.singletons.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r="1.5" vectorEffect="non-scaling-stroke" />)}
      </g>)}
    </svg>
  </figure>;
}

function Dashboard({ state, socket, setClientState, connectionInfo, fallbackAvailable = false, fallbackConsent, allowScreensaverDismissal = false, photoPending = false, photoRequestPending = false }) {
  const { consentChange, consentNotice, changeFallbackConsent, revokeFallbackAndUnlock } = fallbackConsent;
  const [currentTime, setCurrentTime] = useState(new Date());
  const [weather, setWeather] = useState(null);
  const [environment, setEnvironment] = useState(/** @type {import('../state/environmentHistory.js').EnvironmentStatusSnapshot|null} */ (null));
  const [activeSlides, setActiveSlides] = useState([]);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const badgeSave = useBadgeSave();
  const locationSave = useBadgeSave('weatherLocation');
  const actions = useLuminaActions(setClientState, socket, undefined, state);
  const layoutSave = useLayoutSave(actions, state);
  const quickSettingSave = useQuickSettingSave(state);
  const quickSettingLabels = { theme: 'theme', slideshowInterval: 'slideshow speed', alignTimeOfDay: 'time alignment', alignWeather: 'weather alignment', nightPercentage: 'night photo ratio' };
  const [nightDraft, setNightDraft] = useState(null);
  useEffect(() => { if (!isSettingsOpen || !state.alignTimeOfDay) setNightDraft(null); }, [isSettingsOpen, state.alignTimeOfDay]);
  const [showCursor, setShowCursor] = useState(true);
  const settingsTriggerRef = useRef(null);
  const cursorTimeoutRef = useRef(null);


  const dismissalPendingRef = useRef(false);
  const particleCanvasRef = useRef(null);
  const mountTimeRef = useRef(Date.now());
  const lastMousePosRef = useRef({ x: -1, y: -1 });
  const imageOrientationCache = useRef({}); // { [url]: 'portrait' | 'landscape' }
  const imageDimensionsCache = useRef({}); // { [url]: { w, h } }
  const [dimensions, setDimensions] = useState({ width: window.innerWidth, height: window.innerHeight });
  const currentFrame = getCurrentFrame(state);
  const primaryPhoto = getFramePhoto(state, 'primary');
  const secondaryPhoto = getFramePhoto(state, 'secondary');
  const displayedSlide = activeSlides.find(slide => slide.active);
  const displayedPrimaryUrl = displayedSlide?.url;
  // Index the current public playback list once per snapshot. A selected URL
  // may be duplicated, but a held old image must be uniquely identifiable.
  const playbackEligibility = useMemo(() => {
    const index = new Map();
    for (const photo of Array.isArray(state.photosList) ? state.photosList : []) {
      if (!photo?.url) continue;
      const previous = index.get(photo.url) || { count: 0, eligible: true };
      index.set(photo.url, { count: previous.count + 1, eligible: previous.eligible &&
        photo.rating !== 1 && !photo.isBroken });
    }
    return index;
  }, [state.photosList]);
  const eligible = (urls, requireUnique = false) => urls.every(url => {
    const entry = playbackEligibility.get(url);
    return entry?.eligible && (!requireUnique || entry.count === 1);
  });
  const displayedEligible = !!displayedSlide && eligible(displayedSlide.isSplit
    ? [displayedSlide.url, displayedSlide.url2] : [displayedSlide.url], true);
  const selectedEligible = !!primaryPhoto && eligible(isSplitFrameActive(state)
    ? [primaryPhoto.url, secondaryPhoto?.url] : [primaryPhoto.url]);
  const latestFrame = useRef(null);
  latestFrame.current = { primaryPhoto, secondaryPhoto, state, playbackEligibility };
  const [mediaRetry, setMediaRetry] = useState(0);
  const observedRevision = useRef(state.slideshowRevision);
  const clockParts = formatClockParts(currentTime);
  const indoorSparkline = projectIndoorSparkline(environment, weather, currentTime.getTime());
  const environmentReceipts = useRef({ generation: 0, request: 0, settled: 0, enabled: Boolean(state.widgets.weather && state.widgets.indoorEnvironment), location: null });
  const forecastDays = projectForecastDays(weather?.daily);
  const indoorPressure = convertPressure(environment?.indoor?.pressureRelativeHpa, environment?.units?.pressure);

  useEffect(() => {
    const handleResize = () => {
      setDimensions({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useLayoutEffect(() => {
    const owner = environmentReceipts.current;
    const enabled = Boolean(state.widgets.weather && state.widgets.indoorEnvironment);
    const location = weather?.location ? JSON.stringify([weather.location.lat, weather.location.lon]) : null;
    if (enabled !== owner.enabled || owner.location !== null && location !== owner.location) {
      owner.generation++;
      setEnvironment(clearIndoorHistory);
    }
    owner.enabled = enabled;
    owner.location = location;
  }, [state.widgets.weather, state.widgets.indoorEnvironment, weather?.location?.lat, weather?.location?.lon]);

  useEffect(() => {
    let cancelled = false;
    // Commit the response and its clock together: a valid subsecond observation
    // must not look future-dated until the next existing display-clock tick.
    const receive = (data, generation, request, enabled) => {
      const owner = environmentReceipts.current;
      if (cancelled || !enabled || !owner.enabled || generation !== owner.generation || request < owner.settled) return;
      owner.settled = request;
      const now = Date.now();
      setCurrentTime(new Date(now));
      setEnvironment(current => updateIndoorEnvironment(current, data, now));
    };
    const fetchEnvironment = async () => {
      const { generation, enabled } = environmentReceipts.current;
      const request = ++environmentReceipts.current.request;
      try {
        const data = await readJson('/api/environment');
        receive(data, generation, request, enabled);
      } catch (error) {
        console.error('Failed to load indoor environment data', error);
        receive(null, generation, request, enabled);
      }
    };
    fetchEnvironment();
    const environmentTimer = setInterval(fetchEnvironment, 60000);
    return () => {
      cancelled = true;
      clearInterval(environmentTimer);
    };
  }, []);

  useEffect(() => {
    if (!socket) {
      return;
    }

    socket.emit('report-tv-viewport', {
      width: dimensions.width,
      height: dimensions.height
    });
  }, [socket, dimensions.width, dimensions.height]);

  // Weather code to text & icon mapper
  const getWeatherInfo = (code) => {
    if (code === 0) return { text: 'Clear Sky', icon: <Sun className="weather-icon-sun" style={{ color: '#fbbf24' }} /> };
    if ([1, 2, 3].includes(code)) return { text: 'Partly Cloudy', icon: <Cloud style={{ color: '#cbd5e1' }} /> };
    if ([45, 48].includes(code)) return { text: 'Foggy Mist', icon: <Cloud style={{ color: '#94a3b8' }} /> };
    if ([51, 53, 55, 61, 63, 65, 80, 81, 82].includes(code)) return { text: 'Rainy Showers', icon: <CloudRain style={{ color: '#60a5fa' }} /> };
    if ([71, 73, 75, 77, 85, 86].includes(code)) return { text: 'Gentle Snow', icon: <CloudSnow style={{ color: '#e2e8f0' }} /> };
    return { text: 'Atmospheric', icon: <Cloud style={{ color: '#cbd5e1' }} /> };
  };

  // 1. Clock Sync
  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // 2. Weather Fetch
  const fetchWeather = async () => {
    try {
      const data = await readJson('/api/weather');
      if (data && !data.error) {
        setWeather(data);
        setEnvironment(current => matchIndoorHistoryLocation(current, data));
      }
    } catch (e) {
      console.error('Failed to load weather data', e);
    }
  };

  useEffect(() => {
    fetchWeather();
    // Refresh weather every 30 minutes
    const weatherTimer = setInterval(fetchWeather, 1800000);
    return () => clearInterval(weatherTimer);
  }, []);

  // A lost untagged snapshot gets one recovery via the existing connect snapshot.
  useEffect(() => {
    if (!photoPending || photoRequestPending) return;
    const timer = setTimeout(() => {
      if (socket.connected) { socket.disconnect(); socket.connect(); }
    }, 1000);
    return () => clearTimeout(timer);
  }, [photoPending, photoRequestPending, socket]);

  // The server checks for empty playback and selects from its current feed.
  useEffect(() => {
    let cancelled = false;
    if (!photoPending && !primaryPhoto?.url) {
      void postJson('/api/photos/bootstrap', {}).catch(error => {
        if (!cancelled) console.error('Failed to bootstrap photos', error);
      });
    }
    return () => { cancelled = true; };
  }, [state.currentCategory, primaryPhoto?.url, photoPending]);

  // Each newly displayed primary gets a full interval, independent of load time.
  // Scalar dependencies keep metadata and secondary-only updates from resetting it.
  useEffect(() => {
    // Do not advance while a hint or an older visible frame remains unresolved.
    // ponytail: an eligible last frame also owns the timer after a failed load.
    const currentShown = selectedEligible && displayedPrimaryUrl &&
      (displayedPrimaryUrl === primaryPhoto?.url || displayedEligible) &&
      !displayedSlide?.primaryPending && !displayedSlide?.nextPending;
    const invalidSelection = !displayedPrimaryUrl && !!primaryPhoto?.url && !selectedEligible;
    if (photoPending || (!currentShown && !invalidSelection)) return;

    const intervalMs = state.slideshowInterval || 120000; // Default 2 minutes
    let pending = null;
    const cancelPending = () => pending?.abort();
    let rotateInterval, socketId;
    const rotate = () => {
      // ponytail: never queue a missed tick or overlap an unsettled request.
      if (!socket.connected || pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => controller.abort(), 5000);
      void postJson('/api/photos/next-smart', { expectedRevision: state.slideshowRevision, socketId }, { signal: controller.signal })
        .catch(error => { if (error.name !== 'AbortError' && error.status !== 409) console.error('Failed to advance slideshow', error); })
        .finally(() => { clearTimeout(timeout); if (pending === controller) pending = null; });
    };
    const stop = () => { clearInterval(rotateInterval); cancelPending(); };
    const start = () => { clearInterval(rotateInterval); socketId = socket.id; rotateInterval = setInterval(rotate, intervalMs); };
    socket.on('disconnect', stop);
    socket.on('connect', start);
    if (socket.connected) start();
    return () => { stop(); socket.off('disconnect', stop); socket.off('connect', start); };
  }, [displayedPrimaryUrl, displayedSlide?.primaryPending, displayedSlide?.nextPending, displayedEligible, primaryPhoto?.url, selectedEligible, photoPending, state.currentCategory, state.slideshowInterval, state.slideshowRevision, socket]);

  // Presentation metadata can change while a preload is pending. Updating the
  // slide must not cancel that load or turn a pending placeholder into a hold.
  useEffect(() => {
    if (photoPending) return;
    const currentActiveSlide = displayedSlide;
    const expectedSplit = isSplitFrameActive(state);
    const targetSecondUrl = secondaryPhoto?.url;
    if (!currentActiveSlide || currentActiveSlide.url !== primaryPhoto?.url ||
        !!currentActiveSlide.isSplit !== expectedSplit ||
        (expectedSplit && currentActiveSlide.url2 !== targetSecondUrl)) return;
    const livePrimaryPhoto = findPhotoByUrl(state, primaryPhoto.url, primaryPhoto);
    const liveSecondaryPhoto = expectedSplit && targetSecondUrl
      ? findPhotoByUrl(state, targetSecondUrl, secondaryPhoto || null)
      : null;
    const targetSplitTitles = expectedSplit
      ? projectSplitSlideTitles(livePrimaryPhoto || primaryPhoto, liveSecondaryPhoto || secondaryPhoto)
      : null;
    const targetPrimaryTitle = expectedSplit
      ? targetSplitTitles.title
      : getPhotoSlideTitle(livePrimaryPhoto || primaryPhoto);
    const isTitleChanged = currentActiveSlide.title !== targetPrimaryTitle
      || (expectedSplit && currentActiveSlide.title2 !== targetSplitTitles.title2);

    // Check if crop/zoom settings have changed and update the active slide in place
    const currentCrop1 = currentActiveSlide.cropPercent !== undefined
      ? currentActiveSlide.cropPercent
      : (expectedSplit ? (state.splitCropPercent !== undefined ? state.splitCropPercent : 50) : (state.scaleMode === 'contain' ? 0 : 100));
    const currentCropY1 = currentActiveSlide.cropPositionY !== undefined ? currentActiveSlide.cropPositionY : 50;

    const targetCrop1 = livePrimaryPhoto?.cropPercent !== undefined
      ? livePrimaryPhoto.cropPercent
      : (expectedSplit ? (state.splitCropPercent !== undefined ? state.splitCropPercent : 50) : (state.scaleMode === 'contain' ? 0 : 100));
    const targetCropY1 = livePrimaryPhoto?.cropPositionY !== undefined ? livePrimaryPhoto.cropPositionY : 50;

    const currentCrop2 = expectedSplit
      ? (currentActiveSlide.cropPercent2 !== undefined ? currentActiveSlide.cropPercent2 : (state.splitCropPercent !== undefined ? state.splitCropPercent : 50))
      : undefined;
    const currentCropY2 = expectedSplit ? (currentActiveSlide.cropPositionY2 !== undefined ? currentActiveSlide.cropPositionY2 : 50) : undefined;

    const targetCrop2 = expectedSplit
      ? (liveSecondaryPhoto?.cropPercent !== undefined ? liveSecondaryPhoto.cropPercent : (state.splitCropPercent !== undefined ? state.splitCropPercent : 50))
      : undefined;
    const targetCropY2 = expectedSplit ? (liveSecondaryPhoto?.cropPositionY !== undefined ? liveSecondaryPhoto.cropPositionY : 50) : undefined;

    const isSplitCropChanged = expectedSplit && (
      currentCrop1 !== targetCrop1 ||
      currentCropY1 !== targetCropY1 ||
      currentCrop2 !== targetCrop2 ||
      currentCropY2 !== targetCropY2
    );

    const isSingleCropChanged = !expectedSplit && (
      currentCrop1 !== targetCrop1 ||
      currentCropY1 !== targetCropY1
    );

    if (isSplitCropChanged || isSingleCropChanged || isTitleChanged || currentActiveSlide.category !== state.currentCategory) {
      setActiveSlides(prev => prev.map(s => {
        if (s.active && s.url === primaryPhoto.url) {
          return {
            ...s,
            category: state.currentCategory,
            title: targetPrimaryTitle,
            ...(expectedSplit ? { title2: targetSplitTitles.title2 } : {}),
            ...(isSplitCropChanged || isSingleCropChanged ? {
              cropPercent: livePrimaryPhoto?.cropPercent,
              cropPositionY: livePrimaryPhoto?.cropPositionY,
              cropPercent2: liveSecondaryPhoto?.cropPercent !== undefined
                ? liveSecondaryPhoto.cropPercent
                : state.splitCropPercent,
              cropPositionY2: liveSecondaryPhoto?.cropPositionY
            } : {})
          };
        }
        return s;
      }));
    }
  }, [displayedSlide?.key, primaryPhoto?.url, primaryPhoto?.title, primaryPhoto?.source,
    primaryPhoto?.createTime, primaryPhoto?.cropPercent, primaryPhoto?.cropPositionY,
    secondaryPhoto?.url, secondaryPhoto?.title, secondaryPhoto?.source, secondaryPhoto?.createTime,
    secondaryPhoto?.cropPercent, secondaryPhoto?.cropPositionY, currentFrame.layout,
    currentFrame.crop.primaryPercent, currentFrame.crop.primaryPositionY,
    currentFrame.crop.secondaryPercent, currentFrame.crop.secondaryPositionY,
    state.currentCategory, state.scaleMode, state.splitCropPercent, photoPending]);

  // A fresh selection revision retries a settled unavailable frame, but never
  // cancels an in-flight preload when another display reports a no-op tick.
  useEffect(() => {
    if (photoPending || observedRevision.current === state.slideshowRevision) return;
    observedRevision.current = state.slideshowRevision;
    const sameSelection = displayedSlide?.url === primaryPhoto?.url &&
      displayedSlide?.category === state.currentCategory &&
      !!displayedSlide?.isSplit === isSplitFrameActive(state) &&
      (!displayedSlide?.isSplit || displayedSlide.url2 === secondaryPhoto?.url);
    if (sameSelection && !displayedSlide.preloadPending &&
        (displayedSlide.unavailable || displayedSlide.unavailable2)) setMediaRetry(n => n + 1);
  }, [state.slideshowRevision, photoPending]);

  // Do not keep a removed, banned, ambiguous or empty selection on screen
  // while a different frame is loading. Run before paint after the snapshot.
  useLayoutEffect(() => {
    if (!displayedSlide || photoPending) return;
    const targetMatches = displayedSlide.url === primaryPhoto?.url &&
      displayedSlide.category === state.currentCategory &&
      !!displayedSlide.isSplit === isSplitFrameActive(state) &&
      (!displayedSlide.isSplit || displayedSlide.url2 === secondaryPhoto?.url);
    if (!primaryPhoto || !selectedEligible || (!targetMatches && !displayedEligible)) {
      setActiveSlides([]);
      return;
    }
    // ponytail: discard ineligible outgoing frames while preserving eligible crossfades.
    setActiveSlides(previous => {
      const retained = previous.filter(slide => slide.active || eligible(slide.isSplit
        ? [slide.url, slide.url2] : [slide.url], true));
      return retained.length === previous.length ? previous : retained;
    });
  }, [displayedSlide?.key, displayedEligible, selectedEligible, playbackEligibility, photoPending,
    primaryPhoto?.url, primaryPhoto?.rating, primaryPhoto?.isBroken, secondaryPhoto?.url, state.currentCategory, currentFrame.layout]);

  // Memory optimization: Dynamically keep at most TWO slides in the DOM at any given time.
  // One is the currently active slide, and one is the previous slide transitioning out.
  // This bounds mounted slide elements; decoded-image and total browser memory need separate measurement.
  useEffect(() => {
    if (!primaryPhoto || !selectedEligible || photoPending) return;

    let active = true;

    // Check if this photo is already our current active slide with the same split layout setting
    const currentActiveSlide = activeSlides.find(s => s.active);
    const expectedSplit = isSplitFrameActive(state);

    // Ensure that if a split layout is expected, the slide's secondary photo URL matches the target secondary URL
    const targetSecondUrl = secondaryPhoto?.url;
    const isSecondUrlMatched = !expectedSplit || (currentActiveSlide && currentActiveSlide.url2 === targetSecondUrl);

    if (currentActiveSlide && currentActiveSlide.url === primaryPhoto.url &&
        !!currentActiveSlide.isSplit === expectedSplit && isSecondUrlMatched &&
        !currentActiveSlide.preloadPending &&
        (!(currentActiveSlide.unavailable || currentActiveSlide.unavailable2) ||
          currentActiveSlide.revision === state.slideshowRevision)) {
      // A newer choice may have returned to the frame already on screen.
      if (currentActiveSlide.nextPending) setActiveSlides(prev => prev.map(slide =>
        slide.active && slide.key === currentActiveSlide.key ? { ...slide, nextPending: false } : slide));
      return;
    }

    // A placeholder and its settled result are one frame, not two transitions.
    const appendSlide = (prev, next) => {
      const current = prev.find(slide => slide.active);
      const same = current && current.url === next.url && current.isSplit === next.isSplit &&
        (!next.isSplit || current.url2 === next.url2);
      if (same && (current.unavailable || current.unavailable2 || current.primaryPending || current.secondaryPending)) {
        return prev.map(slide => slide === current ? { ...next, key: current.key } : slide);
      }
      const retained = prev.filter(slide => !slide.active || !(slide.primaryPending || slide.secondaryPending));
      return [...retained.map(slide => ({ ...slide, active: false, nextPending: false })).slice(-1), next];
    };

    const makeSingleSlide = (photo, unavailable = false, primaryPending = false, preloadPending = false) => {
      const dims = imageDimensionsCache.current[photo.url] || {};
      return {
        url: photo.url,
        title: getPhotoSlideTitle(photo),
        source: photo.source,
        author: photo.author,
        category: state.currentCategory,
        cropPercent: photo.cropPercent,
        cropPositionY: photo.cropPositionY,
        w: dims.w,
        h: dims.h,
        key: Date.now() + Math.random().toString(36).substr(2, 9),
        active: true,
        isSplit: false,
        unavailable,
        primaryPending,
        preloadPending,
        revision: latestFrame.current.state.slideshowRevision
      };
    };

    const makeSplitSlide = (photo1, photo2, unavailable = false, unavailable2 = false, primaryPending = false, secondaryPending = false, preloadPending = false) => {
      if (!photo1?.url || !photo2?.url) return null;
      const dims1 = imageDimensionsCache.current[photo1.url] || {};
      const dims2 = imageDimensionsCache.current[photo2.url] || {};
      const titles = projectSplitSlideTitles(photo1, photo2);
      return {
        url: photo1.url,
        title: titles.title,
        author: photo1.author || 'Lumina Google Cast',
        w: dims1.w,
        h: dims1.h,
        cropPercent: photo1.cropPercent,
        cropPositionY: photo1.cropPositionY,
        url2: photo2.url,
        title2: titles.title2,
        author2: photo2.author || 'Lumina Google Cast',
        w2: dims2.w,
        h2: dims2.h,
        cropPercent2: photo2.cropPercent,
        cropPositionY2: photo2.cropPositionY,
        category: state.currentCategory,
        key: Date.now() + Math.random().toString(36).substr(2, 9),
        active: true,
        isSplit: true,
        unavailable,
        unavailable2,
        primaryPending,
        secondaryPending,
        preloadPending,
        revision: latestFrame.current.state.slideshowRevision
      };
    };

    const addSingleSlide = (...args) => {
      const slide = makeSingleSlide(...args);
      setActiveSlides(previous => appendSlide(previous, slide));
    };
    const addSplitSlide = (...args) => {
      const slide = makeSplitSlide(...args);
      if (slide) setActiveSlides(previous => appendSlide(previous, slide));
    };

    const getImageMeta = async (url) => {
      const meta = await loadImageMeta(url);
      imageOrientationCache.current[url] = meta.orientation;
      imageDimensionsCache.current[url] = { w: meta.w, h: meta.h };
      return meta;
    };

    const waitForRetry = (delayMs) => new Promise((resolve) => {
      setTimeout(resolve, delayMs);
    });

    const loadWithRecovery = async (url, attempt = 0) => {
      try {
        return {
          meta: await getImageMeta(url),
          decision: { action: 'loaded', attempt }
        };
      } catch {
        if (!active) return null;
        const decision = decideMediaFailure({ attempt });
        if (decision.action === 'retry') {
          await waitForRetry(decision.delayMs);
          return active ? loadWithRecovery(url, decision.attempt) : null;
        }

        return { decision };
      }
    };

    const preloadAndMount = async () => {
      if (!primaryPhoto) return;

      // Keep the currently displayed, credited frame while the next one loads.
      // A visible notice distinguishes it from the newer selected photo. Do not
      // retain an unavailable or unrelated category as a fallback; a split frame
      // cannot be retained if split display has been explicitly disabled.
      // Preserve the established primary timer for a secondary-only change:
      // show the new split frame with its secondary placeholder immediately.
      const secondaryOnly = expectedSplit && currentActiveSlide?.url === primaryPhoto.url &&
        (!currentActiveSlide.isSplit || currentActiveSlide.url2 !== secondaryPhoto?.url);
      const canHold = currentActiveSlide && displayedEligible && !secondaryOnly && currentActiveSlide.category === state.currentCategory &&
        (!currentActiveSlide.isSplit || state.splitPortrait) && !currentActiveSlide.unavailable &&
        !currentActiveSlide.unavailable2 && !currentActiveSlide.primaryPending && !currentActiveSlide.secondaryPending;
      if (canHold) {
        setActiveSlides(prev => prev.map(slide => slide.active && slide.key === currentActiveSlide.key
          ? { ...slide, nextPending: true } : slide));
      } else {
        const primaryReady = currentActiveSlide?.url === primaryPhoto.url && !currentActiveSlide.primaryPending;
        const showUnavailablePrimary = primaryReady ? !!currentActiveSlide.unavailable : true;
        if (expectedSplit && secondaryPhoto) {
          addSplitSlide(primaryPhoto, secondaryPhoto, showUnavailablePrimary, true, !primaryReady, true, true);
        } else {
          addSingleSlide(primaryPhoto, showUnavailablePrimary, !primaryReady, true);
        }
      }

      // A load failure is not proof of a broken photo. Keep the selected frame
      // and its split identity explicit; the normal timer owns later navigation.
      const [primaryResult, secondaryResult] = await Promise.all([
        loadWithRecovery(primaryPhoto.url),
        expectedSplit && secondaryPhoto ? loadWithRecovery(secondaryPhoto.url) : null
      ]);
      if (!active || !primaryResult) return;
      // A newer render may commit before this effect's cleanup runs. Never
      // apply this request's result to a different selected frame.
      const latest = latestFrame.current;
      if (latest.primaryPhoto?.url !== primaryPhoto.url ||
          latest.state.currentCategory !== state.currentCategory ||
          isSplitFrameActive(latest.state) !== expectedSplit ||
          (expectedSplit && latest.secondaryPhoto?.url !== secondaryPhoto?.url)) return;

      const reportMetadata = (photo, result) => {
        if (result?.decision.action !== 'loaded') return;
        const { orientation, w, h } = result.meta;
        socket.emit('report-photo-metadata', { url: photo.url, orientation, width: w, height: h });
      };
      reportMetadata(primaryPhoto, primaryResult);
      if (secondaryPhoto && secondaryResult) reportMetadata(secondaryPhoto, secondaryResult);

      const primaryUnavailable = primaryResult.decision.action !== 'loaded';
      const secondaryUnavailable = secondaryResult && secondaryResult.decision.action !== 'loaded';
      const failed = primaryUnavailable || secondaryUnavailable;
      if (failed) console.warn('An image is temporarily unavailable; saved photo data was not changed.');
      const heldUrls = currentActiveSlide?.isSplit
        ? [currentActiveSlide.url, currentActiveSlide.url2] : [currentActiveSlide?.url];
      const holdStillEligible = failed && canHold && heldUrls.every(url => {
        const entry = latest.playbackEligibility.get(url);
        return entry?.count === 1 && entry.eligible;
      });
      // Metadata may have changed without invalidating this image load.
      const settled = expectedSplit && latest.secondaryPhoto && secondaryResult
        ? makeSplitSlide(latest.primaryPhoto, latest.secondaryPhoto, primaryUnavailable, secondaryUnavailable)
        : makeSingleSlide(latest.primaryPhoto, primaryUnavailable);
      if (!settled) return;
      setActiveSlides(previous => {
        // ponytail: retain only the same still-active eligible frame; otherwise show the fallback.
        if (holdStillEligible && previous.some(slide => slide.active && slide.key === currentActiveSlide.key)) {
          return previous.map(slide =>
            slide.active && slide.key === currentActiveSlide.key ? { ...slide, nextPending: false } : slide);
        }
        return appendSlide(previous, settled);
      });
    };

    preloadAndMount();

    return () => {
      active = false;
    };
  }, [primaryPhoto?.url, secondaryPhoto?.url, currentFrame.layout, state.currentCategory, mediaRetry, selectedEligible, photoPending]);

  // 4. Inactivity & Screensaver Wake/Dismiss Logic
  const dismissScreensaver = () => {
    if (!allowScreensaverDismissal || !state.screensaverActive || dismissalPendingRef.current) {
      return;
    }

    dismissalPendingRef.current = true;
    void requestScreensaverState(false).catch((error) => {
      dismissalPendingRef.current = false;
      console.error('[Dashboard] Failed to dismiss screensaver:', error);
    });
  };

  const resetInactivityTimer = (e) => {
    if (e?.type === 'keydown') {
      if (isEscapeKey(e)) {
        e.preventDefault();
      }
      dismissScreensaver();
      return;
    }

    // Prevent accidental triggers during the first 5 seconds after mount
    // (Chromium often fires synthetic mousemove/focus events on launch)
    if (Date.now() - mountTimeRef.current < 5000) {
      return;
    }

    if (e && e.type === 'mousemove') {
      const { clientX: x, clientY: y } = e;
      // Ignore the first post-launch coordinate only as a baseline for movement
      // filtering; synthetic launch events are already covered by the grace period.
      if (lastMousePosRef.current.x === -1 && lastMousePosRef.current.y === -1) {
        lastMousePosRef.current = { x, y };
      } else {
        // If coordinates haven't changed, ignore it (filters out synthetic/spurious movements).
        if (x === lastMousePosRef.current.x && y === lastMousePosRef.current.y) {
          return;
        }
        lastMousePosRef.current = { x, y };
      }
    }

    if (isScreensaverDismissalActivity({
      screensaverActive: state.screensaverActive,
      allowDismissal: allowScreensaverDismissal,
      event: e
    })) {
      dismissScreensaver();
    }

  };

  useEffect(() => {
    // Set up listeners for mouse and keyboard actions
    window.addEventListener('mousemove', resetInactivityTimer);
    window.addEventListener('keydown', resetInactivityTimer);
    window.addEventListener('mousedown', resetInactivityTimer);
    window.addEventListener('scroll', resetInactivityTimer);
    window.addEventListener('touchstart', resetInactivityTimer);

    // Initial timer setup
    resetInactivityTimer();

    return () => {
      window.removeEventListener('mousemove', resetInactivityTimer);
      window.removeEventListener('keydown', resetInactivityTimer);
      window.removeEventListener('mousedown', resetInactivityTimer);
      window.removeEventListener('scroll', resetInactivityTimer);
      window.removeEventListener('touchstart', resetInactivityTimer);
    };
  }, [state.screensaverActive]);

  useEffect(() => {
    dismissalPendingRef.current = false;
  }, [state.screensaverActive]);

  // Hook to hide the cursor after a few seconds of mouse inactivity (except when settings are open)
  useEffect(() => {
    const handleMouseMove = () => {
      setShowCursor(true);
      if (cursorTimeoutRef.current) {
        clearTimeout(cursorTimeoutRef.current);
      }
      if (isSettingsOpen && !(allowScreensaverDismissal && state.screensaverActive)) {
        return;
      }
      cursorTimeoutRef.current = setTimeout(() => {
        setShowCursor(false);
      }, 3000);
    };

    handleMouseMove();

    window.addEventListener('mousemove', handleMouseMove);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      if (cursorTimeoutRef.current) {
        clearTimeout(cursorTimeoutRef.current);
      }
    };
  }, [allowScreensaverDismissal, isSettingsOpen, state.screensaverActive]);

  useEffect(() => {
    if (!allowScreensaverDismissal || !state.screensaverActive || showCursor) {
      return undefined;
    }

    document.body.classList.add('hide-cursor');
    return () => document.body.classList.remove('hide-cursor');
  }, [allowScreensaverDismissal, showCursor, state.screensaverActive]);

  // 5. Bokeh HTML5 Canvas Particle Engine
  useEffect(() => {
    if (!state.widgets.particles) return;

    const canvas = particleCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    
    let animationFrameId;
    let particles = [];
    const particleCount = 15; // Reduced from 28 to double the CPU/GPU rendering efficiency

    const resizeCanvas = () => {
      // Downscale internal canvas resolution by 0.25x to drastically save rendering cycles.
      // High-performance upscale is handled by GPU compositor through CSS width/height: 100%.
      // This also beautifully softens and blurs the bokeh particles naturally!
      const scale = 0.25;
      canvas.width = Math.floor(window.innerWidth * scale) || 480;
      canvas.height = Math.floor(window.innerHeight * scale) || 270;
    };
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);

    // Initialize particles
    for (let i = 0; i < particleCount; i++) {
      particles.push({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        // Since canvas is downscaled by 0.25x, a 3px-9px radius here will upscale to a gorgeous 12px-36px bokeh circle on screen
        radius: Math.random() * 6 + 3,
        // Keep motion ultra-slow, cinematic, and smooth
        vx: (Math.random() - 0.5) * 0.08,
        vy: (Math.random() - 0.5) * 0.08,
        opacity: Math.random() * 0.35 + 0.1
      });
    }

    const drawParticles = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      
      particles.forEach((p) => {
        ctx.beginPath();
        // Soft glowing radial gradient for organic bokeh depth
        const gradient = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.radius);
        gradient.addColorStop(0, `rgba(255, 255, 255, ${p.opacity})`);
        gradient.addColorStop(0.7, `rgba(255, 255, 255, ${p.opacity * 0.35})`);
        gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
        
        ctx.fillStyle = gradient;
        ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        ctx.fill();

        // Update position
        p.x += p.vx;
        p.y += p.vy;

        // Bounce off bounds
        if (p.x < 0 || p.x > canvas.width) p.vx *= -1;
        if (p.y < 0 || p.y > canvas.height) p.vy *= -1;
      });

      animationFrameId = requestAnimationFrame(drawParticles);
    };

    drawParticles();

    return () => {
      cancelAnimationFrame(animationFrameId);
      window.removeEventListener('resize', resizeCanvas);
    };
  }, [state.widgets.particles, state.screensaverActive]);

  // Construct mobile remote URL
  const localIp = connectionInfo.localIps[0] || window.location.hostname;
  const remoteUrl = `http://${localIp}:${connectionInfo.port}/?mode=remote`;
  const qrCodeSrc = `https://api.qrserver.com/v1/create-qr-code/?size=100x100&color=255-255-255&bgcolor=0-0-0&data=${encodeURIComponent(remoteUrl)}`;

  const currentThemeClass = `theme-${state.theme.toLowerCase().replace(' ', '-')}`;

  const getSingleImageStyle = (url, w, h, slideCropPercent, slideCropPositionY) => {
    let R_i = 1.5;
    if (w && h) {
      R_i = w / h;
    }
    const containerWidth = dimensions.width;
    const containerHeight = dimensions.height;
    const R_c = containerWidth / containerHeight;

    const { cropPercent: liveCropPercent, cropPositionY: liveCropPositionY } = getPhotoCropState(
      state,
      url,
      slideCropPercent,
      slideCropPositionY !== undefined ? slideCropPositionY : 50
    );
    const P_y = liveCropPositionY !== undefined ? liveCropPositionY : (slideCropPositionY !== undefined ? slideCropPositionY : 50);

    const defaultP = state.scaleMode === 'contain' ? 0 : 100;
    const P = liveCropPercent !== undefined ? liveCropPercent : defaultP;

    let wDisp, hDisp;
    if (R_i < R_c) {
      // Image is taller/narrower than the container
      const hContain = containerHeight;
      const hCover = containerWidth / R_i;
      hDisp = hContain + (hCover - hContain) * (P / 100);
      wDisp = hDisp * R_i;
    } else {
      // Image is wider/shorter than the container
      const wContain = containerWidth;
      const wCover = containerHeight * R_i;
      wDisp = wContain + (wCover - wContain) * (P / 100);
      hDisp = wDisp / R_i;
    }

    return {
      backgroundImage: toCssImageUrl(url),
      backgroundSize: `${Math.round(wDisp)}px ${Math.round(hDisp)}px`,
      backgroundPosition: `center ${P_y}%`,
      backgroundRepeat: 'no-repeat'
    };
  };

  const getSplitImageStyle = (url, w, h, slideCropPercent, slideCropPositionY) => {
    let R_i = 0.667;
    if (w && h) {
      R_i = w / h;
    }
    const halfWidth = (dimensions.width - 48) / 2;
    const halfHeight = dimensions.height - 32;
    const R_c = halfWidth / halfHeight;

    const { cropPercent: liveCropPercent, cropPositionY: liveCropPositionY } = getPhotoCropState(
      state,
      url,
      slideCropPercent,
      slideCropPositionY !== undefined ? slideCropPositionY : 50
    );
    const P_y = liveCropPositionY !== undefined ? liveCropPositionY : (slideCropPositionY !== undefined ? slideCropPositionY : 50);

    const P = liveCropPercent !== undefined ? liveCropPercent : (state.splitCropPercent !== undefined ? state.splitCropPercent : 50);

    let wDisp, hDisp;
    if (R_i < R_c) {
      // Image is taller/narrower than the container
      const hContain = halfHeight;
      const hCover = halfWidth / R_i;
      hDisp = hContain + (hCover - hContain) * (P / 100);
      wDisp = hDisp * R_i;
    } else {
      // Image is wider/shorter than the container
      const wContain = halfWidth;
      const wCover = halfHeight * R_i;
      wDisp = wContain + (wCover - wContain) * (P / 100);
      hDisp = wDisp / R_i;
    }

    return {
      backgroundImage: toCssImageUrl(url),
      backgroundSize: `${Math.round(wDisp)}px ${Math.round(hDisp)}px`,
      backgroundPosition: `center ${P_y}%`,
      backgroundRepeat: 'no-repeat'
    };
  };

  return (
    <div className={`lumina-tv-container ${currentThemeClass} ${showCursor ? '' : 'hide-cursor'} ${allowScreensaverDismissal && state.widgets?.blueLightFilter === true ? 'blue-light-filter' : ''}`}>
      {/* 1. Ambient Wallpaper Slideshow */}
      <div className="slideshow-container">
        {activeSlides.map((slide) => {
          const isSplit = slide.isSplit && state.splitPortrait;
          const currentScaleMode = state.scaleMode || 'cover';
          const shouldAnimate = state.widgets.animations && (isSplit || currentScaleMode === 'cover');

          return (
            <div
              key={slide.key}
              className={`slide ${slide.active ? 'active' : ''}`}
              style={photoPending ? { visibility: 'hidden' } : undefined}
              aria-hidden={photoPending || !slide.active}
            >
              {isSplit ? (
                <div className="split-slide-container">
                  <div className="slide-half">
                    {slide.unavailable ? <div className="slide-unavailable" role="status">{slide.primaryPending ? 'Loading image…' : 'Image temporarily unavailable'}</div> : (
                      <div className={`slide-half-image ${shouldAnimate ? 'animated' : ''}`}
                        style={getSplitImageStyle(slide.url, slide.w, slide.h, slide.cropPercent, slide.cropPositionY)} />
                    )}
                    <div className="slide-half-credit">
                      <div className="title" title={slide.title}>{slide.title}</div>
                      <div className="author" title={slide.author}>by {slide.author}</div>
                    </div>
                  </div>
                  <div className="slide-half">
                    {slide.unavailable2 ? <div className="slide-unavailable" role="status">{slide.secondaryPending ? 'Loading image…' : 'Image temporarily unavailable'}</div> : (
                      <div className={`slide-half-image ${shouldAnimate ? 'animated' : ''}`}
                        style={getSplitImageStyle(slide.url2, slide.w2, slide.h2, slide.cropPercent2, slide.cropPositionY2)} />
                    )}
                    <div className="slide-half-credit">
                      <div className="title" title={slide.title2}>{slide.title2}</div>
                      <div className="author" title={slide.author2}>by {slide.author2}</div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="single-slide-container">
                  {slide.unavailable ? <div className="slide-unavailable" role="status">{slide.primaryPending ? 'Loading image…' : 'Image temporarily unavailable'}</div> : (
                    <div className={`single-slide-image ${shouldAnimate ? 'animated' : ''}`}
                      style={getSingleImageStyle(slide.url, slide.w, slide.h, slide.cropPercent, slide.cropPositionY)} />
                  )}

                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Preloading Overlay for seamless startup transition */}
      {(photoPending || activeSlides.length === 0) && (
        <div style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          height: '100%',
          zIndex: 2,
          background: 'var(--ambient-fallback)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '20px'
        }}>
          <RefreshCw size={40} className="animate-spin" style={{ color: 'var(--accent-color)', opacity: 0.8 }} />
          <p role={photoPending ? 'status' : undefined} style={{ fontFamily: 'Outfit', fontWeight: 300, color: 'rgba(255,255,255,0.6)', letterSpacing: '0.05em' }}>
            {photoPending ? 'Confirming slideshow synchronization…' : 'Preloading Scenic Canvas...'}
          </p>
        </div>
      )}

      {/* 2. Color-Breathing Backlight Aura */}
      {state.widgets.auraglow && <div className="aura-glow-overlay" />}

      {/* 3. Bokeh Particles Canvas */}
      {state.widgets.particles && (
        <canvas ref={particleCanvasRef} className="particles-canvas" />
      )}

      {/* 4. Live Atmospheric Weather Animations */}
      {weather && state.widgets.animations && (
        <div className="weather-overlay-effect">
          {/* Drifting Clouds effect */}
          {[1, 2, 3].includes(weather.current.weather_code) && (
            <>
              <div className="drifting-cloud" style={{ width: '40vw', height: '40vw', top: '-10%', left: '10%', animation: 'auraBreath 30s infinite alternate ease-in-out' }} />
              <div className="drifting-cloud" style={{ width: '50vw', height: '50vw', bottom: '-20%', right: '5%', animation: 'auraBreath 45s infinite alternate ease-in-out' }} />
            </>
          )}
          {/* Rainy Showers effect */}
          {[51, 53, 55, 61, 63, 65, 80, 81, 82].includes(weather.current.weather_code) && (
            <div className="rain-container">
              {Array.from({ length: 15 }).map((_, i) => (
                <div
                  key={i}
                  className="rain-drop"
                  style={{
                    left: `${Math.random() * 100}%`,
                    animationDelay: `${Math.random() * 5}s`,
                    animationDuration: `${0.8 + Math.random() * 0.7}s`
                  }}
                />
              ))}
            </div>
          )}
          {/* Snowy Flakes effect */}
          {[71, 73, 75, 77, 85, 86].includes(weather.current.weather_code) && (
            <div className="snow-container">
              {Array.from({ length: 25 }).map((_, i) => (
                <div
                  key={i}
                  className="snow-flake"
                  style={{
                    left: `${Math.random() * 100}%`,
                    width: `${Math.random() * 5 + 3}px`,
                    height: `${Math.random() * 5 + 3}px`,
                    animationDelay: `${Math.random() * 6}s`,
                    animationDuration: `${3 + Math.random() * 4}s`
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* 5. Vignette Shadow Overlay */}
      <div className="tv-vignette" />

      {/* 6. TV Dashboard Glassmorphic UI overlays */}
      <div className="tv-dashboard-ui">
          {/* A. Time & Date (Top Left) */}
          {state.widgets.clock && (
            <div className="glass-widget clock-widget">
              <div className="clock-time">
                {clockParts.time}
                <span className="clock-period">
                  {clockParts.period}
                </span>
              </div>
              <div className="clock-date">
                {currentTime.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}
              </div>
            </div>
          )}

          {/* B. Live Weather Forecast widget (Top Right) */}
          {state.widgets.weather && weather && (
            <div className="glass-widget weather-widget">
              <div className="weather-main">
                <div className="weather-temp-row">
                  <span className="weather-temp">
                    {Math.round(weather.current.temperature_2m)}°C
                  </span>
                  <span className="weather-icon-wrapper">
                    {getWeatherInfo(weather.current.weather_code).icon}
                  </span>
                </div>
                <div className="weather-condition">
                  {getWeatherInfo(weather.current.weather_code).text}
                </div>
                <div className="weather-humidity">
                  <Droplets size={12} style={{ display: 'inline', marginRight: '4px', verticalAlign: 'middle', opacity: 0.8 }} />
                  {weather.current.relative_humidity_2m}% Humidity
                </div>
                {state.widgets.weatherLocation !== false && (
                  <div className="weather-city" title={`${weather.location.city}, ${weather.location.regionName}`}>
                    <MapPin size={10} style={{ display: 'inline', marginRight: '4px', verticalAlign: 'middle' }} />
                    {weather.location.city}, {weather.location.regionName}
                  </div>
                )}
                {state.widgets.indoorEnvironment && (
                  <div className={`indoor-environment ${environment?.stale ? 'stale' : ''}`}>
                    <div className="indoor-readings">
                      <span>Indoor</span>{' '}
                      {environment?.enabled && environment.indoor ? <>
                        {`${formatEnvironmentMetric(convertTemperature(environment.indoor.temperatureC, environment.units?.temperature))}°${environment.units?.temperature || 'C'}`}
                        {' · '}<abbr title="Relative humidity">{formatEnvironmentMetric(environment.indoor.humidityPercent)}% RH</abbr>
                        {indoorPressure !== null && ` · ${Math.round(indoorPressure)} ${environment.units?.pressure || 'hPa'}`}
                      </> : 'Current reading unavailable'}
                    </div>
                    <div className="indoor-history-status" aria-hidden="true">
                      {indoorSparkline.retained ? `History: ${indoorSparkline.compactText}`
                        : indoorSparkline.status === 'sparse' ? `History partial${indoorSparkline.compactText.includes('gaps') ? ' · gaps' : ''}`
                          : indoorSparkline.status !== 'observed' ? `History ${indoorSparkline.status}`
                          : indoorSparkline.compactText.includes('gaps') ? 'History has gaps' : ''}
                    </div>
                    <IndoorSparkline chart={indoorSparkline} />
                  </div>
                )}
              </div>
              <div className="weather-divider" />
              <div className="weather-forecast">
                {forecastDays.length === 0 && <span role="status">Daily forecast unavailable</span>}
                {forecastDays.map(({ time, maximum, minimum, code }, idx) => {
                  const dayName = new Date(`${time}T12:00:00`).toLocaleDateString([], { weekday: 'short' });
                  const tempMax = Math.round(maximum);
                  const tempMin = Math.round(minimum);
                  const info = getWeatherInfo(code);
                  return (
                    <div key={idx} className="forecast-day">
                      <span className="forecast-day-name">{dayName}</span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        {info.icon}
                        <span style={{ opacity: 0.6, fontSize: '0.85rem' }}>{info.text}</span>
                      </span>
                      <span>{tempMax}° / {tempMin}°</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* C. Mobile Remote portal (Bottom Left) */}
          {state.widgets?.qrcode && (
            <div className="glass-widget connection-widget">
              <img src={qrCodeSrc} alt="Link QR Code" className="qr-code-img" />
              <div className="connection-info">
                <span className="connection-title">Remote Control</span>
                <span className="connection-ip">{localIp}:{connectionInfo.port}</span>
              </div>
            </div>
          )}

          {/* D. Wallpaper Credits widget (Bottom Right) */}
          {!photoPending && displayedSlide && !displayedSlide.isSplit && (
            <div className="glass-widget photo-info-widget">
              <span className="photo-category" title={displayedSlide.category}>
                {displayedSlide.category ? displayedSlide.category.split(',').join(' + ') : ''}
              </span>
              {displayedSlide.source === 'google_photos' ? (
                <div className="single-slide-credit">
                  <div className="photo-title" title={displayedSlide.title}>{displayedSlide.title}</div>
                </div>
              ) : <div className="photo-title" title={displayedSlide.title}>{displayedSlide.title}</div>}
              <div className="photo-author" title={displayedSlide.author}>
                by {displayedSlide.author}
              </div>
            </div>
          )}
        </div>

      {/* 7. Floating Settings Button & Drawer (only pointer-events allowed on hover/click) */}
      <>
          <button 
            ref={settingsTriggerRef}
            className="desktop-settings-btn"
            onClick={() => setIsSettingsOpen(!isSettingsOpen)}
            title="Quick Settings"
          >
            {isSettingsOpen ? <X size={20} /> : <Settings size={20} />}
          </button>

          <div className={`desktop-settings-drawer ${isSettingsOpen ? 'open' : ''}`} inert={!isSettingsOpen}>
            <div className="desktop-settings-header">
              <span className="desktop-settings-title">Lumina Settings</span>
              <button className="desktop-settings-close" aria-label="Close Quick Settings" onClick={() => { setIsSettingsOpen(false); settingsTriggerRef.current?.focus(); }}>
                <X size={18} />
              </button>
            </div>

            {quickSettingSave.pending && <p role="status">Saving setting…</p>}
            {Object.entries(quickSettingSave.retry).map(([field, value]) => <div key={field}>
              <p role="status">{quickSettingLabels[field]} save not confirmed. Retrying may replace a newer change.</p>
              <button type="button" className="desktop-settings-item" disabled={quickSettingSave.pending} onClick={() => quickSettingSave.save({ [field]: value })}>Retry setting save: {quickSettingLabels[field]}</button>
            </div>)}
            {unsynchronizedQuickSettings(quickSettingSave.confirmed, state).length > 0 && <p role="status">A confirmed save differs from the displayed live setting. The display may be awaiting synchronization, or the setting may have changed since.</p>}
            <p>Theme, slideshow speed, atmospheric alignment and night photo ratio reset when Lumina restarts.</p>
            {/* Section 1: Slideshow Speed */}
            <div className="desktop-settings-section">
              <span className="desktop-settings-section-title">Slideshow Speed</span>
              <div className="desktop-settings-grid">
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
                      disabled={quickSettingSave.pending}
                      onClick={() => quickSettingSave.save({ slideshowInterval: opt.value })}
                      className={`desktop-settings-btn-option ${isActive ? 'active' : ''}`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Section 2: Active Image Feed */}
            <div className="desktop-settings-section">
              <span className="desktop-settings-section-title">Visual Feed</span>
              <div className="desktop-settings-list">
                {([...Object.keys(state.searchKeywords || {}), 'Google Photos']).map((cat) => {
                  const isActive = isCategorySelected(state, cat);
                  return (
                    <button
                      type="button"
                      aria-pressed={isActive}
                      key={cat}
                      onClick={() => {
                        void selectCategories(
                          serializeCategorySelection(toggleCategorySelection(cat, state))
                        ).catch((error) => {
                          console.error('[Dashboard] Failed to change categories:', error);
                        });
                      }}
                      className={`desktop-settings-item dashboard-setting-choice ${isActive ? 'active' : ''}`}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span aria-hidden="true">
                          {cat === 'Scenic Nature' ? '⛰️' :
                           cat === 'Cosmic Space' ? '✨' :
                           cat === 'Abstract Art' ? '🎨' :
                           cat === 'Liminal Spaces' ? '🚪' :
                           cat === 'AI Creations' ? '🤖' :
                           cat === 'Google Photos' ? '📸' : '🖼️'}
                        </span>
                        <span>{cat} Feed</span>
                      </span>
                      {isActive && <Check aria-hidden="true" size={14} style={{ color: 'var(--accent-color)' }} />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Section 3: Mood Themes */}
            <div className="desktop-settings-section">
              <span className="desktop-settings-section-title">Mood Theme</span>
              <div className="desktop-settings-list">
                {['Zen Retreat', 'Cosmic Night', 'Art Museum', 'Cyberpunk Rain'].map((t) => {
                  const isActive = state.theme === t;
                  return (
                    <button
                      type="button"
                      aria-pressed={isActive}
                      key={t}
                      disabled={quickSettingSave.pending}
                      onClick={() => quickSettingSave.save({ theme: t })}
                      className={`desktop-settings-item dashboard-setting-choice ${isActive ? 'active' : ''}`}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span aria-hidden="true">
                          {t === 'Zen Retreat' && '🌿'}
                          {t === 'Cosmic Night' && '🪐'}
                          {t === 'Art Museum' && '🏛️'}
                          {t === 'Cyberpunk Rain' && '🌧️'}
                        </span>
                        <span>{t}</span>
                      </span>
                      {isActive && <Check aria-hidden="true" size={14} style={{ color: 'var(--accent-color)' }} />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Section 4: Toggle Overlays */}
            <div className="desktop-settings-section">
              <span className="desktop-settings-section-title">Toggle Widgets</span>
              <div className="desktop-settings-list">
                {[
                  { label: 'Cinematic Clock', name: 'clock' },
                  { label: 'Live Weather Info', name: 'weather' },
                  { label: 'Show weather location', name: 'weatherLocation' },
                  { label: 'QR & IP Badge', name: 'qrcode' },
                  { label: 'Particles Engine', name: 'particles' },
                  { label: 'Atmospheric Aura Glow', name: 'auraglow' },
                  { label: 'Cinematic Pan & Zoom', name: 'animations' }
                ].map((widget) => {
                  const visible = widget.name === 'weatherLocation'
                    ? state.widgets.weatherLocation !== false
                    : state.widgets[widget.name];
                  return (
                    <button
                      type="button"
                      role="switch"
                      aria-label={widget.label}
                      aria-checked={Boolean(visible)}
                      aria-disabled={widget.name === 'qrcode' ? badgeSave.pending : widget.name === 'weatherLocation' ? locationSave.pending : undefined}
                      key={widget.name}
                      onClick={() => widget.name === 'qrcode' ? badgeSave.save(!visible)
                        : widget.name === 'weatherLocation' ? locationSave.save(!visible)
                        : patchState({ widgets: { [widget.name]: !visible } })
                          .catch(error => console.error('Failed to update widget visibility', error))}
                      className={`desktop-settings-item ${visible ? 'active' : ''}`}
                    >
                      <span>{widget.label}</span>
                      <span style={{ fontSize: '0.8rem', opacity: 0.6 }}>{visible ? 'ON' : 'OFF'}</span>
                    </button>
                  );
                })}
                {(badgeSave.pending || badgeSave.retry !== null) && <span role="status">{badgeSave.pending
                  ? 'Saving QR badge…' : 'Save not confirmed. The server may have changed it in memory; retry sends the same value and may replace newer changes.'}</span>}
                {badgeSave.retry !== null && <button type="button" className="desktop-settings-item" style={{ minHeight: 44 }}
                  aria-label="Retry QR badge save" onClick={() => badgeSave.save(badgeSave.retry)}>Retry save</button>}
                {(locationSave.pending || locationSave.retry !== null) && <span role="status">{locationSave.pending
                  ? 'Saving weather location…' : 'Save not confirmed. The server may have changed it in memory; retry sends the same value and may replace newer changes.'}</span>}
                {locationSave.retry !== null && <button type="button" className="desktop-settings-item" style={{ minHeight: 44 }}
                  aria-label="Retry weather location save" onClick={() => locationSave.save(locationSave.retry)}>Retry save</button>}
              </div>
            </div>

            {/* Section 4.5: Display & Layout */}
            <div className="desktop-settings-section">
              <span className="desktop-settings-section-title">Display & Layout</span>
              {layoutSave.pending && <p role="status">Saving display setting…</p>}
              {layoutSave.retry && <div role="alert">
                <p>Save not confirmed. The setting may have changed in memory. Retrying may replace a newer change.</p>
                <button type="button" className="desktop-settings-item" style={{ minHeight: 44 }}
                  onClick={() => void layoutSave.save(layoutSave.retry.field, layoutSave.retry.value)}>Retry display save</button>
              </div>}
              <div className="desktop-settings-list">
                <button
                  type="button" role="switch" aria-label="Fit to Screen (Contain)" aria-checked={Boolean(state.scaleMode === 'contain')}
                  aria-disabled={layoutSave.pending}
                  onClick={() => void layoutSave.save('scaleMode', state.scaleMode === 'contain' ? 'cover' : 'contain')}
                  className={`desktop-settings-item dashboard-setting-switch ${state.scaleMode === 'contain' ? 'active' : ''}`}
                >
                  <span>Fit to Screen (Contain)</span>
                  <span aria-hidden="true" style={{ fontSize: '0.8rem', opacity: 0.6 }}>{state.scaleMode === 'contain' ? 'ON' : 'OFF'}</span>
                </button>
                <button
                  type="button" role="switch" aria-label="Split Portrait Display" aria-checked={Boolean(state.splitPortrait)}
                  aria-disabled={layoutSave.pending}
                  onClick={() => void layoutSave.save('splitPortrait', !state.splitPortrait)}
                  className={`desktop-settings-item dashboard-setting-switch ${state.splitPortrait ? 'active' : ''}`}
                >
                  <span>Split Portrait Display</span>
                  <span aria-hidden="true" style={{ fontSize: '0.8rem', opacity: 0.6 }}>{state.splitPortrait ? 'ON' : 'OFF'}</span>
                </button>
                {state.splitPortrait && (
                  <div style={{ padding: '10px 14px', background: 'rgba(0, 0, 0, 0.25)', borderRadius: '8px', margin: '4px 0', border: '1px solid rgba(255,255,255,0.05)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', opacity: 0.7, marginBottom: '6px' }}>
                      <span>Split Crop/Zoom Balance</span>
                      <span style={{ fontWeight: 600, color: 'var(--accent-color)' }}>{layoutSave.cropDraft ?? state.splitCropPercent ?? 50}%</span>
                    </div>
                    <input
                      type="range"
                      aria-label="Split Crop/Zoom Balance"
                      min="0"
                      max="100"
                      value={layoutSave.cropDraft ?? state.splitCropPercent ?? 50}
                      onChange={e => layoutSave.setCropDraft(Number(e.target.value))}
                      style={{ width: '100%' }}
                      className="split-crop-slider settings-range"
                    />
                    {layoutSave.cropDraft !== null && <p role="status">Draft — not saved; leaving this view discards it.</p>}
                    <button type="button" className="desktop-settings-item" style={{ minHeight: 44, minWidth: 44 }}
                      aria-disabled={layoutSave.pending || layoutSave.cropDraft === null}
                      onClick={() => { if (layoutSave.cropDraft !== null) void layoutSave.save('splitCropPercent', layoutSave.cropDraft); }}>
                      Save crop/zoom balance
                    </button>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.65rem', opacity: 0.4, marginTop: '4px' }}>
                      <span>Fit (0%)</span>
                      <span>Fill (100%)</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Section 5: Environmental Smart Alignment */}
            <div className="desktop-settings-section">
              <span className="desktop-settings-section-title">Atmospheric Alignment</span>
              <div className="desktop-settings-list">
                <button
                  type="button" role="switch" aria-label="Align with Time of Day" aria-checked={Boolean(state.alignTimeOfDay)}
                  disabled={quickSettingSave.pending}
                  onClick={() => quickSettingSave.save({ alignTimeOfDay: !state.alignTimeOfDay })}
                  className={`desktop-settings-item dashboard-setting-switch ${state.alignTimeOfDay ? 'active' : ''}`}
                >
                  <span>Align with Time of Day</span>
                  <span aria-hidden="true" style={{ fontSize: '0.8rem', opacity: 0.6 }}>{state.alignTimeOfDay ? 'ON' : 'OFF'}</span>
                </button>

                {state.alignTimeOfDay && (
                  <div style={{ padding: '10px 14px', background: 'rgba(0, 0, 0, 0.25)', borderRadius: '8px', margin: '4px 0', border: '1px solid rgba(255,255,255,0.05)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', opacity: 0.7, marginBottom: '6px' }}>
                      <span>Night/Evening Photo ratio</span>
                      <span style={{ fontWeight: 600, color: 'var(--accent-color)' }}>{nightDraft ?? state.nightPercentage ?? 50}%</span>
                    </div>
                    <input
                      type="range"
                      aria-label="Night/Evening Photo ratio"
                      min="0"
                      max="100"
                      step="5"
                      value={nightDraft ?? state.nightPercentage ?? 50}
                      onChange={e => setNightDraft(Number(e.target.value))}
                      className="split-crop-slider settings-range"
                      style={{ width: '100%' }}
                    />
                    {nightDraft !== null && <p role="status">Draft — not saved; leaving this view discards it.</p>}
                    <button type="button" className="desktop-settings-item" style={{ minHeight: 44 }} disabled={quickSettingSave.pending || nightDraft === null}
                      onClick={() => { if (nightDraft !== null) { void quickSettingSave.save({ nightPercentage: nightDraft }); setNightDraft(null); } }}>Save night photo ratio</button>
                  </div>
                )}

                <button
                  type="button" role="switch" aria-label="Weather & News Alignment" aria-checked={Boolean(state.alignWeather)}
                  disabled={quickSettingSave.pending}
                  onClick={() => quickSettingSave.save({ alignWeather: !state.alignWeather })}
                  className={`desktop-settings-item dashboard-setting-switch ${state.alignWeather ? 'active' : ''}`}
                >
                  <span>Weather & News Alignment</span>
                  <span aria-hidden="true" style={{ fontSize: '0.8rem', opacity: 0.6 }}>{state.alignWeather ? 'ON' : 'OFF'}</span>
                </button>

                    <button
                      type="button"
                      role="switch"
                      aria-label="Allow Vision Fallback"
                      aria-checked={!!state.allowOpenAiFallback}
                      aria-describedby="dashboard-fallback-description"
                      disabled={!state.allowOpenAiFallback || !fallbackAvailable || !parseConsentRevision(state.fallbackConsentRevision) || consentChange.phase !== 'ready'}
                      onClick={changeFallbackConsent}
                      className={`desktop-settings-item ${state.allowOpenAiFallback ? 'active' : ''}`}
                      style={{ marginLeft: '12px', opacity: 0.95, borderLeft: '2px solid rgba(255,255,255,0.1)', width: 'calc(100% - 12px)', textAlign: 'left' }}
                    >
                      <span style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        <span style={{ fontSize: '0.8rem' }}>Allow Vision Fallback</span>
                        <span id="dashboard-fallback-description" style={{ fontSize: '0.8rem', color: '#fca5a5', lineHeight: '1.2', maxWidth: '300px' }}>
                          Fallback enabling is unavailable until a trusted consent mechanism is added. If already enabled, turn it off here; photos may otherwise be sent to the fallback provider. Fallback API URL: {typeof state.visionConfig?.hasFallbackUrl !== 'boolean' ? 'status unavailable' : state.visionConfig.hasFallbackUrl ? 'configured locally' : 'default (OpenAI)'}. {!fallbackAvailable && 'Unavailable until connected and settings are refreshed. The displayed setting may be out of date.'} {consentChange.phase === 'uncertain' && 'Change not confirmed; it may still apply. This switch remains locked in this tab, including after reload.'} {['pending', 'confirmed'].includes(consentChange.phase) && 'Waiting for confirmation and synchronized settings.'} {consentNotice}
                        </span>
                      </span>
                      <span aria-hidden="true" style={{ fontSize: '0.8rem', opacity: 0.6 }}>{state.allowOpenAiFallback ? 'ON' : 'OFF'}</span>
                    </button>
                    {['pending', 'confirmed', 'uncertain'].includes(consentChange.phase) && (
                      <button type="button" className="desktop-settings-item" disabled={!fallbackAvailable}
                        onClick={revokeFallbackAndUnlock}>
                        Turn off fallback and unlock this switch
                      </button>
                    )}
                    {consentChange.phase === 'recovering' && <p role="status">Turning off fallback…</p>}
              </div>
            </div>
          </div>
      </>
    </div>
  );
}

export default Dashboard;
