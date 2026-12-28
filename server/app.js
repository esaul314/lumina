/**
 * Explicit assembly for the single native daemon. Importing this module alone
 * does not load adapters, normalize files, open history or schedule resources.
 * Construction still reads defaults/snapshots and configures source adapters;
 * it is an effectful composition boundary, not a pure multi-instance container.
 */
function createApplication() {
  // Load the existing dotenv boundary before deciding whether ownership is required.
  const { readEnvVar, persistEnvVars, declaredOwnerSettings, initialOwnerRequirement, initialStoreExpectation } = require('./config/env.js');
  const ownerRequirement = process.env.LUMINA_REQUIRE_MANUAL_OWNER;
  if ((initialOwnerRequirement !== undefined && initialOwnerRequirement !== ownerRequirement) ||
      (ownerRequirement !== undefined && ownerRequirement !== '1')) {
    throw new Error('Invalid manual-feed owner requirement.');
  }
  const storeExpectation = process.env.LUMINA_EXPECT_MANUAL_STORE;
  if ((initialStoreExpectation !== undefined && initialStoreExpectation !== storeExpectation) ||
      (storeExpectation !== undefined && storeExpectation !== '1')) {
    throw new Error('Invalid manual-feed store expectation.');
  }
  if (ownerRequirement === '1' || storeExpectation === '1') {
    const { isAbsolute } = require('path');
    const settings = ownerRequirement === '1' ? declaredOwnerSettings : process.env;
    const ownerPaths = [settings.LUMINA_WRITER_LOCK_FILE, settings.LUMINA_MANUAL_FEEDS_DIR];
    if (ownerPaths.some(value => typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value))) {
      const required = ownerRequirement === '1' ? 'owner' : 'store';
      throw new Error(`Required manual-feed ${required} settings unavailable. Check project configuration.`);
    }
  }
  // ponytail: a configured project owner cannot be silently changed by inheritance.
  if (Object.entries(declaredOwnerSettings).some(([key, value]) => value && process.env[key] !== value)) {
    throw new Error('Project owner settings conflict with the inherited environment. Stop the existing owner and review the project configuration.');
  }
  // ponytail: the manual-feed pilot cannot start without an explicit owner.
  const lockPath = process.env.LUMINA_WRITER_LOCK_FILE;
  if (process.env.LUMINA_MANUAL_FEEDS_DIR && !lockPath) {
    throw new Error('Manual feeds require a shared writer lock.');
  }
  // All writers and backup must use the same stable inode.
  if (lockPath) {
    require('./runtime/writerOwnership.js').acquireWriterOwnership(
      lockPath, ownerRequirement === '1' ? { existingOnly: true } : undefined
    );
  }
  const express = require('express');
  const compression = require('compression');
  const { BROTLI_PARAM_QUALITY } = require('node:zlib').constants;
  const http = require('http');
  const { Server } = require('socket.io');
  const { createAccessBoundary } = require('./accessBoundary.js');
  const path = require('path');
  const os = require('os');
  const config = require('./config/configLoader.js');
  const { createRecrawlJobService, executeRecrawlPass } = require('./jobs/recrawl.js');
  const { createJobFailure } = require('./jobs/jobService.js');
  const { createImageAnalysisRunner, createVisionAnalysisJobService } = require('./jobs/visionAnalysis.js');

  // Modular config and service imports
  const { screensaverState, buildFeedConfigsFromKeywords } = require('./config/state.js');
  const { defaultCuratedCollections, saveCuratedCollections: writeCuratedCollections } = require('./config/collections.js');
  const { loadCollectionsSnapshot, createInitialCollectionsSnapshot, readPhotoCuration, isValidLocalReferenceTree, isSafeCrawlSnapshot, hasDuplicateCollectionUrls, commitPhotoCuration, commitOccurrenceCuration, prepareLocalReference, occurrenceRuntimeFeeds, exportLocalPoolMetadata, exportPrivatePhotoNotes } = require('./config/collectionsCodec.js');
  const { publishOccurrenceCuration, readOccurrenceView } = require('./runtime/occurrencePublication.js');
  const {
    createActiveCategoryDispatcher,
    loadActiveCategories,
    normalizeActiveCategories,
    saveActiveCategories
  } = require('./config/activeCategories.js');
  const { createPhotoCommentStore, inspectPhotoCommentSource } = require('./services/photoComments.js');
  const { GOOGLE_PHOTO_PROXY_PREFIX, GOOGLE_IDENTITY_BASE_VETO, sameGoogleSource, googleSourceKey, getGooglePhotoMediaItemId, getRootRelativeGoogleProxyId, getPossibleGoogleProxyId } = require('./domain/googlePhotoProxy.js');
  // ponytail: one strict observation protects recovery and local preparation.
  /** @param {{url?:string,googleBaseUrl?:unknown}} row */
  const baseVetoKey = row => {
    const derived = Reflect.get(row,GOOGLE_IDENTITY_BASE_VETO);
    if (derived !== undefined && typeof derived !== 'string') throw new Error('Google source observation unavailable.');
    return derived === undefined ? googleSourceKey(row.googleBaseUrl) : derived;
  };
  /** @param {string} url @param {Array<{url:string,googleBaseUrl?:string,identitySourceUrls?:string[]}|null>} rows */
  const googleOwnersForUrl = (url, rows) => {
    const items = rows.flatMap(row => {
      if (!row) throw new Error('Google source observation unavailable.');
      baseVetoKey(row);
      // The downstream writer accepts plain enumerable data only.
      return [{...row}, ...((row.identitySourceUrls || []).some(alias => sameGoogleSource(url,alias)) ? [{url}] : [])];
    });
    const key = googleSourceKey(url);
    // A projected base is a veto, never a synthetic external editing grant.
    return {items, possibleGoogleAlias:Boolean(key) && !items.some(row => row.url === url)
      && rows.some(row => row && baseVetoKey(row) === key)};
  };
  const { createDomainDispatcher } = require('./domain/dispatch.js');
  const { GENERATION_CAPABILITY } = require('./domain/photoCuration.js');
  const { getMutationGeneration } = require('./config/atomicFile.js');
  const { applyPoolPolicy } = require('./domain/poolRetention.js');
  const { preservesReferencedCrawlRows } = require('./domain/crawlRebase.js');
  const {
    buildBalancedFeed,
    photoVisibilityExclusion,
    filterPhotosForTime,
    selectSmartPhotoFromFeed,
    isTimeInSchedule
  } = require('./domain/selectors.js');
  const { syncLegacySnapshot, publicSnapshot } = require('./domain/snapshot.js');
  const { createStatePublisher } = require('./statePublisher.js');
  const { createActiveFeedRuntime, splitCategorySelection } = require('./runtime/activeFeed.js');
  const { createPoolScheduleRuntime } = require('./runtime/poolSchedule.js');
  const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
  const { createIdleDaemonRuntime, getNextScreensaverState } = require('./runtime/idleDaemon.js');
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const {
    getGnomeIdleTime,
    isAudioPlaying,
    isSessionInhibited,
    launchChromiumKiosk,
    setCpuGovernor
  } = require('./services/system.js');
  const {
    resolveActiveLocation,
    classifyWeatherCode,
    fetchWeatherForecast
  } = require('./services/weather.js');
  const googlePhotos = require('./services/googlePhotos.js');
  const { analyzeNewsRss } = require('./services/sentiment.js');
  const { createEcowittRuntime } = require('./services/ecowitt.js');
  const { createSensorHistoryStore, environmentDeviceKey, indoorHistoryQuery, selectIndoorTrend, selectIndoorSparkline } = require('./services/sensorHistory.js');
  const { saveLocalConfigPatch } = require('./config/localSettings.js');
  const { createSensorPlatform } = require('./services/sensorPlatform.js');
  const {
    decodeEnvironmentSettings,
    normalizeEnvironmentSettings,
    projectLegacySettings,
    toRuntimeSettings,
    validateEnvironmentSettings
  } = require('./domain/environmentSettings.js');
  const { crawlAllCollections } = require('./services/crawler.js');
  const {
    curry,
    pipe,
    prop,
    map,
    toLower,
    includes
  } = require('./utils/fn.js');

  // Global Weather Telemetry Cache
  let serverWeatherData = null;
  const getWeatherData = () => serverWeatherData;
  const setWeatherData = (data) => { serverWeatherData = data; };
  const rootDir = path.join(__dirname, '..');
  /** @type {'constructed' | 'running' | 'stopped'} */
  let lifecycle = 'constructed';
  const isApplicationActive = () => lifecycle !== 'stopped';
  /** @type {Promise<void> | null} */
  let stopping = null;
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const timeouts = new Set();
  /** @type {Set<ReturnType<typeof setInterval>>} */
  const intervals = new Set();
  const ownedTimeout = (run, delay) => {
    const handle = setTimeout(() => {
      timeouts.delete(handle);
      if (lifecycle === 'running') run();
    }, delay);
    timeouts.add(handle);
    return handle;
  };
  const ownedInterval = (run, delay) => {
    const handle = setInterval(() => { if (lifecycle === 'running') run(); }, delay);
    intervals.add(handle);
    return handle;
  };

  /** @type {import('./services/sensorHistory.js').SensorHistoryStore|null} */
  let sensorHistoryStore = null;
  const openSensorHistory = () => {
    if (config.sensorHistory?.enabled !== false) {
      try {
        sensorHistoryStore = createSensorHistoryStore({
          databasePath: process.env.NODE_ENV === 'test'
            ? ':memory:'
            : path.resolve(rootDir, config.sensorHistory?.databasePath || 'sensor_history.db')
        });
      } catch (error) {
        console.warn(`Sensor history disabled: ${error.message}`);
      }
    }
  };
  const recordSensorReading = (environment) => {
    try {
      return sensorHistoryStore?.record({ environment: { ...environment, device: environmentDeviceKey(environmentSettings) }, weather: getWeatherData() });
    } catch (error) {
      console.warn(`Sensor history write skipped: ${error.message}`);
      return null;
    }
  };
  let environmentSettings = normalizeEnvironmentSettings(config.ecowitt);
  const persistedEcowittRuntime = createEcowittRuntime({
    settings: toRuntimeSettings(environmentSettings),
    onReading: recordSensorReading
  });
  const sensorPlatform = createSensorPlatform({
    adapters: [{
      id: 'ecowitt-gw1200',
      label: 'Ecowitt GW1200',
      capabilities: ['temperature', 'humidity', 'pressure', 'gateway-payload'],
      read: persistedEcowittRuntime.readEnvironment,
      start: persistedEcowittRuntime.start,
      stop: persistedEcowittRuntime.stop,
      validateSettings: persistedEcowittRuntime.validateSettings,
      updateSettings: persistedEcowittRuntime.updateSettings
    }]
  });
  const updateEcowittSettings = (payload) => {
    const nextSettings = decodeEnvironmentSettings(environmentSettings, payload);
    // ponytail: one current update shape; persisted flat settings still load.
    if (!nextSettings) return { valid: false, error: 'Sensor settings must include a device catalogue and active selection.' };
    const validation = validateEnvironmentSettings(nextSettings, {
      adapterIds: sensorPlatform.describe().map(({ id }) => id),
      validateDevice: sensorPlatform.validateSettings
    });
    if (!validation.valid) return validation;

    const runtimeResult = sensorPlatform.updateSettings('ecowitt-gw1200', toRuntimeSettings(nextSettings));
    if (!runtimeResult.valid) return runtimeResult;

    environmentSettings = nextSettings;
    config.ecowitt = projectLegacySettings(environmentSettings);
    saveLocalConfigPatch({ configPath: path.join(rootDir, 'config.json'), patch: { ecowitt: config.ecowitt } });
    return { valid: true, settings: config.ecowitt };
  };

  const PORT = config.port ?? 5000;
  const access = createAccessBoundary({ getPort: () => server.address?.()?.port ?? PORT, remote: process.env.LUMINA_REMOTE_ORIGIN });
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    allowRequest: (req, done) => done(null, access.allows(req))
  });
  io.engine.use(access.middleware);
  const statePublisher = createStatePublisher({ io, readSnapshot: () => publicSnapshot(screensaverState) });

  app.use(access.middleware);
  // ponytail: compress large HTTP state and pool responses, not socket or media traffic.
  app.use(['/api/state', '/api/pools'], (_req, res, next) => { res.vary('Accept-Encoding'); next(); },
    compression({
      level: 1, brotli: { params: { [BROTLI_PARAM_QUALITY]: 1 } }, threshold: 64 * 1024,
      filter: (req, res) => {
        // The encoded GET length is unknown when HEAD sends its headers.
        if (req.method === 'HEAD') res.removeHeader('Content-Length');
        return compression.filter(req, res);
      }
    }));
  app.use(express.json());
  // ponytail: parser diagnostics can contain submitted private text; stop them before default logging.
  app.use((error, req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const gallery = req.method === 'POST' && ['/api/admin/permanent-gallery', '/api/admin/permanent-gallery-selection'].includes(path);
    const apiParserError = (path === '/api' || path.startsWith('/api/')) && ['entity.parse.failed', 'entity.too.large',
      'charset.unsupported', 'encoding.unsupported'].includes(error?.type);
    if (!gallery && !apiParserError) return next(error);
    res.setHeader('Cache-Control', 'no-store');
    const status = error?.status === 413 ? 413 : !gallery && error?.status === 415 ? 415 : 400;
    return res.status(status).json({error:gallery ? 'Invalid gallery request.' : 'Invalid JSON request.'});
  });

  // Serve client built static production files
  app.use(express.static(path.join(rootDir, 'client/dist')));

  // Curated collections persistence loader
  const jsonPath = path.join(rootDir, 'curated_collections.json');
  const photoComments = createPhotoCommentStore({ jsonPath });
  const loadedCollectionsSnapshot = loadCollectionsSnapshot({
    jsonPath,
    defaultCollections: defaultCuratedCollections,
    defaultState: screensaverState,
    buildFeedConfigsFromKeywords
  });
  let curatedCollections = loadedCollectionsSnapshot.collections;
  // ponytail: this lifetime cannot safely save a fallback snapshot over a repaired file.
  const collectionLoadFailed = Object.prototype.hasOwnProperty.call(loadedCollectionsSnapshot, 'parseError');
  let collectionWriteUncertain = false;
  const requireLoadedCollection = () => {
    if (collectionLoadFailed) throw new Error('Saved collection did not load. Resolve the load problem and restart Lumina before editing.');
    if (collectionWriteUncertain) throw Object.assign(new Error('Local reference save was not confirmed. Restart Lumina before editing.'), {code:'local-reference-restart-required'});
  };
  const saveCuratedCollections = (collections, state, options = {}) => {
    requireLoadedCollection();
    return writeCuratedCollections(collections, state, options);
  };

  if (collectionLoadFailed) {
    console.error('Saved collection failed to load. Local collection saves are blocked until the load problem is resolved and Lumina restarts.');
  } else if (!loadedCollectionsSnapshot.needsInitialFile) {
    console.log('Successfully loaded persisted curated collections from file!');
  }

  if (loadedCollectionsSnapshot.duplicatesDetected) {
    console.warn('Duplicate photo URLs were retained in memory. Collection saves are refused until duplicates are resolved.');
  }

  const {
    persistedState: {
      widgets,
      searchKeywords,
      feedConfigs,
      poolPolicies,
      autoLocation,
      manualLocation,
      visionConfig,
      scaleMode,
      unratedPlaybackWeight,
      splitPortrait,
      splitCropPercent,
      excludedKeywords
    }
  } = loadedCollectionsSnapshot;

  Object.assign(screensaverState, {
    widgets,
    searchKeywords,
    feedConfigs,
    poolPolicies,
    autoLocation,
    manualLocation,
    visionConfig,
    scaleMode,
    unratedPlaybackWeight,
    splitPortrait,
    splitCropPercent,
    excludedKeywords
  });

  const hasWord = includes;

  // Curried checker that matches a list of keywords against the lowercase photo title
  const titleHasKeyword = curry((keywords, photo) => {
    const titleText = pipe(prop('title'), toLower)(photo);
    return keywords.some(word => hasWord(word, titleText));
  });

  // Composable curried checkers partially executed with specific weather lexicon arrays
  const isNightPhoto = titleHasKeyword(['night', 'dark', 'twilight', 'midnight', 'stars', 'moon', 'sunset', 'evening', '3 am', 'eclipse', 'space', 'nebula', 'stardust']);
  const isRainPhoto = titleHasKeyword(['rain', 'rainy', 'wet', 'storm', 'water', 'dewy', 'jungle', 'stream', 'lake', 'puddle', 'drizzle']);
  const isSunnyPhoto = titleHasKeyword(['sun', 'sunny', 'clear', 'bright', 'golden', 'morning', 'summer', 'daylight', 'drenched', 'warm']);
  const isCloudyPhoto = titleHasKeyword(['mist', 'cloud', 'cloudy', 'fog', 'foggy', 'mist-veiled', 'misty', 'hazy', 'overcast', 'moody', 'shadow', 'pale', 'eerie', 'familiar', 'empty', 'silent', 'deserted', 'abandoned', 'quiet']);
  const isSnowyPhoto = titleHasKeyword(['snow', 'snowy', 'winter', 'ice', 'frozen', 'cold', 'alpine']);

  /**
   * 🏷&zwj; classifyAtmosphere
   * Curried classifier mapping title keywords to environmental attributes.
   */
  const classifyAtmosphere = curry((defaultIsNight, photo) => ({
    isNight: photo.isNight ?? (defaultIsNight || isNightPhoto(photo)),
    isRain: photo.isRain ?? isRainPhoto(photo),
    isSunny: photo.isSunny ?? isSunnyPhoto(photo),
    isCloudy: photo.isCloudy ?? isCloudyPhoto(photo),
    isSnowy: photo.isSnowy ?? isSnowyPhoto(photo)
  }));

  /**
   * 🏷&zwj; tagSinglePhoto
   * Curried decorator that applies rating, isBroken, and classification to a photo.
   */
  const tagSinglePhoto = curry((defaultIsNight, photo) => ({
    ...photo,
    source: photo.source || 'curated',
    rating: photo.rating === undefined ? null : photo.rating,
    isBroken: photo.isBroken ?? false,
    ...classifyAtmosphere(defaultIsNight, photo)
  }));

  /**
   * 🏷&zwj; tagPhotosWithKeywords
   * Declarative mapper that applies tagSinglePhoto to a photo list.
   */
  function tagPhotosWithKeywords(photos, defaultIsNight = false) {
    return map(tagSinglePhoto(defaultIsNight), photos);
  }

  // Initial auto-tagging setup
  Object.entries(curatedCollections).forEach(([category, photos]) => {
    curatedCollections[category] = tagPhotosWithKeywords(photos, category === 'Cosmic Space');
  });

  // ponytail: the private owner is absent unless explicitly configured.
  // A configured owner can supply manual-feed reads and eligible playback.
  let manualFeedStore = null;
  let onManualPlaybackChange = async _id => {};
  let readManualProjection = () => ({ collections: {} });
  let readManualGallery = () => ({ scopes: [], photos: [] });
  let withManualReferenceInventory;
  let isManualCategory = _value => false;
  if (process.env.LUMINA_MANUAL_FEEDS_DIR) {
    const fs = require('fs');
    const manualDirectory = process.env.LUMINA_MANUAL_FEEDS_DIR;
    const { openPrivateManualFeedStore, isManualFeedId } = require('./services/manualFeedStore.js');
    isManualCategory = value => typeof value === 'string' && value.startsWith('manual:') && isManualFeedId(value.slice(7));
    const selectedManualIds = () => [...new Set(splitCategorySelection(screensaverState.currentCategory)
      .filter(isManualCategory).map(category => category.slice(7)))];
    const manualOwnerUnavailable = () => Object.assign(new Error('Manual feed owner unavailable.'), {code:'owner-unavailable'});
    /** @param {string[]} selected */
    const requiresStore = selected => storeExpectation === '1' || selected.length > 0;
    const { createManualFeedService } = require('./services/manualFeedService.js');
    const { createManualFeedRouter } = require('./manualFeedRoutes.js');
    let owner;
    const getManualFeedOwner = ({ existingOnly = false } = {}) => {
      if (lifecycle === 'stopped') throw new Error('Manual feeds unavailable.');
      if (owner) return owner;
      const selected = selectedManualIds();
      const store = openPrivateManualFeedStore(manualDirectory, { existingOnly: existingOnly || requiresStore(selected) });
      if (!store && requiresStore(selected)) throw manualOwnerUnavailable();
      if (!store) return null;
      try {
        owner = createManualFeedService({ store, inspectCachedMedia: id => googlePhotos.inspectLocalMedia(id),
        confirmLocalReference: (reference, observation) => {
          const row = curatedCollections[observation?.pool]?.[observation?.position];
          if (!row || row.localReferenceId !== reference.id || typeof row.url !== 'string') return false;
          const view = readOccurrenceView({...curationContext(row.url,{localReferenceOnly:true}),url:row.url},readPhotoCuration);
          // The exact runtime ID and position above are covered by editable's
          // full saved/runtime comparison; its public row list is bounded to 20.
          return view.editable;
        }, confirmLocalCollection: () => localCollectionMatchesDisk(), confirmLocalMissing: reference => {
          if (collectionLoadFailed || collectionWriteUncertain) return false;
          const options = {jsonPath,collections:curatedCollections,normalizeFeeds:normalizeLocalFeeds};
          const {snapshot} = readPhotoCuration({...options,url:'__local_missing_reference_check__'});
          const runtime = occurrenceRuntimeFeeds(options.collections,options.normalizeFeeds);
          const saved = occurrenceRuntimeFeeds(snapshot.feeds,options.normalizeFeeds);
          if (!runtime || !saved || !require('node:util').isDeepStrictEqual(runtime,saved)) return false;
          const {resolveManualMembers}=require('./domain/manualFeedIdentity.js');
          return resolveManualMembers([reference],{local:{status:'available',collections:saved}})[0]?.status === 'missing';
        }, canDeleteFeed: id => {
          const category = `manual:${id}`;
          if (splitCategorySelection(screensaverState.currentCategory).includes(category)) return false;
          try {
            const saved = JSON.parse(fs.readFileSync(activeCategoriesPath, 'utf8'));
            return !normalizeActiveCategories(saved, Object.keys(curatedCollections), initialCategory, isManualCategory).includes(category);
          } catch (error) {
            // A missing choice falls back at startup; an unreadable choice is uncertain.
            return error?.code === 'ENOENT';
          }
        }, previewVisibility: (id, rows) => {
          const category = `manual:${id}`;
          const visible = combineFeedsBalanced([category], curatedCollections,
            { ...getExternalCollections({readOnly:true, requestedCategories:[category]}), [category]:rows });
          const remainingUrls = new Set(visible.map(photo => photo.url));
          const reasons = rows.reduce((counts, photo) => {
            // ponytail: consume each visible URL once, matching playback deduplication.
            const reason = photoVisibilityExclusion(photo, screensaverState.excludedKeywords)
              ?? (remainingUrls.delete(photo.url) ? null : 'other');
            return reason ? { ...counts, [reason]:(counts[reason] ?? 0) + 1 } : counts;
          }, {});
          // Schedule failures must not hide the independent visibility result.
          let scheduledCount = null;
          try { scheduledCount = filterPhotosForTime(visible, new Date()).length; } catch { /* unavailable */ }
          return { count:visible.length, reasons, scheduledCount };
        }, observeOwners: ({ skipGoogle = false, preserveMembership = false, includeSourceAliases = false } = {}) => {
          let google = { status: 'unavailable' };
          if (!skipGoogle) {
            try { google = { status: 'available', items: googlePhotos.getCachedMediaItemsForIdentity({ preserveMembership, includeSourceAliases, ...(includeSourceAliases ? {requireDistinctIdentityKeys:true} : {}) }) }; }
            catch { /* unavailable is explicit to the resolver */ }
          }
          return { local: collectionLoadFailed || collectionWriteUncertain ? { status: 'unavailable' } : { status: 'available', collections: curatedCollections }, google };
        } });
        owner.prepareLocalSelection = selection => {
          if (!selection || typeof selection.scope !== 'string' || !selection.scope.startsWith('local:')
            || !selection.scope.slice(6) || typeof selection.url !== 'string'
            || (selection.existingOnly !== undefined && selection.existingOnly !== true)
            || (selection.existingOnly === true && selection.occurrence !== undefined)
            || Object.keys(selection).some(key => !['scope','url','existingOnly','occurrence'].includes(key))) {
            throw Object.assign(new Error('Invalid local selection.'), {code:'invalid'});
          }
          requireLoadedCollection();
          const existingOnly = selection.existingOnly === true;
          // A non-assigning lookup remains usable for removing or moving an existing reference.
          const google = existingOnly ? [] : googlePhotos.getCachedMediaItemsForIdentity({preserveMembership:true,includeSourceAliases:true,requireDistinctIdentityKeys:true});
          const context = curationContext(selection.url,{localReferenceOnly:existingOnly,referencePreparation:true});
          const withLocalReferenceInventory = callback => store.withLocalReferenceInventory(inventory => {
            const prepared = callback(inventory);
            if (prepared?.status === 'unconfirmed') {
              // Keep the pause before SQLite admission ends; the JSON write may have landed.
              collectionWriteUncertain = true;
              throw new Error('Local reference save unconfirmed.');
            }
            if (prepared) {
              try {
                const pool = selection.scope.slice(6), rows = prepared.collections[pool];
                curatedCollections[pool] = rows;
                if (curatedCollections[pool] !== rows) throw new Error('Local reference publication unconfirmed.');
              } catch (error) {
                collectionWriteUncertain = true;
                throw error;
              }
            }
            return prepared;
          });
          let result;
          try {
            const observed = existingOnly ? {items:[],possibleGoogleAlias:false} : googleOwnersForUrl(selection.url,google);
            result = prepareLocalReference({...context,
              googleProxy:!existingOnly && (context.googleProxy || Boolean(getRootRelativeGoogleProxyId(selection.url))),
              externalCollections:existingOnly ? {} : {'Google Photos':observed.items},
              possibleGoogleAlias:observed.possibleGoogleAlias, externalSourcesComplete:true,
              existingOnly, withLocalReferenceInventory},
            {url:selection.url,pool:selection.scope.slice(6),...(selection.occurrence !== undefined ? {occurrence:selection.occurrence} : {})});
          } catch (error) {
            if (collectionWriteUncertain) {
              try { emitStateSync(); } catch { /* the initiating response still reports the pause */ }
              requireLoadedCollection();
            }
            throw error;
          }
          if (!result) throw Object.assign(new Error('Local selection requires review.'),{code:'unresolved-members'});
          const {resolveManualMembers}=require('./domain/manualFeedIdentity.js');
          const {createLocalOccurrenceSetObserver}=require('./domain/occurrenceCuration.js');
          const observed=resolveManualMembers([result.reference],{local:{status:'available',collections:curatedCollections}});
          const sourceExpected=createLocalOccurrenceSetObserver(curatedCollections)?.(observed);
          if (!sourceExpected) throw new Error('Local reference observation unavailable.');
          return {reference:result.reference,sourceExpected};
        };
        manualFeedStore = store;
        return owner;
      } catch (error) {
        store.close();
        throw error;
      }
    };
    // Selected feed IDs must exist before a consumer can act on the inventory.
    /** @param {NonNullable<ReturnType<typeof openPrivateManualFeedStore>>} store
     * @param {(...args:any[]) => any} callback @param {string[]} selected */
    const withSelectedManualInventory = (store, callback, selected) => {
      if (!selected.length) return store.withReferenceInventory(callback);
      let unavailable = false;
      const result = store.withReferenceInventory(
        /** @param {unknown} inventory @param {{read:(id:string) => unknown}} reader */
        (inventory, reader) => {
          try { unavailable = selected.some(id => !reader.read(id)); }
          catch { unavailable = true; }
          if (!unavailable) return callback(inventory, reader);
        });
      if (unavailable) throw manualOwnerUnavailable();
      return result;
    };
    // Observe without creating a store. The absent case is synchronous and
    // relies on the existing single-process writer owner, not a SQLite lock.
    withManualReferenceInventory = callback => {
      const selected = selectedManualIds();
      if (manualFeedStore) return withSelectedManualInventory(manualFeedStore, callback, selected);
      const existing = openPrivateManualFeedStore(manualDirectory, {existingOnly:true});
      if (!existing) {
        if (requiresStore(selected)) throw manualOwnerUnavailable();
        let admitted = true;
        const reader = {
          list: () => { if (!admitted) throw new Error('Reference admission ended.'); return {feeds:[],complete:true}; },
          read: () => { if (!admitted) throw new Error('Reference admission ended.'); return null; }
        };
        try {
          const result = callback({status:'available',complete:true,localIds:[],googleIds:[]}, reader);
          if (result && typeof result.then === 'function') {
            Promise.resolve(result).catch(() => {});
            throw new Error('The inventory callback must be synchronous.');
          }
          return result;
        } finally { admitted = false; }
      }
      try { return withSelectedManualInventory(existing, callback, selected); }
      finally { existing.close(); }
    };
    readManualProjection = selectedIds => {
      try {
        // ponytail: playback observation must not initialize a store.
        const current = getManualFeedOwner({ existingOnly: true });
        return current ? current.playbackSnapshot(selectedIds) : { collections: {} };
      } catch {
        return { collections: {} };
      }
    };
    readManualGallery = scope => {
      try {
        const current = getManualFeedOwner({ existingOnly: true });
        return current ? current.gallerySnapshot(scope) : { scopes: [], photos: [] };
      } catch {
        return { scopes: [], photos: [], unavailable: true };
      }
    };
    const service = Object.fromEntries(['read', 'preview', 'create', 'prepareLocalSelection', 'resolveGoogleSelection', 'resolveManualSelection', 'readPlaybackControl', 'setPlaybackControl', 'rename', 'append', 'restoreMembers', 'removeMembers', 'replaceMissing', 'moveMember', 'deleteFeed']
      .map(method => [method, (...args) => getManualFeedOwner()[method](...args)]));
    // ponytail: listing is an observation, not store creation.
    service.list = () => getManualFeedOwner({ existingOnly: true })?.list() ?? { feeds: [], complete: true };
    // ponytail: an observation must not initialize a previously unopened store.
    service.inspectCache = id => {
      if (!owner) throw Object.assign(new Error('Manual feed owner unavailable.'), {code:'owner-unavailable'});
      return getManualFeedOwner().inspectCache(id);
    };
    app.use('/api/admin/manual-feeds', createManualFeedRouter({
      service, accessMiddleware: access.middleware, onPlaybackChange: id => onManualPlaybackChange(id)
    }));
  }

  // Reuse the configured writer owner; link reads never initialize the feed store.
  if (lockPath && process.env.LUMINA_MANUAL_FEEDS_DIR) {
    /** @type {any} */ let photoLinkRouter;
    app.use('/api/admin/photo-links', (/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) => {
      if (!photoLinkRouter) {
        const { createPhotoLinkRouter } = require('./photoLinkRoutes.js');
        const { createPhotoLinksStore, createPhotoLinksService } = require('./services/photoLinks.js');
        const owner = createPhotoLinksService({
          store:createPhotoLinksStore({jsonPath}),
          confirmLocalCollection:() => localCollectionMatchesDisk(curatedCollections,true),
          observeOwners:() => ({
            local:collectionLoadFailed || collectionWriteUncertain ? {status:'unavailable'}
              : {status:'available',collections:curatedCollections},
            google:{status:'available',items:googlePhotos.getCachedMediaItemsForIdentity({
              requireUnambiguousDocument:true, preserveMembership:true, includeSourceAliases:true
            })}
          })
        });
        const service = {...owner,
          link:(/** @type {unknown} */ input) => { requireLoadedCollection(); return owner.link(input); },
          unlink:(/** @type {unknown} */ id, /** @type {unknown} */ expected) => { requireLoadedCollection(); return owner.unlink(id, expected); }};
        photoLinkRouter = createPhotoLinkRouter({service, accessMiddleware:access.middleware, isActive:isApplicationActive});
      }
      return photoLinkRouter(req, res, next);
    });
  }

  // Snapshot references before network I/O; recheck under admission at publication.
  const crawlCollections = withManualReferenceInventory
    ? (rows, configs, keywords, excluded, policies) => {
        let ids;
        try { ids = withManualReferenceInventory(inventory => inventory.localIds); }
        catch { throw createJobFailure('manualFeedInventoryUnavailable'); }
        return crawlAllCollections(rows, configs, keywords, excluded, policies, undefined, {protectedLocalIds:ids});
      } : crawlAllCollections;
  const withCrawlPublication = (current, updated, publish) => {
    if (!withManualReferenceInventory) return publish();
    let started = false, publishFailed = false, publishError, accepted;
    try {
      accepted = withManualReferenceInventory(inventory => {
        if (hasDuplicateCollectionUrls(current) || hasDuplicateCollectionUrls({...current,...updated})) return false;
        if (inventory.localIds.length) {
          try {
            const saved = readPhotoCuration({jsonPath,url:'__manual_retention_observation__',collections:current});
            const runtime = occurrenceRuntimeFeeds(current,normalizeLocalFeeds);
            const disk = occurrenceRuntimeFeeds(saved.snapshot.feeds,normalizeLocalFeeds);
            if (!isValidLocalReferenceTree(saved.raw,saved.snapshot.feeds)
              || !isSafeCrawlSnapshot(saved.raw,saved.snapshot,current,screensaverState,normalizeLocalFeeds)
              || !runtime || !disk || !require('node:util').isDeepStrictEqual(runtime,disk)) return false;
          } catch { return false; }
        }
        if (!preservesReferencedCrawlRows(current, updated, inventory.localIds)) return false;
        started = true;
        try { publish(); } catch (error) { publishFailed = true; publishError = error; throw error; }
        return true;
      });
    } catch {
      if (publishFailed) throw publishError;
      throw createJobFailure(started ? 'collectionsUnconfirmed' : 'manualFeedInventoryUnavailable');
    }
    if (accepted !== true) throw createJobFailure('manualFeedRetentionConflict');
  };

  const initialCategory = Object.keys(curatedCollections)[0] ?? 'Scenic Nature';
  const activeCategoriesPath = path.join(rootDir, 'active_categories.json');
  const startupCategories = process.env.NODE_ENV === 'test'
    ? [initialCategory]
    : loadActiveCategories({
        path: activeCategoriesPath,
        availableCategories: Object.keys(curatedCollections),
        fallbackCategory: initialCategory,
        ...(process.env.LUMINA_MANUAL_FEEDS_DIR ? { retainUnavailable: isManualCategory } : {})
      });
  screensaverState.currentCategory = startupCategories.join(',');
  const initialPhotos = combineFeedsBalanced(startupCategories, curatedCollections);
  screensaverState.photosList = initialPhotos;
  screensaverState.activePhoto = initialPhotos[0] ?? null;
  screensaverState.hasUseApiToken = Boolean(readEnvVar('USEAPI_TOKEN'));
  screensaverState.hasTumblrApiKey = Boolean(readEnvVar('TUMBLR_API_KEY'));

  /**
   * 🔄 combineFeedsBalanced
   * Combines active image feeds using a balanced round-robin interleave layout.
   */
  function combineFeedsBalanced(categories, collections, externalCollections = undefined) {
    return buildBalancedFeed({
      selectedCategories: categories,
      collections,
      externalCollections: externalCollections ?? getExternalCollections(process.env.LUMINA_MANUAL_FEEDS_DIR ? { requestedCategories: categories } : undefined),
      excludedKeywords: screensaverState.excludedKeywords
    });
  }

  /** @param {{readOnly?:boolean, requestedCategories?:unknown}|undefined} [cacheOptions] */
  function getExternalCollections(cacheOptions = undefined) {
    const { requestedCategories, ...otherOptions } = cacheOptions ?? {};
    const legacyOptions = requestedCategories === undefined ? cacheOptions : Object.keys(otherOptions).length ? otherOptions : undefined;
    // ponytail: viewing a feed observes the cache without rewriting source evidence.
    const googleOptions = { ...legacyOptions, readOnly: true };
    const googlePhotosPolicy = screensaverState.poolPolicies?.['Google Photos'];
    const googlePhotosItems = applyPoolPolicy(new Date(), googlePhotosPolicy)(
      googlePhotos.getCachedMediaItems(googleOptions)
    );

    // Include explicit next selection so the reducer receives its real members.
    const selected = splitCategorySelection(screensaverState.currentCategory).filter(isManualCategory);
    const requested = splitCategorySelection(requestedCategories).filter(isManualCategory);
    const selectedIds = [...new Set([...selected, ...requested])].map(category => category.slice(7));
    const manual = readManualProjection(selectedIds).collections;
    // Keep a selected missing/disabled manual owner registered and empty; it
    // must not fall through to an unrelated local pool.
    const placeholders = Object.fromEntries(selected.filter(name => !Object.hasOwn(manual, name)).map(name => [name, []]));
    return {
      'Google Photos': googlePhotosItems.map((photo) => ({ ...photo, category: 'Google Photos' })),
      ...manual,
      ...placeholders
    };
  }

  const activeFeedRuntime = createActiveFeedRuntime({
    state: screensaverState,
    collections: curatedCollections,
    getExternalCollections
  });

  const getActiveCategories = activeFeedRuntime.getActiveCategories;

  /**
   * 🎯 selectWeightedRandomPhoto
   * Chooses an active pool uniformly, then applies mood and rating preferences
   * within that pool. Rating=1 photos remain excluded.
   */
  function selectWeightedRandomPhoto(photos, currentPhotoUrl = null, direction = 'next') {
    const currentPhoto = photos.find((photo) => photo.url === currentPhotoUrl);
    return selectSmartPhotoFromFeed({
      photos,
      currentPhotoUrl,
      previousCategory: currentPhoto?.category ?? null,
      direction,
      excludedKeywords: screensaverState.excludedKeywords,
      alignWeather: screensaverState.alignWeather,
      physicalMatch: screensaverState.physicalWeather?.weatherMatch ?? 'Cloudy',
      newsMatch: screensaverState.newsSentiment?.weatherMatch ?? 'Cloudy',
      alignTimeOfDay: screensaverState.alignTimeOfDay,
      isNight: serverWeatherData?.current
        ? serverWeatherData.current.is_day === 0
        : (() => {
            const hour = new Date().getHours();
            return hour >= 18 || hour < 6;
          })(),
      nightPercentage: screensaverState.nightPercentage,
      unratedPlaybackWeight: screensaverState.unratedPlaybackWeight
    });
  }

  /**
   * 🎯 getSmartPhoto
   * Dynamic weighted select algorithm mapping physical weather & news sentiment to wallpaper lists,
   * resolved through a Cumulative Distribution Function (CDF) rating-weighted engine.
   */
  function getSmartPhoto(direction = 'next') {
    const list = screensaverState.photosList;
    if (!list?.length) return null;
    const currentPhotoUrl = screensaverState.activePhoto?.url;
    return selectWeightedRandomPhoto(list, currentPhotoUrl, direction);
  }

  const { analyzeImageContent } = require('./services/vision.js');

  // ponytail: strict persistence is scoped to feed/analysis callers; other legacy effects keep their contract.
  const persistJobCollections = (collections, state, options = {}) => {
    try {
      return saveCuratedCollections(collections, state, { ...options, throwOnError: true, rejectDuplicateUrls: true,
        defaultCollections: defaultCuratedCollections, normalizeFeeds: normalizeLocalFeeds });
    } catch (error) {
      if (error?.code === 'DUPLICATE_COLLECTION_URLS') {
        throw createJobFailure('duplicateCollections');
      }
      throw createJobFailure('collectionsUnconfirmed');
    }
  };
  // Strict settings saves expose only fixed persistence failures to transports.
  const persistStrictSettings = (collections, state, previousCollections = collections) => {
    try {
      return saveCuratedCollections(collections, state, { throwOnError: true, rejectDuplicateUrls: true,
        previousCollections, defaultCollections:defaultCuratedCollections, normalizeFeeds:normalizeLocalFeeds });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'local-reference-restart-required') throw error;
      throw new Error(error?.code === 'DUPLICATE_COLLECTION_URLS'
        ? 'Duplicate photo URLs prevent this collection save. Changes may already be in memory.'
        : error?.code === 'COLLECTION_PHOTOS_CHANGED'
          ? 'Saved and running photos differ or are unavailable. Changes may be in memory; review before restarting.'
          : 'Collection changes may be in memory; saving could not be confirmed.');
    }
  };
  const triggerImageAnalysisBackground = createImageAnalysisRunner({
    collections: curatedCollections,
    analyzeImageContent,
    persistCollections: (collections) => persistJobCollections(collections, screensaverState),
    refreshActiveFeedIfIncluded: activeFeedRuntime.refreshActiveFeedIfIncluded,
    broadcastStateSync: emitStateSync,
    // Temporary server-side restriction; no remote setting can enable analysis.
    analysisRestricted: true,
    isActive: () => lifecycle !== 'stopped',
    getVisionConfig: () => screensaverState.visionConfig
  });

  // Subprocess State Management helpers for Sockets
  function emitStateSync() {
    syncLegacySnapshot(screensaverState, curatedCollections, getRuntimeContext());
    statePublisher.broadcast(publicSnapshot(screensaverState));
  }

  const environmentRefreshRuntime = createEnvironmentRefreshRuntime({
    state: screensaverState,
    collections: curatedCollections,
    activeFeedRuntime,
    jsonPath,
    setWeatherData,
    resolveActiveLocation,
    fetchWeatherForecast,
    classifyWeatherCode,
    analyzeSentiment: analyzeNewsRss,
    isActive: () => lifecycle !== 'stopped',
    crawlCollections,
    withCrawlPublication,
    persistCollections: persistJobCollections,
    broadcastStateSync: emitStateSync,
    triggerImageAnalysisBackground
  });

  const {
    updateFeedsDaily,
    updateNewsSentiment,
    updateServerWeather
  } = environmentRefreshRuntime;

  let notifyIdleActivity = () => {};

  // Kiosk publication must not read or rebuild unrelated feed/cache state.
  function emitKioskStateSync() {
    const { browserRunning, manualOverride } = kioskControlRuntime.getRuntimeContext();
    const flags = { screensaverActive: screensaverState.screensaverActive, browserRunning, manualOverride };
    Object.assign(screensaverState, flags);
    screensaverState.runtime = { ...screensaverState.runtime, ...flags };
    statePublisher.broadcast(publicSnapshot(screensaverState));
  }

  const kioskControlRuntime = createKioskControlRuntime({
    state: screensaverState,
    emitStateSync: emitKioskStateSync,
    getPort: () => PORT,
    isServerListening: () => server.listening,
    isActive: isApplicationActive,
    notifyActivity: () => notifyIdleActivity(),
    setCpuGovernor,
    launchChromiumKiosk
  });

  /** @param {{readOnly?:boolean, requestedCategories?:unknown}|undefined} [cacheOptions] */
  function getRuntimeContext(cacheOptions = undefined) {
    return {
      weather: serverWeatherData,
      ...kioskControlRuntime.getRuntimeContext(),
      collectionLoadFailed,
      collectionWriteUncertain,
      externalCollections: getExternalCollections(cacheOptions)
    };
  }

  const idleDaemonRuntime = createIdleDaemonRuntime({
    state: screensaverState,
    getRuntimeContext: kioskControlRuntime.getRuntimeContext,
    getIdleTime: getGnomeIdleTime,
    isAudioPlaying,
    isSessionInhibited,
    launchKioskBrowser: kioskControlRuntime.launchKioskBrowser,
    killKioskBrowser: kioskControlRuntime.killKioskBrowser,
    broadcastStateSync: emitKioskStateSync
  });

  notifyIdleActivity = idleDaemonRuntime.notifyActivity;

  function getLocalIpAddresses() {
    return Object.values(os.networkInterfaces())
      .flat()
      .filter(iface => iface?.family === 'IPv4' && !iface.internal)
      .map(iface => iface.address);
  }

  // Wire up modular controllers
  const triggerWeatherUpdate = async () => {
    serverWeatherData = null; // Clear cache
    await updateServerWeather();
  };

  const runCrawler = async ({ categories = [] } = {}) => {
    await executeRecrawlPass({
      state: screensaverState,
      collections: curatedCollections,
      crawlCollections,
      withCrawlPublication,
      persistCollections: persistJobCollections,
      buildActiveFeed: combineFeedsBalanced,
      getActiveCategories,
      broadcastStateSync: emitStateSync,
      triggerImageAnalysisBackground,
      categories,
      broadcast: false,
      isActive: () => lifecycle !== 'stopped'
    });
  };
  let recrawlJobService = null;
  let visionAnalysisJobService = null;
  const persistExternalPhotoMetadata = ({ url, metadata }) => {
    if (!googlePhotos.isGooglePhotoProxyUrl(url)) return null;
    try { return googlePhotos.updateCachedMediaItemMetadata(url, metadata || {}); }
    catch (error) {
      const code = error?.code;
      if (code !== 'GOOGLE_CACHE_UNSAFE_DOCUMENT' && code !== 'GOOGLE_CACHE_IDENTITY_AMBIGUOUS') throw error;
      console.warn(code === 'GOOGLE_CACHE_UNSAFE_DOCUMENT'
        ? 'Google Photos automatic metadata skipped: unsafe cache document.'
        : 'Google Photos automatic metadata skipped: ambiguous cache identity.');
      return null;
    }
  };
  const persistExternalPhotoEdit = ({ url, metadata }) => {
    try {
      const saved = googlePhotos.isGooglePhotoProxyUrl(url)
        ? googlePhotos.commitCachedMediaItemMetadata(url, metadata || {}) : null;
      if (!saved) throw new Error('External photo unavailable');
      return saved;
    } catch {
      throw new Error('External photo changes may be in memory; saving could not be confirmed.');
    }
  };

  /** @param {string} url */
  const normalizeLocalFeeds = feeds => Object.fromEntries(Object.entries(feeds).map(([category, rows]) =>
    [category, tagPhotosWithKeywords(rows, category === 'Cosmic Space')]));
  // Only a report's own fields on its exact photo may reconcile an earlier failed metadata write.
  /** @param {import('./domain/types').CollectionsState} feeds @param {{url:string,orientation?:unknown,width?:unknown,height?:unknown}} report */
  const normalizeMetadataComparison = (feeds, report) => {
    const fields = new Set(['orientation', ...Object.entries(report).filter(([key, value]) => ['width','height'].includes(key) && value !== undefined).map(([key]) => key)]);
    return Object.fromEntries(Object.entries(normalizeLocalFeeds(feeds)).map(([pool, rows]) => [pool,
      rows.map(photo => photo.url === report.url ? Object.fromEntries(Object.entries(photo).filter(([key]) => !fields.has(key))) : photo)]));
  };
  // ponytail: reuse the existing local-owner comparison for private Picker review.
  /** @param {import('./domain/types').CollectionsState} [collections] @param {boolean} [checkReferences] */
  const localCollectionMatchesDisk = (collections = curatedCollections, checkReferences = false) => {
    if (collectionLoadFailed || collectionWriteUncertain) return false;
    const options = {jsonPath,collections,normalizeFeeds:normalizeLocalFeeds};
    const {raw,snapshot} = readPhotoCuration({...options,url:'__local_collection_check__'});
    const runtime = occurrenceRuntimeFeeds(options.collections,options.normalizeFeeds);
    const saved = occurrenceRuntimeFeeds(snapshot.feeds,options.normalizeFeeds);
    return Boolean(runtime && saved && require('node:util').isDeepStrictEqual(runtime,saved)
      && (!checkReferences || isValidLocalReferenceTree(raw,snapshot.feeds)));
  };
  // A token observes the actual runtime occurrence, not just its editable
  // fields. Snapshot replacement is conservatively a conflict: the user can
  // refresh, but an anonymous replacement cannot inherit an old decision.
  const recoveryGenerations = new Map();
  const recoveryOccurrence = url => {
    const rows = Object.values(curatedCollections).flatMap(photos => photos.filter(photo => photo?.url === url));
    return rows.length === 1 ? rows[0] : null;
  };
  const recoveryGeneration = url => {
    const row = recoveryOccurrence(url), snapshot = JSON.stringify(row);
    let observation = recoveryGenerations.get(url);
    if (!observation || observation.row !== row || observation.snapshot !== snapshot) {
      if (!observation && recoveryGenerations.size >= 64) recoveryGenerations.delete(recoveryGenerations.keys().next().value);
      observation = {token:require('node:crypto').randomBytes(32).toString('hex'), row, snapshot};
      recoveryGenerations.set(url, observation);
    }
    return observation.token;
  };
  const rememberRecoveryCommit = payload => {
    if (payload.patch.isBroken !== false) return;
    const observation = recoveryGenerations.get(payload.url);
    if (observation?.token !== payload.expected.generation) return;
    const row = recoveryOccurrence(payload.url);
    observation.row = row;
    observation.snapshot = JSON.stringify(row);
    observation.committed = {revision:payload.expected.revision, signature:JSON.stringify({expected:payload.expected, patch:payload.patch})};
  };
  // A known alias vetoes local editing; an unreadable cache is not proof of sole ownership.
  /** @param {string} url */
  const curationGoogleObservation = url => {
    const items = googlePhotos.getCachedMediaItems({readOnly:true, includeUnavailable:true});
    // A re-entrant browse adapter can change local ownership; decide after it returns.
    const local = Object.values(curatedCollections).some(rows => Array.isArray(rows) && rows.some(row => row?.url === url));
    if (!local) return {items, possibleGoogleAlias:false};
    try {
      const identity = googlePhotos.getCachedMediaItemsForIdentity({includeSourceAliases:true, requireUnambiguousDocument:true});
      if (!Array.isArray(identity)) throw new Error('Google source observation unavailable.');
      const sources = Array.from(identity, row => {
        if (!row || typeof row.url !== 'string' || !row.url.startsWith(GOOGLE_PHOTO_PROXY_PREFIX)
          || (row.googleBaseUrl !== undefined && typeof row.googleBaseUrl !== 'string')
          || !Array.isArray(row.identitySourceUrls)) throw new Error('Google source observation unavailable.');
        const aliases = Array.from(row.identitySourceUrls);
        if (aliases.some(alias => typeof alias !== 'string')) throw new Error('Google source observation unavailable.');
        return {proxy:row.url, baseKey:baseVetoKey(row), aliases};
      });
      const key = googleSourceKey(url);
      /** @param {unknown} value */
      const matches = value => googleSourceKey(value) === key;
      // Strict identity rows use generated root-relative proxy URLs, whose keys are unchanged.
      return {items, possibleGoogleAlias:Boolean(key) && sources.some(({proxy,baseKey,aliases}) =>
        proxy === key || baseKey === key || aliases.some(matches))};
    } catch {
      // Preserve existing local-only/first-use behavior; the UI retains its uncertainty warning.
      return {items, possibleGoogleAlias:false};
    }
  };
  const curationContext = (url, {recovery = false, localReferenceOnly = false, referencePreparation = false} = {}) => {
    requireLoadedCollection();
    // Reference preparation has its own strict source check and same-assignment retry.
    const admitAliases = !recovery && !localReferenceOnly && !referencePreparation;
    const admissionGeneration = admitAliases ? getMutationGeneration() : undefined;
    const recoveryToken = recovery ? recoveryGeneration(url) : undefined;
    const earlyProxy = admitAliases && googlePhotos.isGooglePhotoProxyUrl(url);
    const google = localReferenceOnly ? {items:[], possibleGoogleAlias:false}
      // Recovery cannot treat an unreadable or deduplicated provider cache as proof of sole ownership.
      : recovery ? googleOwnersForUrl(url,googlePhotos.getCachedMediaItemsForIdentity({includeSourceAliases:true,requireDistinctIdentityKeys:true}))
        : admitAliases ? curationGoogleObservation(url)
          : {items:googlePhotos.getCachedMediaItems({readOnly:true, includeUnavailable:true}), possibleGoogleAlias:false};
    return {jsonPath, collections:curatedCollections, state:screensaverState, normalizeFeeds:normalizeLocalFeeds,
      batchUndoEnabled:Boolean(lockPath), recovery, recoveryGeneration:recoveryToken, admissionGeneration,
      externalCollections:localReferenceOnly ? {} : {'Google Photos':google.items},
      possibleGoogleAlias:google.possibleGoogleAlias,
      googleProxy:admitAliases ? earlyProxy : !localReferenceOnly && googlePhotos.isGooglePhotoProxyUrl(url)};
  };
  // Google edits remain local to the cache; URL aliases are possible owners, not identity proof.
  const readGooglePhotoCuration = url => {
    const local = readPhotoCuration({...curationContext(url,{localReferenceOnly:true}),url});
    const {current,aliases,playback:cachedPlayback} = googlePhotos.observeCachedPhotoCuration(url);
    const id = getGooglePhotoMediaItemId(url);
    const sourceKeys = new Set([url,...aliases].map(googleSourceKey).filter(Boolean));
    const sameSource = photo => typeof photo?.url === 'string'
      && (getPossibleGoogleProxyId(photo.url) === id || sourceKeys.has(googleSourceKey(photo.url)));
    const localLists = [...Object.values(local.snapshot.feeds),...Object.values(curatedCollections)];
    const mixed = localLists.some(rows => !Array.isArray(rows) || rows.some(sameSource));
    if (mixed) return {...current,editable:false,reason:'Mixed local and Google ownership is read-only.'};
    if (!Array.isArray(screensaverState.photosList)) {
      return {...current,editable:false,reason:'Playback state is unavailable. Refresh and review again.'};
    }
    const playback = [screensaverState.activePhoto,screensaverState.activeSecondPhoto,...screensaverState.photosList].filter(sameSource);
    const matches = photo => photo.url === url && photo.id === id && photo.source === 'google_photos';
    if (playback.some(photo => !matches(photo))) {
      return {...current,editable:false,reason:'Playback ownership is unclear. Refresh and review again.'};
    }
    if (playback.some(photo => photo.rating !== cachedPlayback.rating || photo.loved !== cachedPlayback.loved)) {
      return {...current,editable:false,reason:'Playback and saved Google metadata differ. Reload the active feed, then review again.'};
    }
    if (playback.length) {
      const external = getRuntimeContext({readOnly:true}).externalCollections;
      if (!Object.values(external).flat().some(matches)) {
        return {...current,editable:false,reason:'Playback source is unavailable. Refresh and review again.'};
      }
    }
    return lockPath && current.editable ? {...current,batchGuard:{capability:GENERATION_CAPABILITY,generation:getMutationGeneration()}} : current;
  };
  const { dispatchCommand, broadcastStateSync, refreshSnapshot } = createDomainDispatcher({
    state: screensaverState,
    collections: curatedCollections,
    // Policy and explicit display preference saves have narrow strict persistence/retry boundaries.
    persistCollections: saveCuratedCollections,
    // Keep automatic observations best-effort, but never hide a detected photo conflict.
    commitPhotoMetadataBeforeApply: true,
    persistPhotoMetadata: (collections, state, previousCollections = collections, report) => {
      const written = saveCuratedCollections(collections, state, {
        rejectDuplicateUrls:true, throwOnPhotoConflict:true, reportStatus:true, previousCollections, defaultCollections:defaultCuratedCollections,
        normalizeFeeds:report ? feeds => normalizeMetadataComparison(feeds, report) : normalizeLocalFeeds });
      if (written !== false) return written;
      // ponytail: a readback can reconcile a write that committed before its error.
      try { return localCollectionMatchesDisk(collections); } catch { return false; }
    },
    persistPhotoEdit: persistStrictSettings,
    commitLocalPhotoEdit: persistStrictSettings,
    commitExternalPhotoEdit: persistExternalPhotoEdit,
    commitPoolCreation: persistStrictSettings,
    commitPoolDeletion: persistStrictSettings,
    persistPhotoEditNoops: true,
    persistExternalPhotoEdit,
    persistPoolPolicy: persistStrictSettings,
    persistDisplayPreference: persistStrictSettings,
    persistEnvVars,
    io,
    publishSnapshot: statePublisher.broadcast,
    getRuntimeContext,
    launchKioskBrowser: kioskControlRuntime.launchKioskBrowser,
    killKioskBrowser: kioskControlRuntime.killKioskBrowser,
    setManualOverride: kioskControlRuntime.setManualOverride,
    onScreensaverIntent: idleDaemonRuntime.notifyActivity,
    getDisplayContext: kioskControlRuntime.getRuntimeContext,
    persistExternalPhotoMetadata,
    refreshActiveFeed: ({ categories } = {}) => activeFeedRuntime.refreshActiveFeedIfIncluded(categories),
    runCrawler,
    commitPhotoCuration: payload => {
      const recovery = payload.patch.isBroken === false;
      if (googlePhotos.isGooglePhotoProxyUrl(payload.url) && !recovery
        && typeof googlePhotos.observeCachedPhotoCuration === 'function'
        && typeof googlePhotos.commitCachedPhotoCuration === 'function') {
        const current = readGooglePhotoCuration(payload.url);
        if (!current.editable) return {...current,conflict:true};
        return googlePhotos.commitCachedPhotoCuration(payload,{batchUndoEnabled:Boolean(lockPath)}).current;
      }
      const context = curationContext(payload.url, {recovery});
      const observation = recoveryGenerations.get(payload.url);
      const signature = JSON.stringify({expected:payload.expected, patch:payload.patch});
      // A consumed observation may only confirm its own exact retry. A fresh
      // observation with a different revision can still make a new edit.
      if (recovery && observation?.committed && payload.expected.revision === observation.committed.revision
        && signature !== observation.committed.signature) return {url:payload.url, capability:'curated-fields-v1', conflict:true};
      return commitPhotoCuration(context, payload);
    },
    onRecoveryCommitted: rememberRecoveryCommit,
    onBrokenPhotoReport: url => { recoveryGenerations.delete(url); },
    savePhotoComment: ({ url, comment, expected, generation }) => {
      requireLoadedCollection();
      if (typeof generation !== 'string' || !/^[a-f0-9]{64}$/.test(generation)) throw new Error('Reload the comment before saving.');
      const {photo} = inspectPhotoCommentSource({collections:curatedCollections, googlePhotos}, url);
      if (!photo) throw new Error('Photo identity no longer available.');
      return photoComments.write(photo, comment, expected, generation);
    },
    startRecrawlJob: (payload) => recrawlJobService?.submit(payload),
    startVisionAnalysisJob: (payload) => visionAnalysisJobService?.submit(payload),
    triggerWeatherUpdate
  });

  onManualPlaybackChange = async id => {
    const selected = splitCategorySelection(screensaverState.currentCategory);
    if (selected.includes(`manual:${id}`)) {
      // Re-select the same explicit categories after the committed control change.
      await dispatchCommand({ type: 'select-categories', payload: { categories: selected } });
    }
  };

  const dispatchWithSelectionPersistence = createActiveCategoryDispatcher({
    dispatchCommand,
    save: (categories) => {
      if (process.env.NODE_ENV === 'test') return;
      try {
        saveActiveCategories({
          path: activeCategoriesPath,
          categories
        });
      } catch (error) {
        console.error('[Active Categories] Failed to persist selection:', error.message);
        throw new Error('Selection may have changed; saving the restart choice was not confirmed.');
      }
    }
  });
  /** @type {typeof dispatchWithSelectionPersistence} */
  const dispatchRemoteCommand = (command, env) => isApplicationActive()
    ? dispatchWithSelectionPersistence(command, env)
    : Promise.reject(new Error('Application is stopped.'));

  const poolScheduleRuntime = createPoolScheduleRuntime({
    state: screensaverState,
    collections: curatedCollections,
    dispatchCommand,
    log: console
  });

  recrawlJobService = createRecrawlJobService({
    state: screensaverState,
    collections: curatedCollections,
    io,
    crawlCollections,
    withCrawlPublication,
    persistCollections: persistJobCollections,
    buildActiveFeed: combineFeedsBalanced,
    getActiveCategories,
    broadcastStateSync,
    triggerImageAnalysisBackground,
    isActive: () => lifecycle !== 'stopped'
  });

  visionAnalysisJobService = createVisionAnalysisJobService({
    state: screensaverState,
    collections: curatedCollections,
    io,
    getActiveCategories,
    triggerImageAnalysisBackground
  });

  refreshSnapshot();

  require('./routes.js')({
    app,
    state: screensaverState,
    collections: curatedCollections,
    ...(process.env.LUMINA_MANUAL_FEEDS_DIR ? { getExternalCollections, isManualCategory, readManualGallery, withManualReferenceInventory } : {}),
    readLocalPoolExport: (/** @type {boolean} */ includePrivateComments) => exportLocalPoolMetadata({jsonPath,includePrivateComments}),
    readSavedPhotoNotes: () => exportPrivatePhotoNotes({jsonPath}),
    readPhotoComment: (photo) => photoComments.read(photo),
    readPhotoCommentForReview: (photo) => photoComments.readForReview(photo),
    readPhotoCommentKeysForReview: () => photoComments.reviewKeys(),
    readLocalGoogleIdsForReview: () => {
      if (!localCollectionMatchesDisk()) throw new Error('Local review owner unavailable.');
      return new Set(Object.values(curatedCollections).flatMap(rows => rows.map(row => getPossibleGoogleProxyId(row?.url))).filter(Boolean));
    },
    readGoogleForReview: id => googlePhotos.observeGoogleReviewOwners(id),
    readPhotoCommentKeys: () => photoComments.keys(),
    readPhotoCommentEntries: () => photoComments.entries(),
    readOccurrenceCuration: url => readOccurrenceView({...curationContext(url),url},readPhotoCuration),
    writeOccurrenceCuration: input => {
      if (!input || typeof input !== 'object' || typeof input.savedExpected !== 'string'
        || !/^[a-f0-9]{64}$/.test(input.savedExpected)) return null;
      const {savedExpected, ...request} = input;
      return publishOccurrenceCuration({state:screensaverState,collections:curatedCollections,
        context:getRuntimeContext({readOnly:true}),request,
        commit:payload => commitOccurrenceCuration({...curationContext(payload.url),savedExpected},payload),
        emit:(event,payload) => event === 'state-sync' ? statePublisher.broadcast(payload) : io.emit(event,payload)});
    },
    readPhotoCuration: (/** @type {string} */ url, recovery = false, allowGoogle = false) =>
      allowGoogle && !recovery && googlePhotos.isGooglePhotoProxyUrl(url)
        && typeof googlePhotos.observeCachedPhotoCuration === 'function'
        ? readGooglePhotoCuration(url) : readPhotoCuration({...curationContext(url, {recovery}), url}).current,
    getWeatherData,
    setWeatherData,
    getEnvironmentData: async () => {
      const device = environmentDeviceKey(environmentSettings);
      const locationBefore = { lat: getWeatherData()?.location?.lat, lon: getWeatherData()?.location?.lon };
      const reading = await sensorPlatform.read('ecowitt-gw1200');
      // Do not relabel an in-flight observation after a profile/connection edit.
      const environment = { ...(reading && typeof reading === 'object' ? reading : {}),
        device: device === environmentDeviceKey(environmentSettings) ? device : null };
      const weather = getWeatherData();
      const locationUnchanged = locationBefore.lat === weather?.location?.lat && locationBefore.lon === weather?.location?.lon;
      const comparableWeather = locationUnchanged ? weather : null;
      const now = Date.now(), query = indoorHistoryQuery(environment, now);
      try {
        const readings = query ? sensorHistoryStore?.history(query) || [] : [];
        return { ...environment, trend: selectIndoorTrend({ environment, weather: comparableWeather, readings, now }),
          sparkline: sensorHistoryStore ? selectIndoorSparkline({ environment, weather: comparableWeather, readings, now }) : { status: 'unavailable', samples: [] } };
      } catch (error) {
        console.warn('Indoor trend unavailable:', error instanceof Error ? error.message : String(error));
        return { ...environment, trend: null, sparkline: { status: 'error', samples: [] } };
      }
    },
    getEnvironmentHistory: query => sensorHistoryStore?.history(query) || [],
    getEnvironmentStats: query => sensorHistoryStore?.stats(query) || { summary: {}, daily: [] },
    exportEnvironmentHistory: query => sensorHistoryStore?.exportCsv(query) || '',
    getEnvironmentSettings: () => projectLegacySettings(environmentSettings),
    updateEnvironmentSettings: updateEcowittSettings,
    getEnvironmentAdapters: sensorPlatform.describe,
    io,
    port: PORT,
    dispatchCommand: dispatchRemoteCommand,
    broadcastStateSync,
    statePublisher
  });
  require('./sockets.js')({
    io,
    state: screensaverState,
    getLocalIpAddresses,
    port: PORT,
    dispatchCommand: dispatchRemoteCommand,
    broadcastStateSync,
    statePublisher,
    getLatestJobs: () => [
    recrawlJobService.getLatestJob(),
    visionAnalysisJobService.getLatestJob()
    ]
  });

  // ponytail: a port collision is not a reason to start a second data writer.
  const onServerError = err => {
    if (lifecycle !== 'running') return;
    console.error('Core Server Error:', err instanceof Error ? err.message : 'Unknown startup or listener error.');
    void stopServer().catch(error => console.error('Server cleanup failed:', error));
  };
  server.on('error', onServerError);

  const closeHttp = () => new Promise((resolve, reject) => {
    try {
      server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    } finally {
      server.closeAllConnections();
    }
  });

  /** Unconditional, retryable disposal of this constructed lifetime. @returns {Promise<void>} */
  function stopServer() {
    lifecycle = 'stopped';
    if (stopping) return stopping;
    const release = [
      ...[...timeouts].map(handle => () => { clearTimeout(handle); timeouts.delete(handle); }),
      ...[...intervals].map(handle => () => { clearInterval(handle); intervals.delete(handle); }),
      () => idleDaemonRuntime.stop(),
      () => poolScheduleRuntime.stop(),
      () => sensorPlatform.stop(),
      () => kioskControlRuntime.killKioskBrowser(true, { awaitCpuPolicy: true }),
      () => { if (sensorHistoryStore) { sensorHistoryStore.close(); sensorHistoryStore = null; } },
      () => { if (manualFeedStore) { manualFeedStore.close(); manualFeedStore = null; } },
      () => server.removeListener('error', onServerError),
      () => io.close(),
      closeHttp
    ];
    // Start every teardown even when another rejects. No failed cleanup latch:
    // a later stop retries remaining handles, and concurrent calls join this one.
    stopping = Promise.allSettled(release.map(close => Promise.resolve().then(close)))
      .then(results => {
        const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Application cleanup incomplete.');
      })
      .finally(() => { stopping = null; });
    return stopping;
  }

  // Native service restart constructs a fresh lifetime; no reattachment layer.
  function startServer() {
    if (process.env.NODE_ENV === 'test' || lifecycle === 'running') return;
    if (lifecycle === 'stopped') throw new Error('Application is stopped; construct a fresh lifetime.');
    lifecycle = 'running';
    try {
      server.listen(PORT, '127.0.0.1', () => {
        if (lifecycle !== 'running') return;
        try {
          if (loadedCollectionsSnapshot.needsInitialFile) {
            createInitialCollectionsSnapshot(jsonPath, loadedCollectionsSnapshot);
            console.log('Created new curated_collections.json file from seed data.');
          }
          openSensorHistory();
          ownedInterval(updateServerWeather, 15 * 60 * 1000);
          ownedTimeout(updateServerWeather, 3000);
          ownedInterval(updateNewsSentiment, 30 * 60 * 1000);
          ownedTimeout(updateNewsSentiment, 5000);

          ownedTimeout(() => {
            updateFeedsDaily().catch(err => console.error('Error in initial feed update:', err));
          }, 5000);

          ownedTimeout(() => {
            triggerImageAnalysisBackground().catch(() => console.error('Error in initial background image analysis.'));
          }, 10000);

          ownedInterval(() => {
            updateFeedsDaily().catch(err => console.error('Error in scheduled feed update:', err));
          }, 4 * 60 * 60 * 1000);
          idleDaemonRuntime.start();
          poolScheduleRuntime.start();
          sensorPlatform.start();
          console.log(`Lumina Core backend running at http://localhost:${PORT}`);
        } catch (error) {
          server.emit('error', error);
        }
      });
    } catch (error) {
      void stopServer().catch(cleanupError => console.error('Startup cleanup failed:', cleanupError));
      throw error;
    }
  }

  return {
    app,
    server,
    io,
    startServer,
    stopServer,
    tagPhotosWithKeywords,
    getSmartPhoto,
    screensaverState,
    curatedCollections,
    updateNewsSentiment,
    updateServerWeather,
    triggerImageAnalysisBackground,
    combineFeedsBalanced,
    selectWeightedRandomPhoto,
    isTimeInSchedule,
    getNextScreensaverState
  };
}

// ponytail: callers own each application lifetime explicitly.
module.exports = { createApplication };
