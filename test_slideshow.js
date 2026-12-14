// Isolated browser regressions: no production daemon, cache, or external images.
process.env.NODE_ENV = 'test';

const assert = require('assert/strict');
const http = require('http');
const fs = require('node:fs');
const os = require('node:os');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const { createSensorHistoryStore, selectIndoorTrend, selectIndoorSparkline, environmentDeviceKey } = require('./server/services/sensorHistory.js');
const { createPhotoCommentStore } = require('./server/services/photoComments.js');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const { chromium, expect } = require('@playwright/test');
const { createDomainDispatcher } = require('./server/domain/dispatch.js');
const { buildDomainState, buildSnapshot } = require('./server/domain/snapshot.js');
const { SOCKET_DURABLE_COMMAND_SPECS, decodeStatePatchCommand } = require('./server/domain/commands.js');

// Captures are temporary unless the caller explicitly owns their destination.
const requestedCaptureDirectory = process.env.LUMINA_TEST_ARTIFACTS;
const captureDirectory = requestedCaptureDirectory || fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-browser-captures-'));
if (requestedCaptureDirectory) {
  fs.mkdirSync(captureDirectory, { recursive: true });
  if (fs.readdirSync(captureDirectory).length) throw new Error('LUMINA_TEST_ARTIFACTS must be an empty directory');
} else process.once('exit', () => {
  try { fs.rmSync(captureDirectory, { recursive: true, force: true }); }
  catch (error) { console.error('Failed to remove temporary browser captures:', error); process.exitCode = 1; }
});
const INTERVAL = 120000;
const RETRY_DELAYS = [1000, 2000, 4000, 8000];
const photo = (id, orientation = 'landscape') => ({
  url: `/fixtures/${id}.svg`, title: id, category: 'Fixture', rating: 10,
  orientation, width: 640, height: orientation === 'portrait' ? 960 : 360
});
const landscapePhotos = () => ['a', 'b', 'c', 'broken'].map(id => photo(id));
const portraitPhotos = () => ['p1', 'p2', 'p3', 'broken'].map(id => photo(id, 'portrait'));

// Keep the global test guard intact; only this closed codec may write fixture files.
function createFixtureCodec(directory, control = {}) {
  const filename = path.join(__dirname, 'server/config/collectionsCodec.js');
  const module = { exports: {} }, nativeRequire = createRequire(filename);
  const inside = filename => assert.equal(path.dirname(path.resolve(filename)), directory, 'Codec I/O stays in the fixture directory');
  const fixtureFs = Object.fromEntries(['existsSync', 'readFileSync', 'writeFileSync', 'renameSync', 'rmSync'].map(method => [method, (...args) => {
    inside(args[0]);
    if (method === 'renameSync') {
      inside(args[1]);
      if (control.fail) throw new Error('Fixture disk unavailable');
    }
    const result = fs[method](...args);
    if (method === 'renameSync' && control.afterRename) {
      control.afterRename = false;
      throw new Error('Fixture uncertainty after actual rename');
    }
    return result;
  }]));
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'process'], { filename })(
    module, name => name === 'fs' ? fixtureFs : nativeRequire(name), { env: { NODE_ENV: 'isolated-browser-fixture' } }
  );
  return module.exports;
}

async function createFixture(photos, { screensaverActive = false, widgets = {}, environmentControl = null, category = 'Fixture', weatherControl = null, actualPoolReads = false, actualStateRoute = false, strictPhotoEdits = false, strictPoolDeletion = false, manualFeeds = false, googlePhotos = [], reviewFixture = null, observeActivePhoto = false, emptyPlayback = false, slideshowInterval = INTERVAL } = {}) {
  const app = express();
  const recoveryControl = { hold:false, started:false, completed:0, release:null };
  const server = http.createServer(app);
  // Clock jumps must not simulate Socket.IO heartbeat failure.
  const io = new Server(server, { pingInterval: 1000000000, pingTimeout: 1000000000 });
  let holdBroadcastSync = false, holdTargetedSync = false, connectionCount = 0, pausedPair = null;
  const broadcast = io.emit.bind(io);
  io.emit = (event, ...args) => {
    if (event === 'state-sync' && holdBroadcastSync) return true;
    if (pausedPair && !pausedPair.resume && (event === 'state-sync' || event === 'photo-update')) {
      pausedPair.events.push(event);
      if (pausedPair.events.length === 2) { pausedPair.resume = () => broadcast(event, ...args); return true; }
    }
    return broadcast(event, ...args);
  };
  io.on('connection', socket => {
    connectionCount++;
    const emit = socket.emit.bind(socket);
    socket.emit = (event, ...args) => event === 'state-sync' && holdTargetedSync ? true : emit(event, ...args);
  });
  const state = {
    currentCategory: category, activePhoto: emptyPlayback ? null : photos[0], photosList: emptyPlayback ? [] : photos,
    theme: 'Zen Retreat', scaleMode: 'cover', splitPortrait: true, splitCropPercent: 50,
    widgets: { blueLightFilter: false, ...widgets }, slideshowInterval, inactivityTimeout: 600000,
    alignTimeOfDay: false, alignWeather: false, nightPercentage: 50,
    searchKeywords: {}, feedConfigs: {}, poolPolicies: {}, excludedKeywords: [],
    autoLocation: false, manualLocation: {}, screensaverActive, splitSeed: 1
  };
  const collections = { [category]: photos.map(row => ({ ...row })) };
  const commentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-browser-comments-'));
  const commentPath = path.join(commentDir, 'collections.json');
  fs.writeFileSync(commentPath, JSON.stringify({ feeds: collections }));
  const commentStore = createPhotoCommentStore({ jsonPath: commentPath });
  const persistence = { collections: [], env: [], fail: false, disabled: false };
  const fixtureCodec = createFixtureCodec(commentDir, persistence);
  const writerPath = path.join(__dirname, 'server/config/collections.js');
  const writerModule = { exports: {} }, writerRequire = createRequire(writerPath);
  compileFunction(fs.readFileSync(writerPath, 'utf8'), ['module', 'require', 'process', '__dirname'], { filename: writerPath })(
    writerModule, name => name === './collectionsCodec.js' ? { saveCollectionsSnapshot: input => {
      if (!persistence.disabled) fixtureCodec.saveCollectionsSnapshot(input);
    } } : name === 'path' ? { ...path, join: (...parts) => parts.at(-1) === 'curated_collections.json' ? commentPath : path.join(...parts) }
      : writerRequire(name), { env: { NODE_ENV: 'isolated-browser-fixture' } }, path.dirname(writerPath)
  );
  const events = [];
  let reportedViewport = null;
  let holdInitialSync = false;
  const errors = [];
  const logs = [];
  // Explicit fixture-owned sinks; the real codec is closed over task-owned I/O.
  const persistFixtureCollections = (savedCollections, savedState, options) => {
    persistence.collections.push(structuredClone({ collections: savedCollections, state: savedState }));
    writerModule.exports.saveCuratedCollections(savedCollections, savedState, options);
  };
  const curationExternal = [];
  let manualService;
  const manualExternal = options => {
    const split = value => String(value ?? '').split(',').map(name=>name.trim()).filter(Boolean);
    const selected = [...split(state.currentCategory),...split(options?.requestedCategories)].filter(name=>name.startsWith('manual:'));
    const projection = manualService ? manualService.playbackSnapshot(selected.map(name=>name.slice(7))).collections : {};
    const placeholders = Object.fromEntries(split(state.currentCategory).filter(name=>name.startsWith('manual:') && !Object.hasOwn(projection,name)).map(name=>[name,[]]));
    return {'Google Photos':googlePhotos,...projection,...placeholders};
  };
  const recoveryGenerations = new Map();
  const recoveryGeneration = url => {
    if (!recoveryGenerations.has(url)) recoveryGenerations.set(url,require('node:crypto').randomBytes(32).toString('hex'));
    return recoveryGenerations.get(url);
  };
  const curationOptions = url => ({jsonPath:commentPath,collections,state,recoveryGeneration:recoveryGeneration(url),externalCollections:{external:curationExternal},
    googleProxy:Boolean(require('./server/services/googlePhotosCache.js').getGooglePhotoMediaItemId(url))});
  const dispatcher = createDomainDispatcher({
    state, collections, io,
    ...(manualFeeds ? {getRuntimeContext:options=>({externalCollections:manualExternal(options)})} : {}),
    commitPhotoCuration: payload => fixtureCodec.commitPhotoCuration(curationOptions(payload.url),payload),
    onBrokenPhotoReport: url => { if (recoveryGenerations.has(url)) recoveryGenerations.set(url,require('node:crypto').randomBytes(32).toString('hex')); },
    savePhotoComment: ({ url, comment, expected }) => commentStore.write({ url }, comment, expected),
    persistCollections: persistFixtureCollections,
    ...(strictPoolDeletion ? { commitPoolDeletion: (savedCollections, savedState, previousCollections) => persistFixtureCollections(savedCollections, savedState, { throwOnError: true, rejectDuplicateUrls: true, previousCollections }) } : {}),
    ...(strictPhotoEdits ? {
      persistPhotoEdit: (savedCollections, savedState) => persistFixtureCollections(savedCollections, savedState, { throwOnError: true, rejectDuplicateUrls: true }),
      persistPhotoEditNoops: true
    } : {}),
    persistDisplayPreference: (savedCollections, savedState) => persistFixtureCollections(savedCollections, savedState, { throwOnError: true, rejectDuplicateUrls: true }),
    persistPoolPolicy: (savedCollections, savedState) => persistFixtureCollections(savedCollections, savedState, { throwOnError: true, rejectDuplicateUrls: true }),
    persistEnvVars: entries => persistence.env.push(structuredClone(entries))
  });
  const timerFailure = { next: false, partialBroadcast: false };
  const originalEmit = io.emit.bind(io);
  io.emit = (event, ...args) => {
    const result = originalEmit(event, ...args);
    if (event === 'state-sync' && timerFailure.partialBroadcast) {
      timerFailure.partialBroadcast = false;
      throw new Error('fixture partial broadcast failure');
    }
    return result;
  };
  const dispatch = command => {
    if (command.type === 'advance-photo' && timerFailure.next) { timerFailure.next = false; throw new Error('fixture timer dispatch failure'); }
    if (command.type === 'advance-photo' && command.payload.direction === 'next') events.push({ event: 'next-photo', payload: command.payload });
    return dispatcher.dispatchCommand(command, { rng: () => 0.5 });
  };
  let slowResponse;
  const sensorHistory = environmentControl ? createSensorHistoryStore() : null;
  if (sensorHistory) sensorHistory.record({ environment: {
    ...environmentControl.current, observedAt: new Date(Date.parse(environmentControl.current.observedAt) - 86400000).toISOString(),
    indoor: { temperatureC: 20, humidityPercent: 55 }
  }, weather: { location: { lat: 12, lon: 34 } } });

  const weather = {
    location: { city: 'Fixture City', regionName: 'Fixture Region', lat: 12, lon: 34 },
    current: { temperature_2m: 21, weather_code: 0, relative_humidity_2m: 50 },
    daily: {
      time: ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'],
      temperature_2m_max: [21, 22, 23, 24], temperature_2m_min: [11, 12, 13, 14],
      weather_code: [0, 0, 1, 2]
    }
  };
  app.use(express.json());
  let manualDb;
  const manualControl = { failCommit: false, failPlaybackCommit: false, playbackUpdated: false, failCategorySave: false };
  if (manualFeeds) {
    const { DatabaseSync } = require('node:sqlite');
    const { initializeManualFeedStore } = require('./server/services/manualFeedStore.js');
    const { createManualFeedService } = require('./server/services/manualFeedService.js');
    const { createManualFeedRouter } = require('./server/manualFeedRoutes.js');
    const { createAccessBoundary } = require('./server/accessBoundary.js');
    manualDb = new DatabaseSync(':memory:');
    const adapter = { prepare(sql) {
      const statement=manualDb.prepare(sql);
      if (!sql.startsWith('UPDATE manual_feeds SET playback_enabled')) return statement;
      return {run(...args) { const result=statement.run(...args); manualControl.playbackUpdated=true; return result; }};
    }, exec(sql) {
      const result = manualDb.exec(sql);
      if (sql === 'COMMIT') {
        const fail = manualControl.failCommit || (manualControl.failPlaybackCommit && manualControl.playbackUpdated);
        manualControl.failCommit = false; manualControl.playbackUpdated = false;
        if (fail) { manualControl.failPlaybackCommit = false; throw new Error('lost acknowledgement'); }
      }
      return result;
    } };
    const manualStore = initializeManualFeedStore(adapter);
    const service = createManualFeedService({store:manualStore,
      inspectCachedMedia:id=>manualControl.cache?.[id] ?? 'unavailable',
      confirmLocalReference:(reference,observation)=>{
        const row=collections[observation?.pool]?.[observation?.position];
        if (!row || row.localReferenceId!==reference.id) return false;
        const view=require('./server/runtime/occurrencePublication.js').readOccurrenceView({...curationOptions(row.url),url:row.url},fixtureCodec.readPhotoCuration);
        return view.editable && view.occurrences.some(item=>item.pool===observation.pool && item.index===observation.position);
      },
      confirmLocalCollection:()=>{
        const options=curationOptions('__collection_fixture__');
        const saved=fixtureCodec.readPhotoCuration({...options,url:'__collection_fixture__'}).snapshot.feeds;
        return require('node:util').isDeepStrictEqual(fixtureCodec.occurrenceRuntimeFeeds(saved),fixtureCodec.occurrenceRuntimeFeeds(collections));
      },
      confirmLocalMissing:reference=>{
        const options=curationOptions('__missing_fixture__');
        const saved=fixtureCodec.readPhotoCuration({...options,url:'__missing_fixture__'}).snapshot.feeds;
        return require('node:util').isDeepStrictEqual(fixtureCodec.occurrenceRuntimeFeeds(saved),fixtureCodec.occurrenceRuntimeFeeds(collections))
          && require('./server/domain/manualFeedIdentity.js').resolveManualMembers([reference],{local:{status:'available',collections:saved}})[0].status==='missing';
      },
      canDeleteFeed:id=>!String(state.currentCategory??'').split(',').map(name=>name.trim()).includes(`manual:${id}`),
      previewVisibility:(id,rows)=>{
        const category=`manual:${id}`,{buildBalancedFeed,photoVisibilityExclusion}=require('./server/domain/selectors.js');
        const visible=buildBalancedFeed({selectedCategories:[category],collections,
          externalCollections:{...manualExternal({requestedCategories:[category]}),[category]:rows},excludedKeywords:state.excludedKeywords});
        const urls=new Set(visible.map(photo=>photo.url));
        const reasons=rows.filter(photo=>!urls.has(photo.url)).reduce((counts,photo)=>{
          const reason=photoVisibilityExclusion(photo,state.excludedKeywords)??'other';
          return {...counts,[reason]:(counts[reason]??0)+1};
        },{});
        return {count:visible.length,reasons};
      }, observeOwners:()=>({local:{status:'available',collections},google:{status:'available',items:googlePhotos}})});
    service.prepareLocalSelection = ({scope,url,existingOnly}) => {
      const pool=scope.slice(6);
      const result=fixtureCodec.prepareLocalReference({...curationOptions(url),
        externalCollections:{'Google Photos':googlePhotos},externalSourcesComplete:true,existingOnly:existingOnly === true,
        withLocalReferenceInventory:manualStore.withLocalReferenceInventory},{url,pool});
      if (!result) throw Object.assign(new Error('Selection unavailable.'),{code:'unresolved-members'});
      collections[pool]=result.collections[pool];
      const {resolveManualMembers}=require('./server/domain/manualFeedIdentity.js');
      const {createLocalOccurrenceSetObserver}=require('./server/domain/occurrenceCuration.js');
      const resolved=resolveManualMembers([result.reference],{local:{status:'available',collections}});
      return {reference:result.reference,sourceExpected:createLocalOccurrenceSetObserver(collections)(resolved)};
    };
    manualService=service;
    const access = createAccessBoundary({getPort:()=>server.address().port});
    app.use('/api/admin/manual-feeds',createManualFeedRouter({service,accessMiddleware:access.middleware,
      onPlaybackChange:async id=>{
        const selected=String(state.currentCategory??'').split(',').map(name=>name.trim()).filter(Boolean);
        if(selected.includes(`manual:${id}`)) await dispatch({type:'select-categories',payload:{categories:selected}});
      }}));
  }
  app.head('/', (_req, res) => res.sendStatus(200));
  app.get('/api/weather', (_req, res) => res.json(weatherControl ? weatherControl.current : weather));
  if (!actualStateRoute) app.patch('/api/state', async (req, res, next) => {
    try {
      events.push({ event: 'patch-state', payload: req.body });
      await dispatch(decodeStatePatchCommand(req.body));
      res.json(dispatcher.refreshSnapshot());
    } catch (error) {
      next(error);
    }
  });
  if (!actualStateRoute) app.get('/api/state', (_req, res) => res.json(dispatcher.refreshSnapshot()));
  if (!actualPoolReads) app.get('/api/pools', (_req, res) => res.json([]));
  // Compile only the real route module with closed external-service adapters.
  const routesPath = path.join(__dirname, 'server/routes.js');
  const routeModule = { exports: {} }, nativeRequire = createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath, 'utf8'), ['module', 'require'], { filename: routesPath })(
    routeModule, name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => googlePhotos,
      getGoogleAuthorizationEpoch: () => 0,
      createPickerSessionUsingSavedAuthorization: async () => ({id:'fixture-session',pickerUri:'https://photos.google.com/picker/fixture'}),
      getPickerSession: async () => ({mediaItemsSet:true}),
      recoverSelectedGooglePhotosMedia: async () => { recoveryControl.started=true; if (recoveryControl.hold) await new Promise(resolve=>{recoveryControl.release=resolve;}); recoveryControl.completed++; return [{id:'fixture',filename:'fixture-photo.jpg',localStatus:'nonempty'}]; },
      deletePickerSession: async () => {}, ...(reviewFixture?.service ?? {}) }
      : name === './services/weather.js' ? {} : nativeRequire(name)
  );
  const remoteDispatch = manualFeeds ? require('./server/config/activeCategories.js').createActiveCategoryDispatcher({
    dispatchCommand: dispatch,
    save: () => {
      if (manualControl.failCategorySave) {
        manualControl.failCategorySave = false;
        throw new Error('Selection may have changed; saving the restart choice was not confirmed.');
      }
    }
  }) : dispatch;
  routeModule.exports({ app, state, collections, io, port: 0, dispatchCommand: remoteDispatch,
    ...(reviewFixture ? {withManualReferenceInventory:reviewFixture.inventory,readPhotoCommentForReview:reviewFixture.comment,
      readPhotoCommentKeysForReview:reviewFixture.keys,readLocalGoogleIdsForReview:reviewFixture.localIds,readGoogleForReview:reviewFixture.google} : {}),
    ...(manualFeeds ? {getExternalCollections:()=>manualExternal(),
      readManualGallery:scope=>manualService.gallerySnapshot(scope),
      isManualCategory:value=>value.startsWith('manual:') && require('./server/services/manualFeedStore.js').isManualFeedId(value.slice(7))} : {}),
    readOccurrenceCuration:url => require('./server/runtime/occurrencePublication.js').readOccurrenceView({...curationOptions(url),url},fixtureCodec.readPhotoCuration),
    writeOccurrenceCuration:input => {
      if (!input || typeof input.savedExpected !== 'string' || !/^[a-f0-9]{64}$/.test(input.savedExpected)) return null;
      const {savedExpected,...request}=input;
      return require('./server/runtime/occurrencePublication.js').publishOccurrenceCuration({
        state,collections,context:{externalCollections:{external:curationExternal}},request,
        commit:payload=>fixtureCodec.commitOccurrenceCuration({...curationOptions(payload.url),savedExpected},payload),
        emit:(event,payload)=>io.emit(event,payload),env:{rng:()=>0.5}
      });
    },
    readPhotoCuration:(url,recovery = false) => fixtureCodec.readPhotoCuration({...curationOptions(url),url,recovery}).current,
    readPhotoComment: row => commentStore.read(row), readPhotoCommentKeys: () => commentStore.keys(), readPhotoCommentEntries: () => commentStore.entries(), getWeatherData: () => weather, setWeatherData() {},
    getEnvironmentData: () => {
      if (!environmentControl) return { enabled: false };
      if (environmentControl.fail) throw new Error('Fixture environment unavailable');
      const current = environmentControl.current;
      const input = { environment: current, weather, readings: sensorHistory.history(), now: Date.now() };
      return { ...current, trend: selectIndoorTrend(input), sparkline: selectIndoorSparkline(input) };
    }
  });
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  app.get('/api/*', (_req, res) => res.json({}));
  app.get('/fixtures/:id.svg', (req, res) => {
    if (req.params.id === 'broken') return res.sendStatus(404);
    const height = photos.find(row => row.url === req.path)?.height || 360;
    const respond = () => res.type('svg').send(
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="${height}"><rect width="640" height="${height}" fill="#345678"/></svg>`
    );
    if (req.params.id === 'slow') slowResponse = respond;
    else respond();
  });
  app.use(express.static(process.env.LUMINA_TEST_DIST || path.join(__dirname, 'client/dist')));
  // Observe obsolete packets without restoring their mutation handler; negative UI assertions must not become vacuous.
  io.on('connection', socket => socket.onAny((event, payload) => {
    if (event === 'mark-photo-broken') events.push({ event, payload });
  }));
  if (!observeActivePhoto) io.on('connection', socket => {
    socket.on('report-tv-viewport', payload => { reportedViewport = payload; });
    socket.on('trigger-recrawl', payload => events.push({ event: 'trigger-recrawl', payload }));
    if (observeActivePhoto) socket.on('set-active-photo', payload => events.push({ event: 'set-active-photo', payload }));
    socket.on('toggle-allow-openai-fallback', payload => events.push({ event: 'toggle-allow-openai-fallback', payload }));
    for (const event of ['change-scale-mode', 'toggle-split-portrait', 'toggle-align-time', 'toggle-align-weather', 'change-split-crop', 'change-night-percentage', 'change-category']) {
      socket.on(event, payload => events.push({ event, payload }));
    }
    const supported = new Set(['report-photo-metadata']);
    SOCKET_DURABLE_COMMAND_SPECS.filter(spec => supported.has(spec.event)).forEach(spec => {
      socket.on(spec.event, payload => {
        events.push({ event: spec.event, payload });
        const command = spec.decode(payload);
        if (command) void dispatch(command).catch(error => errors.push(error));
      });
    });
    if (!holdInitialSync) dispatcher.broadcastStateSync();
  });
  if (observeActivePhoto) {
    // Match the application composition: normalize the first snapshot before connecting.
    dispatcher.refreshSnapshot();
    const socketsPath = path.join(__dirname, 'server/sockets.js'), sockets = {exports:{}}, nativeRequire = createRequire(socketsPath);
    compileFunction(fs.readFileSync(socketsPath, 'utf8'), ['module', 'require', 'console'], {filename:socketsPath})(sockets,
      name => name === './services/system.js'
        ? {} : nativeRequire(name), {log(){},warn(){},error:(...args)=>errors.push(args)});
    sockets.exports({io,state,collections,dispatchCommand:command=>{
      if (command.type === 'set-active-photo') events.push({event:'set-active-photo',payload:{url:command.payload.url}});
      return dispatch(command);
    },broadcastStateSync:dispatcher.broadcastStateSync,getLocalIpAddresses:()=>[],port:0,
    resolveTvDisplayInfo:async()=>null});
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    state, collections, weather, events, errors, logs, persistence, dispatch, commentStore, environmentControl, sensorHistory, curationExternal, recoveryControl, timerFailure,
    emitJob: (event, payload) => io.emit(event, payload),
    holdInitialSync: value => { holdInitialSync = value; },
    holdBroadcastSync: value => { holdBroadcastSync = value; },
    holdTargetedSync: value => { holdTargetedSync = value; },
    pauseNextAnnouncementPair: () => { assert.equal(pausedPair, null); pausedPair = { events: [], resume: null }; },
    get pausedAnnouncementPair() { return pausedPair; },
    resumeSecondAnnouncement: () => { const held = pausedPair; pausedPair = null; assert.ok(held?.resume); held.resume(); },
    get connectionCount() { return connectionCount; },
    get reportedViewport() { return reportedViewport; },
    saveLegacy: () => writerModule.exports.saveCuratedCollections(collections, state), readPersisted: () => JSON.parse(fs.readFileSync(commentPath, 'utf8')),
    writePersistedFixture: value => fs.writeFileSync(commentPath, JSON.stringify(value)),
    readPersistedWidgets: () => fixtureCodec.loadCollectionsSnapshot({ jsonPath: commentPath,
      defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) }).persistedState.widgets,
    readPersistedPolicy: () => fixtureCodec.loadCollectionsSnapshot({ jsonPath: commentPath,
      defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) }).persistedState.poolPolicies,
    readReconstructed: () => fixtureCodec.loadCollectionsSnapshot({ jsonPath: commentPath,
      defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) }).collections,
    ...dispatcher,
    url: `http://127.0.0.1:${server.address().port}`,
    manualControl, manualDb,
    get slowPending() { return Boolean(slowResponse); },
    releaseSlow: () => slowResponse(),
    select: id => dispatch({ type: 'set-active-photo', payload: { url: `/fixtures/${id}.svg` } }),
    count: event => events.filter(entry => entry.event === event).length,
    close: () => new Promise(resolve => io.close(() => { sensorHistory?.close(); manualDb?.close(); fs.rmSync(commentDir, { recursive: true, force: true }); resolve(); }))
  };
}

const activeBackground = () => document.querySelector(
  '.slide.active .single-slide-image, .slide.active .slide-half-image'
)?.style.backgroundImage || '';

async function withFixture(browser, run, photos = landscapePhotos(), options = {}) {
  const fixture = await createFixture(photos, options);
  const context = await browser.newContext(options.timezoneId ? { timezoneId: options.timezoneId, locale: 'en-US' } : {});
  context.on('page', opened => opened.on('pageerror', error => fixture.errors.push(error)));
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on('console', message => fixture.logs.push(message.text()));
  try {
    // No third-party telemetry, fonts, weather, or image requests in this suite.
    await context.route('**/*', route => new URL(route.request().url()).origin === fixture.url
      ? route.continue()
      : route.abort());
    await page.clock.install();
    await page.addInitScript(online => {
      // Loopback fixtures default to online; individual tests may exercise offline recovery.
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
      window.slideChanges = [];
      window.retryWaits = [];
      const setTimeoutImpl = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        // Observe Promise-resolver retry waits, not image deadline callbacks.
        if ([1000, 2000, 4000, 8000].includes(delay)
          && typeof callback === 'function' && callback.toString().includes('[native code]')) {
          window.retryWaits.push({ delay, at: Date.now() });
        }
        return setTimeoutImpl(callback, delay, ...args);
      };
      new MutationObserver(() => {
        const image = document.querySelector('.slide.active .single-slide-image, .slide.active .slide-half-image');
        const url = image?.style.backgroundImage;
        if (url && window.slideChanges.at(-1)?.url !== url) {
          window.slideChanges.push({ url, at: Date.now() });
        }
      }).observe(document, { subtree: true, childList: true, attributes: true });
    }, options.online ?? true);
    await page.goto(`${fixture.url}/${options.preview ? '' : '?mode=tv'}`, { waitUntil: 'domcontentloaded' });
    if (!options.initialUnavailable) await expect.poll(() => page.evaluate(activeBackground)).toContain(photos[0].url);
    await expect.poll(() => page.evaluate(() => Array.isArray(window.__state?.photosList)),
      { message: 'The TV received its active photo list.' }).toBe(true);
    assert.equal(await page.evaluate(() => Object.hasOwn(window.__state, 'library')), false,
      'The rendered TV uses a compact public snapshot.');
    assert.ok(fixture.state.library, 'The server retains the internal library.');
    await page.clock.pauseAt(await page.evaluate(lead => Date.now() + lead, Number(process.env.LUMINA_TEST_CLOCK_LEAD_MS || 20)));
    const shown = id => expect.poll(() => page.evaluate(activeBackground)).toContain(`/fixtures/${id}.svg`);
    const elapsed = async ms => {
      const remaining = await page.evaluate(ms => window.slideChanges.at(-1).at + ms - Date.now(), ms);
      assert.ok(remaining >= 0, `Cannot rewind clock by ${-remaining}ms`);
      await page.clock.fastForward(remaining);
    };
    await run({ fixture, page, shown, elapsed });
    assert.deepStrictEqual(fixture.errors, []);
    assert.ok(await page.locator('.slide').count() <= 2, 'Slide DOM must stay bounded');
  } catch (error) {
    await page.screenshot({path:path.join(captureDirectory,'fixture-failure.png')}).catch(()=>{});
    console.error('Fixture diagnostics:', {
      events: fixture.events.map(({ event, payload }) => ({ event, url: payload?.url })),
      logs: fixture.logs.slice(-8)
    });
    throw error;
  } finally {
    await context.close();
    await fixture.close();
  }
}

async function exhaustRetries({ page }) {
  for (const delay of RETRY_DELAYS) {
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(delay);
    await page.clock.fastForward(delay);
  }
}

async function runOfflineSlideshow(browser) {
  await withFixture(browser, async env => {
    const { fixture, page, shown } = env;
    let probes = 0;
    await page.route(`${fixture.url}/`, route => {
      if (route.request().method() === 'HEAD') probes++;
      return route.continue();
    });
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await fixture.select('broken');
    await exhaustRetries(env);
    await shown('a');
    assert.equal(fixture.state.activePhoto.url, '/fixtures/broken.svg');
    assert.equal(probes, 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.count('next-photo'), 0);
    // Positive control: a synthetic old client is observed, but cannot mutate the fixture.
    const probe = require('./client/node_modules/socket.io-client').io(fixture.url, { transports:['websocket'], reconnection:false });
    try {
      await new Promise((resolve, reject) => { probe.once('connect', resolve); probe.once('connect_error', reject); });
      probe.emit('mark-photo-broken', { url:fixture.state.activePhoto.url });
      await expect.poll(() => fixture.count('mark-photo-broken')).toBe(1);
      assert.equal(fixture.state.activePhoto.isBroken, undefined);
    } finally { probe.disconnect(); }
  }, landscapePhotos(), { online: false });
  console.log('PASS: offline failure retains the eligible frame without mutating the selected photo');
}

async function runMediaLogPrivacy(browser) {
  const signature = 'SYNTHETIC_PRIVATE_SIGNATURE';
  const photos = [photo('a'), { ...photo('broken'), url: `/fixtures/broken.svg?signature=${signature}` }];
  for (const online of [true, false]) {
    await withFixture(browser, async env => {
      const { fixture, page, shown } = env;
      await fixture.dispatch({ type: 'set-active-photo', payload: { url: photos[1].url } });
      await exhaustRetries(env);
      await shown('a');
      const diagnostic = fixture.logs.find(line => line.startsWith('An image is temporarily unavailable'));
      assert.ok(diagnostic && !diagnostic.includes(signature) && !diagnostic.includes('/fixtures/broken.svg'));
      assert.equal(fixture.count('mark-photo-broken'), 0);
    }, photos, { online });
  }
  console.log('PASS: slideshow failure diagnostics omit signed photo URLs');
}

const forecastWeather = daily => ({
  location: { city: 'Fixture City', regionName: 'Fixture Region' },
  current: { temperature_2m: 0, weather_code: 777, relative_humidity_2m: 50 }, daily
});
const forecastDaily = () => ({
  time: ['2024-02-28', '2024-02-29', '2024-03-01', '2024-03-02', '2024-03-03'],
  temperature_2m_max: [1, 0, -2, 4, 9], temperature_2m_min: [0, -5, -8, 0, 4], weather_code: [0, 777, 71, 95, 1]
});
const partialDaily = () => {
  const daily = forecastDaily(); daily.time[0] = 'invalid'; daily.temperature_2m_max[2] = null; return daily;
};
const invalidFutureDaily = () => {
  const daily=forecastDaily();daily.time[1]='2024-02-30';daily.temperature_2m_min[2]=99;return daily;
};
const misalignedDaily = () => {
  const daily=forecastDaily();daily.temperature_2m_max.length=2;return daily;
};
const invalidNumericDaily = () => {
  const daily=forecastDaily();daily.temperature_2m_max[1]='0';daily.weather_code[2]=false;daily.temperature_2m_min[3]=null;return daily;
};
const forecastConfigurations = [
  ['empty maximum temperatures', {...forecastDaily(),temperature_2m_max:[]}, []],
  ['missing numeric arrays', { time: forecastDaily().time }, []],
  ['missing daily', undefined, []], ['null daily', null, []], ['legacy array daily', [], []],
  ['non-array dates', { ...forecastDaily(), time: '2024-02-29' }, []],
  ['partial rows and invalid today', partialDaily(), ['Thu', 'Sat']],
  ['misaligned numeric columns', misalignedDaily(), ['Thu']],
  ['invalid future date and inverted range', invalidFutureDaily(), ['Sat']],
  ['non-numeric null and boolean values', invalidNumericDaily(), []],
  ['valid leap date zero negative and unknown WMO', forecastDaily(), ['Thu', 'Fri', 'Sat']]
];
const forecastCases = forecastConfigurations.map(([name, daily, labels]) => {
  const weatherControl = { current: forecastWeather(daily) };
  return [`daily forecast ${name} is honest and current conditions survive`, async ({ page, fixture }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const card = page.locator('.weather-widget'); await expect(card).toBeVisible();
    await page.screenshot({ path: path.join(captureDirectory, `forecast-${name.replaceAll(' ', '-')}-320.png`) });
    await expect(card.locator('.weather-temp')).toHaveText('0°C');
    await expect(card.locator('.weather-condition')).toHaveText('Atmospheric');
    await expect(card.locator('.forecast-day-name')).toHaveText(labels);
    await expect(card).not.toContainText(/NaN|Invalid Date|undefined/);
    if(labels.length === 0)await expect(card.getByRole('status')).toHaveText('Daily forecast unavailable');
    else await expect(card.getByRole('status')).toHaveCount(0);
    if(labels.includes('Thu')) {
      await expect(card.locator('.forecast-day').first()).toContainText('0° / -5°');
      await expect(card.locator('.forecast-day').first()).toContainText('Atmospheric');
    }
    const before = await card.boundingBox(); assert(before.x >= 0 && before.y >= 0 && before.x+before.width <= 321 && before.y+before.height <= 569);
    // The existing 30-minute trigger, not remount/reload or a new retry loop.
    weatherControl.current = forecastWeather(forecastDaily());
    await page.clock.fastForward(1800000);
    await expect(card.locator('.forecast-day-name')).toHaveText(['Thu', 'Fri', 'Sat']);
    await expect(card).not.toContainText(/NaN|Invalid Date|undefined/);
    for(const [width,height] of [[320,568],[1280,720]]){
      await page.setViewportSize({width,height});
      await page.screenshot({path:path.join(captureDirectory,`forecast-recovered-${name.replaceAll(' ','-')}-${width}.png`)});
      const box=await card.boundingBox();assert(box.x>=0&&box.y>=0&&box.x+box.width<=width+1&&box.y+box.height<=height+1);
    }
    assert.equal(fixture.errors.length,0);
  }, () => ({ weatherControl, widgets: {clock:true,weather:true}, timezoneId:'America/Los_Angeles' })];
});

const cases = [
  ['partial broadcast failure resynchronizes and rearms browser timer', async ({ fixture, page }) => {
    fixture.timerFailure.partialBroadcast = true;
    const original = fixture.state.slideshowRevision;
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => page.evaluate(() => window.__state.slideshowRevision)).not.toBe(original);
    assert.equal(fixture.state.slideshowRevision, original);
    assert.equal(fixture.count('next-photo'), 0);
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => page.evaluate(() => window.__state.slideshowRevision)).toBe(original);
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }, [photo('a')]],
  ['no-op timer consumes and rearms through real HTTP and socket', async ({ fixture, page }) => {
    const first = fixture.state.slideshowRevision;
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__state.slideshowRevision)).not.toBe(first);
    const second = fixture.state.slideshowRevision;
    assert.equal(await page.evaluate(() => window.__state.slideshowRevision), second);
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(2);
    await expect.poll(() => page.evaluate(() => window.__state.slideshowRevision)).not.toBe(second);
    assert.equal(fixture.state.activePhoto.url, '/fixtures/a.svg');
  }, [photo('a')]],
  ['failed timer dispatch publishes revision and recovers next interval', async ({ fixture, page }) => {
    fixture.timerFailure.next = true;
    const first = fixture.state.slideshowRevision;
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => page.evaluate(() => window.__state.slideshowRevision)).not.toBe(first);
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.state.activePhoto.url, '/fixtures/a.svg');
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }, [photo('a')]],
  ['reconnection gives the current photo a full interval', async ({ fixture, page, elapsed }) => {
    await elapsed(INTERVAL - 1000);
    await page.evaluate(() => window.__socket.disconnect());
    await elapsed(INTERVAL - 500);
    await page.evaluate(() => window.__socket.connect());
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await elapsed(2 * INTERVAL - 2500);
    assert.equal(fixture.count('next-photo'), 0, 'old timer must not advance immediately after reconnect');
    await elapsed(2 * INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }],
  ['disconnected and failed rotations never replay; later rotation stays smart', async ({ fixture, page, elapsed }) => {
    await page.evaluate(() => window.__socket.disconnect());
    await elapsed(INTERVAL + 1000);
    assert.equal(fixture.count('next-photo'), 0);
    await page.evaluate(() => window.__socket.connect());
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await page.clock.fastForward(1000);
    assert.equal(fixture.count('next-photo'), 0, 'disconnected tick is not replayed');
    // Reproduce Socket.IO's connected-but-heartbeat-expired buffering branch.
    await page.evaluate(() => {
      window.__engine = window.__socket.io.engine;
      window.__originalPingExpired = window.__engine._hasPingExpired;
      window.__engine._hasPingExpired = () => true;
    });
    let requests = 0;
    const url = '**/api/photos/next-smart';
    await page.route(url, route => {
      requests++;
      assert.equal(route.request().postDataJSON().expectedRevision, fixture.state.slideshowRevision);
      assert.ok(route.request().postDataJSON().socketId);
      return route.abort('failed');
    });
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => requests).toBe(1);
    await page.unroute(url);
    assert.equal(await page.evaluate(() => window.__socket.sendBuffer.length), 0, 'expired heartbeat must not buffer the tick');
    await page.evaluate(() => { window.__engine._hasPingExpired = window.__originalPingExpired; });
    await page.clock.fastForward(1000);
    assert.equal(fixture.count('next-photo'), 0, 'failed request is not replayed');
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    const command = fixture.events.find(entry => entry.event === 'next-photo');
    assert.equal(command.payload.strategy, 'smart', 'timer must preserve rating-weighted selection');
  }],
  ['timer uses the new revision after selecting a photo', async ({ fixture, page, shown, elapsed }) => {
    const previous = fixture.state.slideshowRevision;
    await fixture.select('b');
    await shown('b');
    assert.notEqual(fixture.state.slideshowRevision, previous);
    let observed;
    await page.route('**/api/photos/next-smart', route => {
      observed = route.request().postDataJSON();
      return route.abort('failed');
    });
    await elapsed(INTERVAL + 1000);
    await expect.poll(() => observed?.expectedRevision).toEqual(fixture.state.slideshowRevision);
    assert.ok(observed.socketId);
  }],
  ['newly displayed primary receives its full interval', async env => {
    const { fixture, elapsed, shown } = env;
    await elapsed(INTERVAL - 100);
    await fixture.select('b');
    await shown('b');
    await elapsed(INTERVAL - 1);
    assert.strictEqual(fixture.count('next-photo'), 0);
    await elapsed(INTERVAL + 1000);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    assert.strictEqual(fixture.count('mark-photo-broken'), 0);
  }],
  ['a photo hint waits for a full snapshot before showing a retained frame', async ({ fixture, page, shown }) => {
    fixture.holdBroadcastSync(true);
    await fixture.select('slow');
    await expect.poll(() => page.evaluate(() => window.__state?.activePhoto?.url)).toBe('/fixtures/slow.svg');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'hidden');
    await expect(page.getByRole('status').filter({ hasText: 'Confirming slideshow synchronization' })).toBeVisible();
    await expect(page.locator('.photo-title')).toHaveCount(0);
    assert.equal(fixture.slowPending, false, 'the partial photo must not start a preload');

    fixture.holdBroadcastSync(false);
    fixture.broadcastStateSync();
    await expect.poll(() => fixture.slowPending).toBe(true);
    await shown('a');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'visible');
    await expect(page.locator('.photo-title')).toHaveText('a');
    fixture.releaseSlow();
    await shown('slow');
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [...landscapePhotos(), photo('slow')], { observeActivePhoto: true }],
  ['a lost photo hint snapshot reconnects once without showing the banned frame', async ({ fixture, page, shown }) => {
    const before = fixture.connectionCount;
    fixture.holdBroadcastSync(true);
    await fixture.dispatch({ type: 'rate-photo', payload: { url: '/fixtures/a.svg', rating: 1 } });
    const next = fixture.state.activePhoto?.url;
    assert.ok(next && next !== '/fixtures/a.svg', 'the actual dispatcher selected a different photo');
    await expect.poll(() => page.evaluate(() => window.__state?.activePhoto?.url)).toBe(next);
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'hidden');
    await expect(page.getByRole('status').filter({ hasText: 'Confirming slideshow synchronization' })).toBeVisible();
    await page.clock.runFor(1100);
    await expect.poll(() => fixture.connectionCount).toBe(before + 1);
    await expect.poll(() => page.evaluate(() => window.__state?.activePhoto?.url)).toBe(next);
    await shown(next.split('/').at(-1).replace('.svg', ''));
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'visible');
    await page.clock.runFor(5000);
    assert.equal(fixture.connectionCount, before + 1, 'the successful recovery does not reconnect again');
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, ['a', 'b', 'c'].map(id => photo(id)), { observeActivePhoto: true }],
  ['a missing photo hint recovery snapshot does not cause a reconnect storm', async ({ fixture, page, shown }) => {
    const before = fixture.connectionCount;
    fixture.holdBroadcastSync(true);
    fixture.holdTargetedSync(true);
    await fixture.dispatch({ type: 'rate-photo', payload: { url: '/fixtures/a.svg', rating: 1 } });
    const next = fixture.state.activePhoto?.url;
    assert.ok(next && next !== '/fixtures/a.svg');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'hidden');
    await page.clock.runFor(1100);
    await expect.poll(() => fixture.connectionCount).toBe(before + 1);
    await page.clock.runFor(5000);
    assert.equal(fixture.connectionCount, before + 1, 'a missing recovery snapshot is not retried forever');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'hidden');
    fixture.holdTargetedSync(false);
    fixture.holdBroadcastSync(false);
    fixture.broadcastStateSync();
    await shown(next.split('/').at(-1).replace('.svg', ''));
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'visible');
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, ['a', 'b', 'c'].map(id => photo(id)), { observeActivePhoto: true }],
  ['a pending photo hint recovers after a conflicting consent epoch', async ({ fixture, page, shown }) => {
    const before = fixture.connectionCount;
    const originalRevision = fixture.state.fallbackConsentRevision;
    const conflictingRevision = '00000000-0000-4000-8000-000000000000:1';
    assert.notEqual(originalRevision, conflictingRevision);
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const consent = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(consent).toBeEnabled();
    await page.evaluate(revision => {
      window.__conflictingSnapshots = 0;
      window.__socket.on('state-sync', snapshot => {
        if (snapshot.fallbackConsentRevision === revision) window.__conflictingSnapshots++;
      });
    }, conflictingRevision);
    fixture.holdBroadcastSync(true);
    await fixture.select('b');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'hidden');
    fixture.state.fallbackConsentRevision = conflictingRevision;
    fixture.holdBroadcastSync(false);
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__conflictingSnapshots)).toBe(1);
    await expect(consent).toBeDisabled();
    await expect.poll(() => page.evaluate(() => window.__state?.fallbackConsentRevision)).toBe(originalRevision);
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'hidden');
    await page.clock.runFor(1100);
    await expect.poll(() => fixture.connectionCount).toBe(before + 1);
    await expect.poll(() => page.evaluate(() => window.__state?.fallbackConsentRevision)).toBe(conflictingRevision);
    await expect(consent).toBeEnabled();
    await shown('b');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'visible');
    await page.clock.runFor(5000);
    assert.equal(fixture.connectionCount, before + 1);
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, ['a', 'b', 'c'].map(id => photo(id)), { observeActivePhoto: true }],
  ['an ordinary transition stays visible between ordered announcements', async ({ fixture, page, shown }) => {
    await page.evaluate(() => {
      window.__orderedHintProbe = { delivered: false, hidden: false };
      const check = () => {
        const active = document.querySelector('.slide.active');
        if (!active || getComputedStyle(active).visibility === 'hidden'
          || [...document.querySelectorAll('[role=status]')].some(node => node.textContent.includes('Confirming slideshow synchronization'))) {
          window.__orderedHintProbe.hidden = true;
        }
      };
      window.__orderedHintObserver = new MutationObserver(check);
      window.__orderedHintObserver.observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
      window.__socket.once('photo-update', photo => { window.__orderedHintProbe.delivered = photo?.url === '/fixtures/slow.svg'; });
    });
    fixture.pauseNextAnnouncementPair();
    await fixture.select('slow');
    assert.deepEqual(fixture.pausedAnnouncementPair.events, ['state-sync', 'photo-update']);
    assert.ok(fixture.pausedAnnouncementPair.resume, 'the second announcement is held');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await shown('a');
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'visible');
    await expect(page.getByRole('status').filter({ hasText: 'Confirming slideshow synchronization' })).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.__orderedHintProbe.delivered), false, 'the held hint has not arrived');
    await expect.poll(() => page.evaluate(() => window.__state?.activePhoto?.url)).toBe('/fixtures/slow.svg');
    await page.evaluate(() => { window.__beforeOrderedHintState = window.__state; });
    fixture.resumeSecondAnnouncement();
    await expect.poll(() => page.evaluate(() => window.__orderedHintProbe.delivered
      && window.__state !== window.__beforeOrderedHintState && window.__state?.activePhoto?.url === '/fixtures/slow.svg')).toBe(true);
    await page.clock.runFor(50);
    await expect(page.locator('.slide.active')).toHaveCSS('visibility', 'visible');
    await expect(page.getByRole('status').filter({ hasText: 'Confirming slideshow synchronization' })).toHaveCount(0);
    assert.equal(await page.evaluate(() => { window.__orderedHintObserver.disconnect(); return window.__orderedHintProbe.hidden; }), false,
      'the credited frame was never hidden during the ordered announcements');
    fixture.releaseSlow();
    await shown('slow');
  }, [...landscapePhotos(), photo('slow')]],
  ['a slow transition keeps the credited previous image visible', async ({ fixture, page, shown }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await shown('a');
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(0);
    await expect(page.locator('.slide.active')).not.toContainText('Loading next image');
    await expect(page.locator('.photo-title')).toHaveText('a');
    fixture.releaseSlow();
    await shown('slow');
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [...landscapePhotos(), photo('slow')]],
  ['a slow portrait transition holds the previous single image', async ({ fixture, page, shown }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await shown('a');
    fixture.releaseSlow();
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(2);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [photo('a'), photo('slow', 'portrait'), photo('p1', 'portrait')]],
  ['a slow landscape transition holds the previous split frame', async ({ fixture, page }) => {
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(2);
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(2);
    fixture.releaseSlow();
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(1);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [photo('p1', 'portrait'), photo('p2', 'portrait'), photo('slow')]],
  ['removed prior image is not held when a slow selection starts', async ({ fixture, page }) => {
    fixture.state.photosList = fixture.state.photosList.filter(row => row.url !== '/fixtures/a.svg');
    fixture.collections.Fixture = fixture.collections.Fixture.filter(row => row.url !== '/fixtures/a.svg');
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(0);
    fixture.releaseSlow();
    await expect.poll(() => page.evaluate(activeBackground)).toContain('/fixtures/slow.svg');
  }, [...landscapePhotos(), photo('slow')]],
  ['removed prior image is cleared during a held transition', async ({ fixture, page }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    fixture.state.photosList = fixture.state.photosList.filter(row => row.url !== '/fixtures/a.svg');
    fixture.collections.Fixture = fixture.collections.Fixture.filter(row => row.url !== '/fixtures/a.svg');
    fixture.broadcastStateSync();
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(0);
    fixture.releaseSlow();
    await expect.poll(() => page.evaluate(activeBackground)).toContain('/fixtures/slow.svg');
  }, [...landscapePhotos(), photo('slow')]],
  ['empty selection clears the old frame during a pending load', async ({ fixture, page }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    fixture.state.activePhoto = null; fixture.state.activeSecondPhoto = null;
    fixture.state.photosList = []; fixture.collections.Fixture = [];
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.currentFrame.primary)).toBeNull();
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(0);
    fixture.releaseSlow();
  }, [...landscapePhotos(), photo('slow')]],
  ['remote identifies selected photo while TV holds the old frame', async ({ fixture, page, shown }) => {
    const remote = await page.context().newPage();
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await fixture.select('slow');
      await expect.poll(() => fixture.slowPending).toBe(true);
      await shown('a');
      await expect(remote.locator('.direct-curation-context')).toContainText('Editing selected photo: slow');
      await expect(remote.getByText('The TV may still show the previous image while this selection loads.', { exact: true })).toBeVisible();
      fixture.releaseSlow();
    } finally { await remote.close(); }
  }, [...landscapePhotos(), photo('slow')]],
  ['completed transition keeps the old image behind the new one', async ({ fixture, page, shown }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    fixture.releaseSlow(); await shown('slow');
    await expect(page.locator('.slide:not(.active)')).toHaveAttribute('aria-hidden', 'true');
    assert.equal(await page.locator('.slide.active .single-slide-container').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(0, 0, 0)');
  }, [...landscapePhotos(), photo('slow')]],
  ['an ineligible current selection is removed even if still named active', async ({ fixture, page }) => {
    const snapshot = await page.evaluate(() => structuredClone(window.__state));
    snapshot.photosList = snapshot.photosList.filter(row => row.url !== '/fixtures/a.svg');
    fixture.emitJob('state-sync', snapshot);
    await expect.poll(() => page.evaluate(() => window.__state.currentFrame.primary?.url)).toBe('/fixtures/a.svg');
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(0);
  }],
  ['an ineligible pending target is never presented after loading', async ({ fixture, page }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    const snapshot = await page.evaluate(() => structuredClone(window.__state));
    snapshot.photosList = snapshot.photosList.filter(row => row.url !== '/fixtures/slow.svg');
    fixture.emitJob('state-sync', snapshot);
    await expect.poll(() => page.evaluate(() => window.__state.photosList.some(row => row.url === '/fixtures/slow.svg'))).toBe(false);
    fixture.releaseSlow(); await page.clock.fastForward(1000);
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [...landscapePhotos(), photo('slow')]],
  ['a slow secondary change preserves the established primary timer', async ({ fixture, page, elapsed }) => {
    await elapsed(INTERVAL - 100);
    const slow = photo('slow', 'portrait');
    fixture.state.photosList = [...fixture.state.photosList, slow];
    fixture.collections.Fixture = [...fixture.collections.Fixture, slow];
    const changedPair = Array.from({ length: 30 }, (_, index) => fixture.state.splitSeed + index + 1)
      .map(splitSeed => buildSnapshot(buildDomainState({ ...fixture.state, splitSeed }, fixture.collections)))
      .find(snapshot => snapshot.activeSecondPhoto?.url === slow.url);
    assert.ok(changedPair, 'Fixture must select the held portrait as secondary');
    fixture.state.splitSeed = changedPair.playback.splitSeed; fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.currentFrame.secondary?.url)).toBe('/fixtures/slow.svg');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(1);
    await page.clock.fastForward(200);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    fixture.releaseSlow();
  }, [photo('p1', 'portrait'), photo('p2', 'portrait')]],
  ['a slow single-to-split change preserves the established primary timer', async ({ fixture, page, elapsed }) => {
    await fixture.dispatch({ type: 'patch-state', payload: { splitPortrait: false } });
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(1);
    await elapsed(INTERVAL - 100);
    const slow = photo('slow', 'portrait');
    fixture.state.photosList = [...fixture.state.photosList, slow];
    fixture.collections.Fixture = [...fixture.collections.Fixture, slow];
    const changedPair = Array.from({ length: 30 }, (_, index) => fixture.state.splitSeed + index + 1)
      .map(splitSeed => buildSnapshot(buildDomainState({ ...fixture.state, splitSeed, splitPortrait: true }, fixture.collections)))
      .find(snapshot => snapshot.activeSecondPhoto?.url === slow.url);
    assert.ok(changedPair, 'Fixture must select the held portrait as secondary');
    fixture.state.splitSeed = changedPair.playback.splitSeed;
    await fixture.dispatch({ type: 'patch-state', payload: { splitPortrait: true } });
    await expect.poll(() => fixture.slowPending).toBe(true);
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(1);
    await page.clock.fastForward(200);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    fixture.releaseSlow();
  }, [photo('p1', 'portrait'), photo('p2', 'portrait')]],
  ['legacy string rating one remains playable as a selected primary', async ({ page, shown }) => {
    await shown('a'); await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(1);
  }, [{ ...photo('a'), rating: '1' }]],
  ['legacy string rating one remains playable as a selected secondary', async ({ page }) => {
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(2);
  }, [photo('p1', 'portrait'), { ...photo('p2', 'portrait'), rating: '1' }]],
  ['returning to the displayed image cancels the pending transition', async ({ fixture, page, shown }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await fixture.select('a');
    await shown('a');
    fixture.releaseSlow();
    await page.clock.fastForward(1000);
    await shown('a');
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [...landscapePhotos(), photo('slow')]],
  ['slow loading does not consume the new primary display time', async ({ fixture, page, shown, elapsed }) => {
    await elapsed(10000);
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await page.clock.fastForward(5000);
    await shown('a');
    fixture.releaseSlow();
    await shown('slow');
    await elapsed(INTERVAL - 1);
    assert.strictEqual(fixture.count('next-photo'), 0);
    await elapsed(INTERVAL + 1000);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }, [...landscapePhotos(), photo('slow')]],
  ['metadata and repeated snapshots keep the original deadline', async ({ fixture, page, elapsed }) => {
    await elapsed(INTERVAL - 100);
    await fixture.dispatch({ type: 'set-photo-crop', payload: { url: '/fixtures/a.svg', cropPercent: 70 } });
    await fixture.dispatch({ type: 'report-photo-metadata', payload: { url: '/fixtures/a.svg', orientation: 'landscape', width: 1280, height: 720 } });
    fixture.collections.Fixture[0].title = 'Updated title';
    fixture.state.photosList.find(row => row.url === '/fixtures/a.svg').title = 'Updated title';
    fixture.broadcastStateSync();
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => {
      const { width, cropPercent, title } = window.__state.currentFrame.primary;
      return { width, cropPercent, title };
    })).toEqual({ width: 1280, cropPercent: 70, title: 'Updated title' });
    await elapsed(INTERVAL + 1000);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }],
  ['interval changes replace the previous timer', async ({ fixture, page, elapsed }) => {
    await elapsed(INTERVAL - 100);
    await fixture.dispatch({ type: 'patch-state', payload: { slideshowInterval: 30000 } });
    await expect.poll(() => page.evaluate(() => window.__state.slideshowInterval)).toBe(30000);
    await page.clock.fastForward(29999);
    assert.strictEqual(fixture.count('next-photo'), 0);
    await page.clock.fastForward(2);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }],
  ['unmounting the TV clears its rotation timer', async ({ fixture, page, elapsed }) => {
    await elapsed(INTERVAL - 100);
    await page.getByRole('button', { name: /Switch to Remote/ }).evaluate(button => button.click());
    await expect(page.locator('.slideshow-container')).toHaveCount(0);
    await page.clock.fastForward(INTERVAL * 2);
    assert.strictEqual(fixture.count('next-photo'), 0);
  }],
  ['a loaded image waits for decode before replacing the previous frame', async ({ fixture, page, shown }) => {
    await page.evaluate(() => {
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = function () {
        if (!this.src.endsWith('/fixtures/b.svg')) return decode.call(this);
        return new Promise(resolve => { window.releaseFixtureDecode = () => resolve(decode.call(this)); });
      };
    });
    await fixture.select('b');
    await expect.poll(() => page.evaluate(() => typeof window.releaseFixtureDecode)).toBe('function');
    await shown('a');
    await page.evaluate(() => window.releaseFixtureDecode());
    await shown('b');
  }],
  ['reduced motion disables slideshow fade and image movement', async ({ page }) => {
    const slide = page.locator('.slide.active'), image = slide.locator('.single-slide-image');
    await expect(slide).toHaveCSS('animation-name', 'slideFadeIn');
    await expect(image).toHaveCSS('animation-name', 'kenBurns');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(slide).toHaveCSS('animation-name', 'none');
    await expect(image).toHaveCSS('animation-name', 'none');
  }, landscapePhotos(), { widgets: { animations: true } }],
  ['the incoming slide fades over an opaque outgoing frame', async ({ fixture, page, shown }) => {
    await page.addStyleTag({ content: '.tv-dashboard-ui { visibility: hidden; }' });
    // Establish an opaque baseline independently of the fixture's frozen clock.
    await page.locator('.slide.active').evaluate(slide => { slide.style.animation = 'none'; });
    const center = await page.evaluate(() => ({ x: Math.floor(innerWidth / 2), y: Math.floor(innerHeight / 2) }));
    const pixel = async () => [...await require('sharp')(await page.screenshot({
      clip: { ...center, width: 1, height: 1 }
    })).removeAlpha().raw().toBuffer()];
    const before = await pixel();
    assert.ok(Math.max(...before) > 48, 'fixture starts with a visibly non-black photo');
    await fixture.select('b');
    await shown('b');
    await expect(page.locator('.slide:not(.active)')).toHaveCSS('opacity', '1');
    await expect(page.locator('.slide.active')).toHaveCSS('animation-name', 'slideFadeIn');
    const opacity = await page.locator('.slide.active').evaluate(slide => {
      slide.style.animationDelay = '-750ms';
      slide.style.animationPlayState = 'paused';
      return Number(getComputedStyle(slide).opacity);
    });
    assert.ok(opacity > 0 && opacity < 1, 'sample is taken inside the fade');
    const during = await pixel();
    assert.ok(during.every((channel, i) => Math.abs(channel - before[i]) <= 5),
      `the equal-color frame must not darken during crossfade: ${before} -> ${during}`);
  }],
  ['an unavailable selection keeps the eligible frame without changing curation', async env => {
    const { fixture, page, shown } = env;
    await fixture.select('broken');
    await exhaustRetries(env);
    await shown('a');
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(0);
    assert.equal(fixture.state.activePhoto.url, '/fixtures/broken.svg');
    assert.equal(fixture.count('next-photo'), 0, 'failure does not issue an early advance');
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.collections.Fixture.find(row => row.url.includes('broken')).rating, 10);
    assert.equal(fixture.collections.Fixture.find(row => row.url.includes('broken')).isBroken, undefined);
    await page.clock.fastForward(INTERVAL + 100);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    const next = fixture.state.activePhoto.url.split('/').at(-1).replace('.svg', '');
    assert.notEqual(next, 'broken');
    await shown(next);
  }],
  ['restored eligibility cannot strand a removed held frame', async env => {
    const { fixture, page } = env;
    await fixture.select('broken');
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(1000);
    const saved = fixture.collections.Fixture.find(row => row.url === '/fixtures/a.svg');
    fixture.collections.Fixture = fixture.collections.Fixture.filter(row => row.url !== saved.url);
    fixture.state.photosList = fixture.state.photosList.filter(row => row.url !== saved.url);
    fixture.broadcastStateSync();
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(0);
    fixture.collections.Fixture.push(saved);
    fixture.state.photosList.push({ ...saved });
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.photosList.some(row => row.url === '/fixtures/a.svg'))).toBe(true);
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(1);
    await page.clock.fastForward(INTERVAL + 100);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }],
  ['an unavailable first frame receives the normal interval', async env => {
    const { fixture, page } = env;
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(1);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCSS('background-image', /linear-gradient/);
    await expect(page.locator('.slideshow-container')).toHaveCSS('background-image', /linear-gradient/);
    assert.equal(fixture.count('next-photo'), 0);
    await page.clock.fastForward(INTERVAL - 1000);
    assert.equal(fixture.count('next-photo'), 0);
    await page.clock.fastForward(1100);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [photo('broken'), photo('a')], {initialUnavailable:true}],
  ['a single unavailable image retries after a normal timer tick', async env => {
    const { fixture, page, shown } = env;
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(1);
    await page.route('**/fixtures/broken.svg', route => route.fulfill({
      status: 200, contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"></svg>'
    }));
    await page.clock.fastForward(INTERVAL + 100);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    await shown('broken');
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.collections.Fixture[0].isBroken, undefined);
    assert.equal(fixture.collections.Fixture[0].rating, 10);
  }, [photo('broken')], {initialUnavailable:true}],
  ['a disconnected unavailable selection cannot advance or mark a photo', async env => {
    const { fixture, page, shown } = env;
    await fixture.select('broken');
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(1000);
    await page.evaluate(() => window.__socket.disconnect());
    await exhaustRetries(env);
    await shown('a');
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(0);
    await page.clock.fastForward(INTERVAL + 100);
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.collections.Fixture.find(row => row.url.includes('broken')).isBroken, undefined);
  }],
  ['a slow first secondary cannot start the rotation timer before a frame', async env => {
    const { fixture, page, shown } = env;
    await exhaustRetries(env);
    await shown('p1');
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(1);
    assert.equal(fixture.count('next-photo'), 0);
    await page.clock.fastForward(14000);
    assert.equal(fixture.count('next-photo'), 0, 'first displayed frame gets its interval');
  }, [photo('p1', 'portrait'), photo('broken', 'portrait')], {initialUnavailable:true, slideshowInterval:15000}],
  ['an unavailable primary retains its selected split positions', async env => {
    const { fixture, page } = env;
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-half')).toHaveCount(2);
    await expect(page.locator('.slide.active .slide-half').nth(0).locator('.slide-unavailable')).toHaveCount(1);
    await expect.poll(() => page.locator('.slide.active .slide-half-image').getAttribute('style')).toContain('/fixtures/p1.svg');
    assert.equal(fixture.state.activePhoto.url, '/fixtures/broken.svg');
    assert.equal(fixture.state.activeSecondPhoto.url, '/fixtures/p1.svg');
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.count('next-photo'), 0);
  }, [photo('broken', 'portrait'), photo('p1', 'portrait')], {initialUnavailable:true}],
  ['all unavailable photos advance only on normal timer intervals', async env => {
    const { fixture, page } = env;
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveText('Image temporarily unavailable');
    for (let tick = 1; tick <= 2; tick++) {
      await page.clock.fastForward(INTERVAL + 100);
      await expect.poll(() => fixture.count('next-photo')).toBe(tick);
      await exhaustRetries(env);
      await expect(page.locator('.slide.active .slide-unavailable')).toHaveText('Image temporarily unavailable');
      assert.equal(fixture.count('mark-photo-broken'), 0);
    }
    assert.ok(fixture.collections.Fixture.every(row => row.rating === 10 && row.isBroken === undefined));
  }, [
    { ...photo('broken'), url: '/fixtures/broken.svg?item=one' },
    { ...photo('broken'), url: '/fixtures/broken.svg?item=two' }
  ], {initialUnavailable:true}],
  ['unrelated snapshots do not restart selected-photo recovery', async env => {
    const { fixture, page, shown } = env;
    await fixture.select('broken');
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(1000);
    for (const delay of RETRY_DELAYS) {
      await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(delay);
      fixture.broadcastStateSync();
      await page.clock.fastForward(delay);
    }
    await shown('a');
    assert.equal(fixture.state.activePhoto.url, '/fixtures/broken.svg');
    assert.equal(fixture.count('next-photo'), 0);
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, landscapePhotos(), {slideshowInterval:60000}],
  ['no-op revisions from a second display do not restart a failing preload', async env => {
    const { fixture, page } = env;
    const healthy = await page.context().newPage();
    await healthy.route('**/fixtures/broken.svg', route => route.fulfill({
      status: 200, contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"></svg>'
    }));
    try {
      await healthy.goto(fixture.url + '/?mode=tv', {waitUntil:'domcontentloaded'});
      await expect.poll(() => healthy.evaluate(activeBackground)).toContain('/fixtures/broken.svg');
      await expect.poll(() => healthy.evaluate(() => window.__socket.connected)).toBe(true);
      const tick = async () => {
        const previous = fixture.state.slideshowRevision;
        const status = await healthy.evaluate(async () => (await fetch('/api/photos/next-smart', {
          method:'POST', headers:{'content-type':'application/json'},
          body:JSON.stringify({expectedRevision:window.__state.slideshowRevision, socketId:window.__socket.id})
        })).status);
        assert.equal(status, 200);
        await expect.poll(() => page.evaluate(() => window.__state.slideshowRevision)).not.toBe(previous);
      };
      const finishAttemptWithRevisions = async () => {
        for (const delay of RETRY_DELAYS) {
          await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(delay);
          await tick();
          await page.clock.fastForward(delay);
        }
        await expect(page.locator('.slide.active .slide-unavailable')).toHaveText('Image temporarily unavailable');
      };
      await finishAttemptWithRevisions();
      // A settled unavailable image starts a new attempt on the next tick;
      // later no-op ticks must not cancel that second attempt either.
      await page.evaluate(() => { window.retryWaits = []; });
      await tick();
      await finishAttemptWithRevisions();
      assert.equal(fixture.count('mark-photo-broken'), 0);
      assert.equal(fixture.collections.Fixture[0].rating, 10);
    } finally { await healthy.close(); }
  }, [photo('broken')], {initialUnavailable:true}],
  ['retrying a displayed unavailable frame keeps its rotation interval', async env => {
    const { fixture, page } = env;
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveText('Image temporarily unavailable');
    const healthy = await page.context().newPage();
    await healthy.route('**/fixtures/broken.svg', route => route.fulfill({
      status:200, contentType:'image/svg+xml',
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"></svg>'
    }));
    try {
      await healthy.goto(fixture.url + '/?mode=tv', {waitUntil:'domcontentloaded'});
      await expect.poll(() => healthy.evaluate(activeBackground)).toContain('/fixtures/broken.svg');
      await expect.poll(() => healthy.evaluate(() => window.__socket.connected)).toBe(true);
      let held = 0;
      await page.route('**/fixtures/broken.svg', () => { held++; });
      const status = await healthy.evaluate(async () => (await fetch('/api/photos/next-smart', {
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({expectedRevision:window.__state.slideshowRevision, socketId:window.__socket.id})
      })).status);
      assert.equal(status, 200);
      await expect.poll(() => held).toBeGreaterThan(0);
      await healthy.evaluate(() => window.__socket.disconnect());
      await page.clock.fastForward(15001);
      await expect.poll(() => fixture.count('next-photo')).toBe(2);
      assert.equal(fixture.count('mark-photo-broken'), 0);
    } finally { await healthy.close(); }
  }, [photo('broken')], {initialUnavailable:true, slideshowInterval:15000}],
  ['crop and title changes do not strand a pending preload', async env => {
    const { fixture, page, shown } = env;
    await fixture.select('broken');
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(1000);
    await fixture.dispatch({ type:'set-photo-crop', payload:{url:'/fixtures/broken.svg',cropPercent:70} });
    fixture.collections.Fixture.find(row => row.url.includes('broken')).title = 'Changed while loading';
    fixture.state.photosList.find(row => row.url.includes('broken')).title = 'Changed while loading';
    fixture.broadcastStateSync();
    await page.route('**/fixtures/broken.svg', route => route.fulfill({
      status:200, contentType:'image/svg+xml',
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"></svg>'
    }));
    await page.clock.fastForward(1000);
    await shown('broken');
    await expect(page.locator('.slide.active')).not.toContainText('Loading image');
    await expect(page.locator('.photo-title')).toHaveText('Changed while loading');
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.state.activePhoto.cropPercent, 70);
  }],
  ['a lagging client cannot advance a frame it has not presented', async env => {
    const { fixture, page } = env;
    await fixture.select('broken');
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(1000);
    await page.clock.fastForward(5000);
    const healthy = await page.context().newPage();
    await healthy.route('**/fixtures/broken.svg', route => route.fulfill({
      status:200, contentType:'image/svg+xml',
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"></svg>'
    }));
    try {
      await healthy.goto(fixture.url + '/?mode=tv', {waitUntil:'domcontentloaded'});
      await expect.poll(() => healthy.evaluate(activeBackground)).toContain('/fixtures/broken.svg');
      await page.clock.fastForward(10500);
      assert.equal(fixture.state.activePhoto.url, '/fixtures/broken.svg');
      assert.equal(fixture.count('next-photo'), 0, 'neither client reached its presented-frame interval');
      assert.equal(fixture.count('mark-photo-broken'), 0);
    } finally {
      await healthy.close();
    }
  }, landscapePhotos(), {slideshowInterval:15000}],
  ['late successful preload cannot replace a newer selection', async ({ fixture, page, shown }) => {
    await fixture.select('slow');
    await expect.poll(() => fixture.slowPending).toBe(true);
    await fixture.select('b');
    await shown('b');
    fixture.releaseSlow();
    await page.clock.fastForward(1000);
    await shown('b');
    assert.equal(fixture.state.activePhoto.url, '/fixtures/b.svg');
    assert.equal(fixture.count('mark-photo-broken'), 0);
  }, [...landscapePhotos(), photo('slow')]],
  ['cancelled preloaders never emit late broken-image reports', async env => {
    const { fixture, page, shown } = env;
    await fixture.select('broken');
    await expect.poll(() => page.evaluate(() => window.retryWaits.at(-1)?.delay)).toBe(1000);
    await fixture.select('b');
    await shown('b');
    await page.clock.fastForward(20000);
    assert.strictEqual(fixture.count('mark-photo-broken'), 0);
    assert.strictEqual(fixture.count('next-photo'), 0);
    await shown('b');
  }],
  ['secondary and layout changes do not postpone primary rotation', async ({ fixture, page, elapsed }) => {
    await elapsed(INTERVAL - 100);
    const oldSecondary = fixture.state.activeSecondPhoto.url;
    const changedPair = Array.from({ length: 16 }, (_, index) => fixture.state.splitSeed + index + 1)
      .map(splitSeed => buildSnapshot(buildDomainState({ ...fixture.state, splitSeed }, fixture.collections)))
      .find(snapshot => snapshot.activeSecondPhoto.url !== oldSecondary);
    assert.ok(changedPair, 'Fixture must supply a different stable pair');
    fixture.state.splitSeed = changedPair.splitSeed;
    fixture.broadcastStateSync();
    const secondaryUrl = fixture.state.activeSecondPhoto.url;
    await expect.poll(() => page.locator('.slide.active .slide-half-image').nth(1).getAttribute('style')).toContain(secondaryUrl);
    await fixture.dispatch({ type: 'patch-state', payload: { splitPortrait: false } });
    await expect(page.locator('.slide.active .single-slide-image')).toHaveCount(1);
    await elapsed(INTERVAL + 1000);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
  }, portraitPhotos().filter(row => !row.url.includes('broken'))],
  ['a secondary failure preserves the healthy primary', async env => {
    const { fixture, page } = env;
    // Wait from paused fixture time: setup may already be >1s past the transition.
    const beforeWait = await page.evaluate(() => Date.now());
    await page.clock.fastForward(1000);
    assert.strictEqual(await page.evaluate(() => Date.now()) - beforeWait, 1000);
    assert.strictEqual(fixture.count('next-photo'), 0, 'the primary stays put during setup');
    // Keep only the primary and a broken portrait as pairing candidates.
    const rows = [photo('p1', 'portrait'), photo('broken', 'portrait')];
    fixture.collections.Fixture = rows;
    fixture.state.photosList = rows.map(row => ({ ...row }));
    fixture.broadcastStateSync();
    await exhaustRetries(env);
    await expect(page.locator('.slide.active .slide-unavailable')).toHaveCount(1);
    assert.equal(fixture.count('mark-photo-broken'), 0);
    assert.equal(fixture.collections.Fixture.find(row => row.url.includes('broken')).isBroken, undefined);
    await expect.poll(() => page.locator('.slide.active .slide-half-image').getAttribute('style')).toContain('/fixtures/p1.svg');
    assert.equal(await page.locator('.slide.active .slide-half').count(), 2, 'split frame retains both selected positions');
    assert.strictEqual(fixture.state.activePhoto.url, '/fixtures/p1.svg');
    assert.strictEqual(fixture.count('next-photo'), 0);
  }, portraitPhotos().filter(row => !row.url.includes('broken'))],
  ['a single-image pool keeps a stable frame across repeated timer ticks', async ({ fixture, page }) => {
    await page.clock.fastForward(INTERVAL + 1000);
    await expect.poll(() => fixture.count('next-photo')).toBe(1);
    await page.clock.fastForward(INTERVAL);
    await expect.poll(() => fixture.count('next-photo')).toBe(2);
    assert.strictEqual(fixture.state.activePhoto.url, '/fixtures/a.svg');
    assert.strictEqual(await page.locator('.slide').count(), 1);
  }, [photo('a')]]
];

const cursorCases = [
  ['active kiosk hides the cursor and mouse movement dismisses the screensaver', async ({ fixture, page }) => {
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    await expect(page.locator('.desktop-settings-drawer')).toHaveClass(/open/);
    await page.clock.fastForward(2999);
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
    await page.clock.fastForward(1);
    await expect(page.locator('body')).toHaveClass(/hide-cursor/);
    for (const selector of ['body', '.desktop-settings-btn', '.desktop-settings-drawer']) {
      assert.strictEqual(await page.locator(selector).evaluate(element => getComputedStyle(element).cursor), 'none');
    }
    // Pass the mount grace period before testing real kiosk dismissal.
    await page.clock.fastForward(5000);
    const dismissal = page.waitForResponse(response => response.url() === `${fixture.url}/api/state/screensaver` && response.request().method() === 'POST');
    await page.evaluate(() => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 40, clientY: 40 })));
    const response = await dismissal;
    assert.deepStrictEqual(response.request().postDataJSON(), { active: false });
    assert.ok(response.ok());
    await expect.poll(() => fixture.state.screensaverActive).toBe(false);
    await expect.poll(() => page.evaluate(() => window.__state.screensaverActive)).toBe(false);
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
    await page.clock.fastForward(3000);
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
  }, { screensaverActive: true }],
  ['activation rearms the kiosk cursor timer and deactivation restores the page', async ({ fixture, page }) => {
    await page.clock.fastForward(4000);
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
    fixture.state.screensaverActive = true;
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.screensaverActive)).toBe(true);
    await page.clock.fastForward(2999);
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
    await page.clock.fastForward(1);
    await expect(page.locator('body')).toHaveClass(/hide-cursor/);
    fixture.state.screensaverActive = false;
    fixture.broadcastStateSync();
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
  }, {}],
  ['admin TV preview never hides the page-wide cursor', async ({ page }) => {
    await page.clock.fastForward(4000);
    await expect(page.locator('body')).not.toHaveClass(/hide-cursor/);
    assert.notStrictEqual(await page.locator('body').evaluate(element => getComputedStyle(element).cursor), 'none');
  }, { screensaverActive: true, preview: true }]
];


const weatherCases = [
  ['legacy snapshots show the location by default and keep weather visible', async ({ page }) => {
    await expect(page.locator('.weather-city')).toHaveText(/Fixture City, Fixture Region/);
    await expect(page.locator('.weather-temp')).toHaveText('21°C');
    await expect(page.locator('.forecast-day')).toHaveCount(3);
  }, { widgets: { weather: true } }],
  ['admin toggles sync to the TV and survive a fresh page load without changing weather data', async ({ page, fixture }) => {
    const before = JSON.stringify({ weather: fixture.weather, location: fixture.state.manualLocation, photos: fixture.state.photosList });
    const remote = await page.context().newPage();
    remote.on('pageerror', error => fixture.errors.push(error));
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'System', exact: true }).click();
    const control = remote.getByRole('switch', { name: 'Show weather location', exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await control.focus();
    await control.press('Space');
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('.weather-city')).toHaveCount(0);
    await expect(page.locator('.weather-temp')).toHaveText('21°C');
    await expect(page.locator('.forecast-day')).toHaveCount(3);
    assert.deepStrictEqual(fixture.events.filter(({ event }) => event === 'patch-state').at(-1).payload, { widgets: { weatherLocation: false } });
    const firstSaved = fixture.persistence.collections.at(-1);
    assert.strictEqual(firstSaved.state.widgets.weatherLocation, false);
    assert.deepStrictEqual(fixture.persistence.env, []);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.weather-temp')).toHaveText('21°C');
    await expect(page.locator('.weather-city')).toHaveCount(0);
    await remote.reload({ waitUntil: 'domcontentloaded' });
    await remote.getByRole('button', { name: 'System', exact: true }).click();
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await control.click();
    await expect(page.locator('.weather-city')).toHaveText(/Fixture City, Fixture Region/);
    // TV settings use the same REST mutation boundary, not a second state owner.
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const tvControl = page.getByRole('switch', { name: 'Show weather location', exact: true });
    await tvControl.press('Enter');
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('.weather-city')).toHaveCount(0);
    await fixture.dispatch({ type: 'patch-state', payload: { widgets: { weather: false } } });
    await expect(page.locator('.weather-widget')).toHaveCount(0);
    await fixture.dispatch({ type: 'patch-state', payload: { widgets: { weather: true } } });
    await expect(page.locator('.weather-temp')).toHaveText('21°C');
    await expect(page.locator('.weather-city')).toHaveCount(0);
    assert.strictEqual(JSON.stringify({ weather: fixture.weather, location: fixture.state.manualLocation, photos: fixture.state.photosList }), before);
    assert.strictEqual(firstSaved.state.widgets.weatherLocation, false);
    assert.strictEqual(fixture.persistence.collections.at(-1).state.widgets.weatherLocation, false);
    await remote.close();
  }, { widgets: { weather: true, weatherLocation: true } }]
];

async function runPhotoEditSaveSafety(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage(), requests = [];
    remote.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/photos') requests.push(request.postDataJSON());
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const cases = [
        ['rating', 7, async () => remote.getByRole('button', { name: /Set rating 7 for/ }).click(), 'photo rating'],
        ['cropPercent', 49, async () => {
          const slider = remote.getByRole('slider', { name: /^Photo crop\/zoom/ });
          await slider.fill('49'); await remote.clock.runFor(40);
        }, 'photo crop'],
        ['preventPairing', true, async () => remote.getByRole('switch', { name: /^Allow Side-by-Side Pairing/ }).click(), 'photo pairing'],
        ['loved', true, async () => remote.getByRole('switch', { name: /^Permanent collection/ }).click(), 'loved photo']
      ];
      for (const [field, value, change, label] of cases) {
        await expect.poll(async () => {
          const observed = await remote.evaluate(() => ({ url: window.__state?.activePhoto?.url, revision: window.__state?.slideshowRevision }));
          return observed.url === fixture.state.activePhoto?.url && observed.revision === fixture.state.slideshowRevision;
        }).toBe(true);
        const selected = fixture.state.activePhoto.url;
        const clean = fixture.readPersisted(), duplicate = structuredClone(clean);
        duplicate.feeds.Other = [{ ...duplicate.feeds.Fixture[0] }];
        fixture.writePersistedFixture(duplicate);
        const start = requests.length;
        await change();
        const retry = remote.getByRole('button', { name: `Retry ${label} save`, exact: true });
        await expect(retry).toBeVisible();
        await expect(remote.getByRole('alert').filter({ hasText: 'save could not be confirmed' })).toContainText('may already be in memory');
        assert.deepEqual(fixture.readPersisted(), duplicate);
        fixture.writePersistedFixture(clean);
        await retry.click();
        await expect(retry).toHaveCount(0);
        await expect.poll(() => fixture.readPersisted().feeds.Fixture.find(row => row.url === selected)[field]).toBe(value);
        assert.deepEqual(requests[start + 1], requests[start], 'retry sends the original request');
      }
    } finally { await remote.close(); }
  }, portraitPhotos().filter(row => !row.url.includes('broken')), { strictPhotoEdits: true, actualStateRoute: true });
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage(), outcomes = [];
    remote.on('response', response => {
      if (response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/photos') outcomes.push(response.status());
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const preview = remote.locator('.swipe-pad [style*="ns-resize"]').first();
      await preview.scrollIntoViewIfNeeded();
      const box = await preview.boundingBox(); assert.ok(box);
      await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await remote.mouse.down();
      await expect.poll(() => remote.locator('.swipe-pad [style*="grabbing"]').count()).toBe(1);
      await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 12);
      await remote.clock.runFor(40);
      await expect.poll(() => outcomes).toEqual([200]);
      assert.ok(Number.isFinite(fixture.readPersisted().feeds.Fixture[0].cropPositionY));
      await remote.mouse.up();
      await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await remote.mouse.down();
      await expect.poll(() => remote.locator('.swipe-pad [style*="grabbing"]').count()).toBe(1);
      await remote.evaluate(() => {
        window.__heldPhotoListeners = Object.fromEntries(['state-sync', 'photo-update'].map(event => {
          const listeners = [...window.__socket.listeners(event)]; window.__socket.off(event); return [event, listeners];
        }));
      });
      const observed = await remote.evaluate(() => window.__state.activePhoto.url);
      await fixture.select('b'); assert.notEqual(fixture.state.activePhoto.url, observed);
      const before = fixture.readPersisted();
      await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 24);
      await remote.clock.runFor(40);
      const notice = remote.getByRole('alert').filter({ hasText: 'Photo selection changed or could not be confirmed' });
      await expect(notice).toContainText('vertical position');
      assert.deepEqual(outcomes, [200, 409]); assert.deepEqual(fixture.readPersisted(), before);
      await remote.mouse.up();
    } finally { await remote.close(); }
  }, landscapePhotos().filter(row => !row.url.includes('broken')), { strictPhotoEdits: true });
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage(), writes = [];
    let releaseConflict, conflictArrived = false, failNext = false;
    const held = new Promise(resolve => { releaseConflict = resolve; });
    remote.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/photos') writes.push(request.postDataJSON());
    });
    await remote.route('**/api/photos', async route => {
      if (failNext) {
        failNext = false;
        await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Synthetic unavailable"}' });
        return;
      }
      const response = await route.fetch();
      if (response.status() === 409) { conflictArrived = true; await held; }
      await route.fulfill({ response });
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const slider = remote.getByRole('slider', { name: /^Photo crop\/zoom/ });
      await expect(slider).toBeVisible();
      await remote.evaluate(() => {
        window.__heldPhotoListeners = Object.fromEntries(['state-sync', 'photo-update'].map(event => {
          const listeners = [...window.__socket.listeners(event)]; window.__socket.off(event); return [event, listeners];
        }));
      });
      const observed = await remote.evaluate(() => ({ url: window.__state.activePhoto.url, revision: window.__state.slideshowRevision }));
      await fixture.select('b');
      assert.notEqual(fixture.state.activePhoto.url, observed.url);
      assert.notEqual(fixture.state.slideshowRevision, observed.revision);
      assert.equal(await remote.evaluate(() => window.__state.activePhoto.url), observed.url, 'browser still sees old selection');
      const before = fixture.readPersisted();
      await slider.fill('37'); await remote.clock.runFor(40);
      await expect.poll(() => conflictArrived).toBe(true);
      await remote.evaluate(() => {
        for (const [event, listeners] of Object.entries(window.__heldPhotoListeners)) listeners.forEach(listener => window.__socket.on(event, listener));
        delete window.__heldPhotoListeners;
      });
      fixture.broadcastStateSync();
      await expect.poll(() => remote.evaluate(() => window.__state.activePhoto.url)).toBe(fixture.state.activePhoto.url);
      failNext = true;
      await slider.fill('40'); await remote.clock.runFor(40);
      const retry = remote.getByRole('button', { name: 'Retry photo crop save', exact: true });
      await expect(retry).toBeEnabled();
      await slider.fill('42');
      const preview = remote.locator('.swipe-pad [style*="ns-resize"]').first();
      await preview.scrollIntoViewIfNeeded(); const box = await preview.boundingBox(); assert.ok(box);
      await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await remote.mouse.down();
      await expect.poll(() => remote.locator('.swipe-pad [style*="grabbing"]').count()).toBe(1);
      await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 24);
      releaseConflict();
      const notices = remote.getByRole('alert').filter({ hasText: 'Photo selection changed or could not be confirmed' });
      await expect(notices).toHaveCount(3);
      await expect(notices.filter({ hasText: 'zoom 37%' })).toHaveCount(1);
      await expect(notices.filter({ hasText: 'zoom 42%' })).toHaveCount(1);
      await expect(notices.filter({ hasText: 'vertical position' })).toHaveCount(1);
      await expect(notices.first().getByRole('button', { name: /Retry/ })).toHaveCount(0);
      await expect(slider).toBeDisabled();
      await expect(retry).toBeDisabled();
      await retry.evaluate(button => {
        // Exercise the handler even though the native disabled button blocks clicks.
        button.disabled = false; button.click(); button.disabled = true;
      });
      await expect.poll(() => remote.locator('.swipe-pad [style*="grabbing"]').count()).toBe(0);
      await remote.clock.runFor(40);
      assert.equal(writes.length, 2, 'queued adjustments and retries do not send after a conflict');
      assert.deepEqual(fixture.readPersisted(), before);
      await remote.mouse.up();
      while (await notices.count()) await notices.first().getByRole('button', { name: 'Dismiss photo crop notice' }).click();
      await expect(retry).toBeEnabled();
      await expect(slider).toBeEnabled();
    } finally { releaseConflict(); await remote.close(); }
  }, landscapePhotos().filter(row => !row.url.includes('broken')), { strictPhotoEdits: true });
  for (const side of ['primary', 'secondary']) await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage(), requests = [], statuses = [];
    remote.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/photos') requests.push(request.postDataJSON());
    });
    remote.on('response', response => {
      if (response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/photos') statuses.push(response.status());
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await expect.poll(() => remote.evaluate(() => typeof window.__state?.slideshowRevision)).toBe('string');
      if (side === 'secondary') await remote.getByRole('button', { name: 'Select right photo', exact: true }).press('Enter');
      const original = await remote.evaluate(selectedSide => ({
        url: selectedSide === 'primary' ? window.__state.activePhoto.url : window.__state.activeSecondPhoto.url,
        revision: window.__state.slideshowRevision
      }), side);
      await remote.evaluate(() => {
        window.__heldPhotoListeners = Object.fromEntries(['state-sync', 'photo-update'].map(event => {
          const listeners = [...window.__socket.listeners(event)]; window.__socket.off(event); return [event, listeners];
        }));
      });
      await fixture.select('p2');
      assert.notEqual(fixture.state.slideshowRevision, original.revision);
      const before = fixture.readPersisted();
      const cases = [
        ['photo rating', 'rating 7', () => remote.getByRole('button', { name: /Set rating 7 for/ }).click()],
        ['loved photo', 'add to Permanent', () => remote.getByRole('switch', { name: /^Permanent collection/ }).click()],
        ['photo pairing', 'disable pairing', () => remote.getByRole('switch', { name: /^Allow Side-by-Side Pairing/ }).click()]
      ];
      for (const [label, detail, act] of cases) {
        await act();
        const notice = remote.getByRole('alert').filter({ hasText: 'Photo selection changed or could not be confirmed' });
        await expect(notice).toContainText(detail);
        await expect(notice).toContainText('was not applied');
        await expect(remote.getByRole('button', { name: /Set rating 7 for/ })).toBeDisabled();
        await expect(remote.getByRole('switch', { name: /^Permanent collection/ })).toBeDisabled();
        await expect(remote.getByRole('switch', { name: /^Allow Side-by-Side Pairing/ })).toBeDisabled();
        await notice.getByRole('button', { name: `Dismiss ${label} notice` }).click();
      }
      assert.deepEqual(statuses, [409, 409, 409]);
      assert.equal(requests.length, 3);
      assert.ok(requests.every(request => request.url === original.url
        && request.expectedSelection.revision === original.revision && request.expectedSelection.side === side));
      assert.deepEqual(fixture.readPersisted(), before);
    } finally { await remote.close(); }
  }, portraitPhotos().filter(row => !row.url.includes('broken')), { strictPhotoEdits: true });
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    let attempts = 0;
    await remote.route('**/api/photos', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      attempts++;
      if (attempts !== 1) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200, 'the first write committed before its acknowledgement was lost');
      await route.abort('failed');
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await expect.poll(() => remote.evaluate(() => typeof window.__state?.slideshowRevision)).toBe('string');
      const original = fixture.state.activePhoto.url;
      await remote.getByRole('button', { name: /Set rating 7 for/ }).click();
      const retry = remote.getByRole('button', { name: 'Retry photo rating save', exact: true });
      await expect(retry).toBeVisible();
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row => row.url === original).rating, 7);
      await fixture.select('b');
      await expect.poll(() => remote.evaluate(() => window.__state?.slideshowRevision)).toBe(fixture.state.slideshowRevision);
      await retry.click();
      const notice = remote.getByRole('alert').filter({ hasText: 'Photo selection changed or could not be confirmed' });
      await expect(notice).toContainText('This attempt was not applied');
      await expect(notice).toContainText('an earlier attempt may already have applied');
      assert.equal(attempts, 2);
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row => row.url === original).rating, 7);
    } finally { await remote.close(); }
  }, landscapePhotos().filter(row => !row.url.includes('broken')), { strictPhotoEdits: true, actualStateRoute: true });
  console.log('PASS: Direct Control photo edits retain failed intent and reject stale selections');
}

async function runWeatherLocationSaveSafety(browser) {
  for (const mode of ['remote', 'dashboard']) {
    await withFixture(browser, async ({ page, fixture }) => {
      const stored = fixture.readPersisted();
      stored.feeds.Other = [{ ...stored.feeds.Fixture[0], title: 'Other occurrence' }];
      fixture.writePersistedFixture(stored);
      const before = fixture.readPersisted();
      const view = mode === 'remote' ? await page.context().newPage() : page;
      try {
        if (mode === 'remote') {
          await view.goto(fixture.url + '/?mode=remote');
          await view.getByRole('button', { name: 'System', exact: true }).click();
        } else await view.locator('.desktop-settings-btn').evaluate(button => button.click());
        const toggle = view.getByRole('switch', { name: 'Show weather location', exact: true });
        await toggle.click();
        const retry = view.getByRole('button', { name: 'Retry weather location save', exact: true });
        await expect(retry).toBeVisible();
        await expect(view.getByRole('status').filter({ hasText: 'Save not confirmed' })).toContainText('may replace newer changes');
        assert.deepEqual(fixture.readPersisted(), before);
        const repaired = fixture.readPersisted(); delete repaired.feeds.Other;
        fixture.writePersistedFixture(repaired); // Fixture-only resolution.
        await retry.click();
        await expect.poll(() => fixture.readPersisted().widgets?.weatherLocation).toBe(false);
        await expect(retry).toHaveCount(0);
        await expect(toggle).toHaveAttribute('aria-checked', 'false');
      } finally {
        if (mode === 'remote') await view.close();
      }
    }, landscapePhotos(), { widgets: { weather: true, weatherLocation: true } });
  }
  console.log('PASS: weather location duplicate refusal and explicit retry in remote and Dashboard');
}

// The same real REST/interpreter/store path is used by the isolated browser fixture.
const openComment = async page => {
  const details = page.locator('.photo-comment-disclosure');
  if (!await details.evaluate(element => element.open)) await details.locator('summary').click();
};
const commentCases = [
  ['private comment create/edit/clear is durable plain text and absent from TV/state', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    await remote.goto(fixture.url + '/?mode=remote');
    await openComment(remote);
    const text = remote.getByRole('textbox', { name: 'Private photo comment', exact: true });
    await expect(text).toBeEnabled();
    const before = JSON.stringify(fixture.collections);
    for (const comment of ['<script>window.commentInjected = true</script>\nPrivate note', 'Edited private note']) {
      await text.fill(comment);
      await remote.getByRole('button', { name: 'Save comment', exact: true }).click();
      await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Comment saved');
      await remote.reload();
      await openComment(remote);
      await expect(text).toHaveValue(comment);
      assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, comment);
    }
    assert.equal(await remote.evaluate(() => window.commentInjected), undefined);
    assert.ok(!JSON.stringify(fixture.refreshSnapshot()).includes('Edited private note'));
    fixture.state.splitSeed += 1;
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.splitSeed)).toBe(fixture.state.splitSeed);
    assert.ok(!(await page.evaluate(() => JSON.stringify(window.__state))).includes('Edited private note'));
    assert.ok(!(await page.locator('body').innerText()).includes('Edited private note'));
    assert.equal(JSON.stringify(fixture.collections), before);
    await text.fill('');
    await remote.locator('.photo-comment-disclosure summary').click();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Unsaved comment');
    assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, 'Edited private note');
    await openComment(remote);
    await expect(text).toHaveValue('');
    await expect(remote.getByRole('button', { name: 'Save comment', exact: true })).toBeEnabled();
    await remote.getByRole('button', { name: 'Clear comment', exact: true }).click();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toBeEmpty();
    await expect(text).toHaveValue('');
    await remote.reload();
    await openComment(remote);
    await expect(text).toHaveValue('');
    assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, '');
    await remote.close();
  }],
  ['comment read/save errors retain drafts and allow retry without false success', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    let failRead = true, failSave = true;
    await remote.route('**/api/admin/photo-comment**', route => {
      const method = route.request().method();
      return (method === 'GET' ? failRead : failSave)
        ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Injected comment failure"}' })
        : route.continue();
    });
    await remote.goto(fixture.url + '/?mode=remote');
    await openComment(remote);
    const text = remote.getByRole('textbox', { name: 'Private photo comment', exact: true });
    await expect(remote.getByRole('alert')).toHaveText('Injected comment failure');
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Unable to load comment');
    await expect(text).toBeDisabled();
    failRead = false;
    await remote.getByRole('button', { name: 'Retry loading comment' }).click();
    await expect(text).toBeEnabled();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toBeEmpty();
    await text.fill('Unsaved private draft');
    await remote.getByRole('button', { name: 'Save comment', exact: true }).click();
    await expect(remote.getByRole('alert')).toHaveText('Injected comment failure');
    await remote.locator('.photo-comment-disclosure summary').click();
    await expect(text).not.toBeVisible();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Comment save not confirmed');
    await openComment(remote);
    await expect(text).toHaveValue('Unsaved private draft');
    assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, '');
    failSave = false;
    await remote.getByRole('button', { name: 'Save comment', exact: true }).click();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Comment saved');
    await text.fill('Draft after saved comment');
    failSave = true;
    await remote.getByRole('button', { name: 'Clear comment', exact: true }).click();
    await expect(remote.getByRole('alert')).toHaveText('Injected comment failure');
    await expect(text).toHaveValue('Draft after saved comment');
    assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, 'Unsaved private draft');
    await remote.close();
  }],
  ['left/right selection keeps separate drafts and isolates delayed save responses', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    await remote.goto(fixture.url + '/?mode=remote');
    await openComment(remote);
    const text = remote.getByRole('textbox', { name: 'Private photo comment', exact: true });
    await expect(text).toBeEnabled();
    await text.fill('Left draft');
    await remote.getByRole('button', { name: 'Select right photo', exact: true }).click();
    await openComment(remote);
    await expect(text).toHaveValue('');
    await expect(text).toBeEnabled();
    await text.fill('Right draft');
    const rightUrl = fixture.state.activeSecondPhoto.url;
    const rightRating = remote.getByRole('group', { name: /^Photo rating/ });
    await rightRating.getByRole('button',{name:/^Set rating 5 for /}).click();
    await expect(rightRating.getByText('5 / 10',{exact:true})).toBeVisible();
    await rightRating.getByRole('button',{name:'Reset to unrated',exact:true}).click();
    await expect(rightRating.getByText('Unrated',{exact:true})).toBeVisible();
    assert.equal(fixture.collections.Fixture.find(row => row.url === rightUrl).rating, null);
    assert.equal(fixture.collections.Fixture[0].rating, 10);
    await remote.getByRole('button', { name: 'Select left photo', exact: true }).press('Enter');
    await expect(text).toHaveValue('Left draft');
    let release;
    await remote.route('**/api/admin/photo-comment', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await new Promise(resolve => { release = resolve; });
      await route.continue();
    });
    await remote.getByRole('button', { name: 'Save comment', exact: true }).click();
    await expect(text).toBeDisabled();
    await remote.locator('.photo-comment-disclosure summary').click();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Saving comment…');
    await remote.getByRole('button', { name: 'Select right photo', exact: true }).click();
    await openComment(remote);
    await expect(text).toHaveValue('Right draft');
    await expect.poll(() => typeof release).toBe('function');
    release();
    await expect.poll(() => fixture.commentStore.read(fixture.collections.Fixture[0]).comment).toBe('Left draft');
    await expect(text).toHaveValue('Right draft');
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Unsaved comment');
    await remote.getByRole('button', { name: 'Select left photo', exact: true }).click();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Comment saved');
    await expect(text).not.toBeVisible();
    await openComment(remote);
    await expect(text).toHaveValue('Left draft');
    await expect(remote.getByRole('button', { name: 'Save comment', exact: true })).toBeDisabled();
    await remote.close();
  }, portraitPhotos().filter(row => !row.url.includes('broken'))],
  ['a delayed read cannot overwrite the newly selected portrait comment', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    let first = true, release;
    await remote.route('**/api/admin/photo-comment?*', async route => {
      if (!first) return route.continue();
      first = false;
      await new Promise(resolve => { release = resolve; });
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"comment":"Old delayed response"}' });
    });
    await remote.goto(fixture.url + '/?mode=remote');
    await openComment(remote);
    const text = remote.getByRole('textbox', { name: 'Private photo comment', exact: true });
    await expect(text).toBeDisabled();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Loading comment…');
    await expect.poll(() => typeof release).toBe('function');
    await remote.getByRole('button', { name: 'Select right photo', exact: true }).click();
    await openComment(remote);
    await expect(text).toBeEnabled();
    await text.fill('New portrait draft');
    // Register before releasing so a fast response cannot race the observer.
    const settled = remote.waitForResponse(response => response.url().includes('photo-comment') && response.status() === 200);
    release();
    await settled;
    await expect(text).toHaveValue('New portrait draft');
    await remote.close();
  }, portraitPhotos().filter(row => !row.url.includes('broken'))]
,
  ['compact comment disclosure preserves drafts, cues and keyboard/touch layout without writes', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    const text = remote.getByRole('textbox', { name: 'Private photo comment', exact: true });
    const disclosure = remote.locator('.photo-comment-disclosure summary');
    let writes = 0;
    remote.on('request', request => { if (request.method() === 'PATCH') writes += 1; });
    for (const width of [320, 375, 1280]) {
      await remote.setViewportSize({ width, height: 850 });
      await remote.goto(fixture.url + '/?mode=remote');
      const status = remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status');
      await expect(status).toBeEmpty();
      await expect(status).toHaveAttribute('aria-live', 'polite');
      const geometry = await disclosure.evaluate(summary => {
        const details = summary.parentElement, section = details.parentElement;
        const card = section.closest('.remote-card');
        const scale = card.querySelector('.direct-permanent-control').getBoundingClientRect();
        return { gap: details.getBoundingClientRect().top - scale.bottom,
          statusHeight: section.querySelector('[role="status"]').getBoundingClientRect().height,
          commentHeight: section.getBoundingClientRect().height, disclosureHeight: details.getBoundingClientRect().height };
      });
      assert.ok(geometry.gap >= 0 && geometry.gap <= 12, 'Curation gap is compact, not stacked margins');
      assert.equal(geometry.statusHeight, 0, 'Clean-empty live region reserves no row');
      assert.equal(geometry.commentHeight, geometry.disclosureHeight, 'Only Add comment occupies the clean section');
      await expect(text).not.toBeVisible();
      await expect(disclosure).toHaveText('Add comment');
      assert.ok((await disclosure.boundingBox()).height >= 44);
      await disclosure.focus();
      await disclosure.press('Enter');
      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      await expect(disclosure).toBeFocused();
      const focusOutline = await disclosure.evaluate(el => getComputedStyle(el).outlineStyle);
      assert.notEqual(focusOutline, 'none', 'Keyboard disclosure focus remains visible');
      await text.fill('Private draft retained');
      await disclosure.press('Space');
      await expect(disclosure).toBeFocused();
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
      await expect(text).not.toBeVisible();
      await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Unsaved comment');
      await disclosure.press('Enter');
      await expect(text).toHaveValue('Private draft retained');
      const panel = remote.locator('.remote-card').first();
      assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth), 'Curation card fits viewport');
      const buttons = remote.locator('.photo-rating-control .image-feeds-rating-scale button');
      for (const button of await buttons.all()) {
        const box = await button.boundingBox();
        assert.ok(box.height >= 44 && box.width >= 44, 'Rating touch target');
      }
      if (width === 320) {
        await remote.screenshot({ path: path.join(captureDirectory, 'curation-expanded-320.png'), fullPage: true });
        await disclosure.click();
        await remote.screenshot({ path: path.join(captureDirectory, 'curation-compact-320.png'), fullPage: true });
      }
    }
    assert.equal(writes, 0, 'Disclosure and typing do not save');
    assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, '');
    await remote.close();
  }],
  ['quick Direct and conditional Deck persist explicit unrated reset and preserve comments/legacy 10/ban', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    await remote.setViewportSize({ width: 320, height: 850 });
    await remote.goto(fixture.url + '/?mode=remote');
    const rating = remote.locator('.image-feeds-rating').getByRole('region', { name: 'Single-image curation', exact: true });
    await openComment(remote);
    await remote.getByRole('textbox', { name: 'Private photo comment', exact: true }).fill('PRIVATE_CURATION_NOTE');
    await remote.getByRole('button', { name: 'Save comment', exact: true }).click();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Comment saved');
    await remote.locator('.photo-comment-disclosure summary').click();
    const direct=remote.getByRole('group',{name:/^Photo rating/});
    await expect(direct.getByText('Unrated',{exact:true})).toBeVisible();
    await direct.getByRole('button',{name:/^Set rating 4 for /}).click();
    await expect(direct.getByText('4 / 10',{exact:true})).toBeVisible();
    assert.equal(fixture.readPersisted().feeds.Fixture[0].rating, 4, 'Intermediate rating4 must reach disk before reset');
    assert.equal(fixture.readReconstructed().Fixture[0].rating, 4);
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    await expect(rating.getByRole('status')).toHaveText('Curation saved locally');
    if(await rating.locator('details').first().evaluate(el=>el.open))await rating.locator('summary').first().press('Enter');
    await expect(rating.getByLabel('Saved score',{exact:true})).not.toBeVisible();
    await remote.locator('.image-feeds-rating').screenshot({path:path.join(captureDirectory,'deck-compact-320.png')});
    await rating.locator('summary').first().press('Enter');
    await expect(rating.getByLabel('Saved score',{exact:true})).toHaveValue('4');
    for (const width of [320, 375, 1280]) {
      await remote.setViewportSize({ width, height: 850 });
      for (const button of await rating.locator('select,button,summary').all()) {
        const box = await button.boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44, 'Shared Image Feeds rating targets stay usable');
      }
      await remote.screenshot({ path: path.join(captureDirectory, `ratings-image-feeds-${width}.png`), fullPage: true });
    }
    await rating.getByLabel('Saved score',{exact:true}).selectOption('null');
    await rating.getByRole('button',{name:'Save curation',exact:true}).click();
    await expect(rating.getByRole('status')).toHaveText('Curation saved locally');
    await expect(rating.getByLabel('Saved score',{exact:true})).toHaveValue('null');
    assert.equal(fixture.collections.Fixture[0].rating, null);
    assert.notEqual(fixture.readPersisted().feeds.Fixture[0].rating, 4, 'Explicit conditional reset changes the proven intermediate disk value');
    assert.equal(fixture.readPersisted().feeds.Fixture[0].rating, null);
    assert.equal(fixture.readReconstructed().Fixture[0].rating, null);
    assert.equal(fixture.commentStore.read(fixture.collections.Fixture[0]).comment, 'PRIVATE_CURATION_NOTE');
    assert.ok(!JSON.stringify(fixture.refreshSnapshot()).includes('PRIVATE_CURATION_NOTE'));
    await remote.reload();
    await expect(direct).toBeVisible();
    await remote.getByRole('button', { name: 'Direct Control', exact: true }).click();
    await expect(remote.locator('.photo-comment-disclosure summary')).toHaveText('View/edit comment');
    await expect(remote.getByRole('textbox', { name: 'Private photo comment', exact: true })).not.toBeVisible();
    await expect(remote.getByRole('region', { name: 'Private photo comment', exact: true }).getByRole('status')).toHaveText('Comment saved');
    await expect(direct.getByText('Unrated',{exact:true})).toBeVisible();
    await direct.getByRole('button',{name:/^Set rating 1 for /}).click();
    await expect.poll(() => fixture.state.photosList.some(row => row.url === '/fixtures/a.svg')).toBe(false);
    await expect(direct.getByText('10 / 10',{exact:true})).toBeVisible();
    await remote.close();
  }, [{ ...photo('a'), rating: null }, photo('b'), photo('c')]]

];


const policyCases = [
  ['pool policy compact disclosure, keyboard/mobile save and durable reconstruction', async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    const remote = await page.context().newPage();
    await remote.setViewportSize({ width: 320, height: 800 });
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    const card = remote.locator('.pool-lifecycle-card').filter({ hasText: 'Fixture' });
    await expect(card).not.toHaveAttribute('open', '');
    const disclosure = card.locator('summary');
    await disclosure.focus(); await remote.keyboard.press('Enter');
    await expect(card.getByText('Age threshold', { exact: false })).toBeVisible();
    assert.equal(fixture.persistence.collections.length, 0, 'Browsing/disclosure never writes');
    const age = card.getByRole('spinbutton', { name: 'Age threshold' });
    const target = card.getByRole('spinbutton', { name: 'Crawl size target' });
    for (const input of await card.locator('input:not([type="checkbox"])').all()) {
      assert.ok((await input.boundingBox()).height >= 44, 'Touch targets are at least44px high');
    }
    await age.focus();
    assert.notEqual(await age.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
    await age.fill('17'); await age.press('Tab');
    await expect(card.getByRole('status')).toHaveText('Saved');
    await target.fill('120'); await target.press('Tab');
    await expect(card.getByRole('status')).toHaveText('Saved');
    assert.equal(fixture.readPersisted().poolPolicies.Fixture.maxPhotos, 120);
    assert.equal(fixture.readPersistedPolicy().Fixture.maxPhotos, 120);
    assert.equal(fixture.readPersisted().poolPolicies.Fixture.retentionDays, 17);
    const toggle = card.getByRole('checkbox', { name: 'Enable daily window' });
    await toggle.check(); await toggle.press('Tab');
    await expect(card.getByRole('status')).toHaveText('Saved');
    assert.equal(fixture.readPersisted().poolPolicies.Fixture.schedule.enabled, true);
    assert.equal(fixture.collections.Fixture.length, 4, 'Saving never cleans the pool');
    const dimensions = await card.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(dimensions.scroll <= dimensions.client + 1, JSON.stringify(dimensions));
    await remote.screenshot({ path: path.join(captureDirectory, 'mobile-expanded.png'), fullPage: true });
    await disclosure.click(); await expect(target).not.toBeVisible();
    await remote.screenshot({ path: path.join(captureDirectory, 'mobile-compact.png'), fullPage: true });
    await remote.reload();
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    await remote.locator('.pool-lifecycle-card').filter({ hasText: 'Fixture' }).locator('summary').click();
    await expect(remote.getByRole('spinbutton', { name: 'Crawl size target' }).first()).toHaveValue('120');
    await remote.close();
  }],
  ['real disk failure keeps draft, does not acknowledge saved, retry writes even after in-memory apply', async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    const remote = await page.context().newPage();
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    const card = remote.locator('.pool-lifecycle-card').filter({ hasText: 'Fixture' });
    await card.locator('summary').click();
    const target = card.getByRole('spinbutton', { name: 'Crawl size target' });
    fixture.persistence.fail = true;
    assert.doesNotThrow(fixture.saveLegacy, 'Legacy best-effort contract is unchanged');
    await target.fill('135'); await target.press('Tab');
    await expect(card.getByRole('status')).toContainText('Save not confirmed');
    await expect(target).toHaveValue('135');
    assert.equal(fixture.state.poolPolicies.Fixture.maxPhotos, 135, 'Dispatcher applies memory before effect failure');
    assert.equal(fixture.readPersisted().poolPolicies, undefined);
    await card.locator('summary').click(); await card.locator('summary').click();
    await expect(target).toHaveValue('135');
    fixture.persistence.fail = false;
    await card.getByRole('button', { name: 'Save changes' }).click();
    await expect(card.getByRole('status')).toHaveText('Saved');
    assert.equal(fixture.readPersisted().poolPolicies.Fixture.maxPhotos, 135);
    // Negative control: the durable oracle detects a disabled writer despite HTTP success.
    fixture.persistence.disabled = true;
    await target.fill('136'); await target.press('Tab');
    await expect(card.getByRole('status')).toHaveText('Saved');
    assert.throws(() => assert.equal(fixture.readPersisted().poolPolicies.Fixture.maxPhotos, 136));
    fixture.persistence.disabled = false;
    await remote.close();
  }],
  ['delayed save and stale state cannot replace newer draft or another pool', async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    const remote = await page.context().newPage();
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    await remote.route('**/api/pools/Fixture', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch(); entered(); await held; await route.fulfill({ response });
    });
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    const card = remote.locator('.pool-lifecycle-card').filter({ hasText: 'Fixture' });
    await card.locator('summary').click();
    const target = card.getByRole('spinbutton', { name: 'Crawl size target' });
    await target.fill('150'); await target.press('Tab'); await started;
    await expect(card.getByRole('status')).toHaveText('Saving…');
    await target.fill('160');
    await target.press('Tab');
    fixture.broadcastStateSync();
    const google = remote.locator('.pool-lifecycle-card').filter({ hasText: 'Google Photos' });
    await google.locator('summary').click();
    await expect(google.getByText('A retained entry may still be hidden', { exact: false })).toBeVisible();
    await expect(google.getByText('Older backends or a rollback may not provide this protection', { exact: false })).toBeVisible();
    release();
    await expect(card.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    await expect(target).toHaveValue('160');
    await expect(card.getByRole('status')).toContainText('Draft');
    await expect(google.getByRole('spinbutton', { name: 'Crawl size target' })).toHaveValue('2000');
    await remote.unroute('**/api/pools/Fixture');
    await card.getByRole('button', { name: 'Save changes' }).click();
    await expect(card.getByRole('status')).toHaveText('Saved');
    assert.equal(fixture.readPersisted().poolPolicies.Fixture.maxPhotos, 160);
    await remote.screenshot({ path: path.join(captureDirectory, 'desktop.png'), fullPage: true });
    await remote.close();
  }]
];

const environmentTrendCases = [
  ['indoor chart replaces visible legacy delta while transport and current readings remain', async ({page,fixture})=>{
    const response=await page.request.get(fixture.url+'/api/environment');
    const body=await response.json();
    assert.equal(body.trend.temperatureC,2);assert.equal(body.trend.humidityPercent,-5,'legacy API retained');
    await expect(page.locator('.indoor-trend')).toHaveCount(0);
    await expect(page.locator('.indoor-sparkline')).toHaveAttribute('aria-label',/Indoor trailing 24/);
    await expect(page.locator('.indoor-readings')).toContainText('71.6°F');
    await expect(page.locator('.indoor-readings')).toContainText('1015 hPa');
    fixture.environmentControl.fail=true;await page.clock.fastForward(60000);
    await expect(page.locator('.indoor-sparkline')).toHaveAttribute('aria-label',/Last compatible plot retained after error refresh/);
    await expect(page.locator('.indoor-sparkline').locator('path,circle')).toHaveCount(2); // Actual recorded singleton for each metric, not current readings added to history.
    await expect(page.locator('.indoor-readings')).toContainText('71.6°F');
    fixture.environmentControl.fail=false;await page.clock.fastForward(60000);
    await expect(page.locator('.indoor-sparkline')).toHaveAttribute('aria-label',/Indoor trailing 24 elapsed/);
  },()=>overlayOptions(false,'Fixture')]
];

const blueLightCases = [
  ['manual filter syncs durably, retries and covers TV composition without changing preview or bytes', async ({ page, fixture }) => {
    const root = page.locator('.lumina-tv-container');
    const filter = () => root.evaluate(el => getComputedStyle(el).filter);
    const sample = async () => {
      const png = await page.screenshot();
      return page.evaluate(async base64 => {
        const image = new Image(); image.src = 'data:image/png;base64,' + base64;
        await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        return [...context.getImageData(100, 100, 1, 1).data];
      }, png.toString('base64'));
    };
    const originalPixel = await sample();
    assert.equal(await filter(), 'none');
    const before = JSON.stringify(fixture.state.photosList);
    const bytes = await (await page.request.get(fixture.url + '/fixtures/a.svg')).text();
    const remote = await page.context().newPage();
    await remote.setViewportSize({ width: 320, height: 740 });
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'System', exact: true }).click();
    const control = remote.getByRole('switch', { name: 'Blue light filter', exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await control.focus(); await control.press('Space');
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await expect(root).toHaveClass(/blue-light-filter/);
    assert.notEqual(await filter(), 'none');
    const warmPixel = await sample();
    assert.ok(warmPixel[0] / warmPixel[2] > originalPixel[0] / originalPixel[2], 'built TV pixels gain warmth');
    const disabled = await page.addStyleTag({ content: '.lumina-tv-container.blue-light-filter { filter: none !important; }' });
    const disabledPixel = await sample();
    assert.throws(() => assert.ok(disabledPixel[0] / disabledPixel[2] > originalPixel[0] / originalPixel[2]), assert.AssertionError,
      'disabled CSS must fail the same warmth oracle');
    await disabled.evaluate(el => el.remove());
    fs.writeFileSync(path.join(captureDirectory, 'blue-light-pixels.json'), JSON.stringify({ originalPixel, warmPixel, disabledPixel }));
    assert.equal(fixture.readPersisted().widgets.blueLightFilter, true);
    const preview = await page.context().newPage();
    await preview.setViewportSize({ width: 1280, height: 720 });
    await preview.goto(fixture.url);
    await expect(preview.locator('.slide.active')).toHaveCount(1);
    assert.equal(await preview.locator('.lumina-tv-container').evaluate(el => getComputedStyle(el).filter), 'none');
    assert.equal(await remote.locator('body').evaluate(el => getComputedStyle(el).filter), 'none');
    for (const [width, height] of [[1280,720],[375,812],[320,640]]) {
      await page.setViewportSize({ width, height });
      const box = await root.boundingBox();
      assert.equal(box.width,width); assert.equal(box.height,height);
      assert.ok(await page.locator('.slide').count() <= 2);
      await page.screenshot({path:path.join(captureDirectory,`blue-light-${width}.png`)});
    }
    const bounds = await control.boundingBox();
    assert.ok(bounds.width >= 44 && bounds.height >= 44);
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320);
    await remote.screenshot({path:path.join(captureDirectory,'blue-light-remote-320.png')});
    await preview.screenshot({path:path.join(captureDirectory,'blue-light-preview-original.png')});
    for (const selector of ['.slideshow-container','.desktop-settings-btn']) {
      assert.ok(await page.locator(selector).evaluate(el => Boolean(el.closest('.blue-light-filter'))));
    }
    // Reconstruct the fixture's canonical widgets from disk before a fresh client.
    fixture.state.widgets = fixture.readPersistedWidgets(); fixture.broadcastStateSync();
    await page.reload({waitUntil:'domcontentloaded'});
    await expect(root).toHaveClass(/blue-light-filter/);
    await remote.reload({waitUntil:'domcontentloaded'});
    await remote.getByRole('button', {name:'System',exact:true}).click();
    await expect(control).toHaveAttribute('aria-checked','true');
    fixture.persistence.fail = true;
    await control.click();
    await expect(remote.getByRole('status').filter({hasText:'Save not confirmed'})).toBeVisible();
    assert.equal(fixture.state.widgets.blueLightFilter, false);
    assert.equal(fixture.readPersisted().widgets.blueLightFilter,true);
    fixture.persistence.fail = false;
    await remote.getByRole('button',{name:'Retry save',exact:true}).click();
    await expect(control).toHaveAttribute('aria-checked','false');
    await expect(root).not.toHaveClass(/blue-light-filter/);
    assert.equal(await filter(),'none');
    assert.equal(fixture.readPersisted().widgets.blueLightFilter,false);
    assert.equal(JSON.stringify(fixture.state.photosList),before);
    assert.equal(await (await page.request.get(fixture.url+'/fixtures/a.svg')).text(),bytes);
    await page.screenshot({path:path.join(captureDirectory,'blue-light-off.png')});
    await preview.close(); await remote.close();
  }],
  ['portrait halves and cursor/settings remain composed under manual warmth', async ({page,fixture}) => {
    await fixture.dispatch({type:'patch-state',payload:{widgets:{blueLightFilter:true,clock:true}}});
    await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(2);
    assert.equal(await page.locator('.slide.active .slide-half-image').evaluateAll(els => els.every(el=>Boolean(el.closest('.blue-light-filter')))),true);
    await page.locator('.desktop-settings-btn').evaluate(el=>el.click());
    await expect(page.locator('.desktop-settings-drawer')).toHaveClass(/open/);
    assert.equal(await page.locator('.desktop-settings-drawer').evaluate(el=>Boolean(el.closest('.blue-light-filter'))),true);
    fixture.state.screensaverActive = true; fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.screensaverActive)).toBe(true);
    await page.clock.fastForward(4000);
    await expect(page.locator('body')).toHaveClass(/hide-cursor/);
    await page.evaluate(() => window.dispatchEvent(new MouseEvent('mousemove', {clientX:100,clientY:100})));
    await expect(page.locator('.lumina-tv-container')).not.toHaveClass(/hide-cursor/);
    await page.screenshot({path:path.join(captureDirectory,'blue-light-portrait.png')});
  }, portraitPhotos().filter(row => !row.url.includes('broken'))]
];

// Measure actual overlay edges, not document scrollHeight (TV root clips overflow).
const overlayGeometry = () => {
  const rect = el => { const r=el.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}; };
  const elements=[...document.querySelectorAll('.tv-dashboard-ui > .glass-widget, .slide.active .slide-half-credit, .slide.active .single-slide-credit')];
  const boxes=elements.filter(el=>getComputedStyle(el).display!=='none').map(el=>({name:el.className,...rect(el)}));
  const overlaps=boxes.flatMap((a,i)=>boxes.slice(i+1).filter(b=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1).map(b=>[a.name,b.name]));
  const controls=[document.querySelector('.desktop-settings-btn'),document.querySelector('.device-mode-switch')||document.querySelector('.lumina-tv-container')?.parentElement?.querySelector(':scope > button')].filter(Boolean).map(rect);
  return {width:innerWidth,height:innerHeight,boxes,overlaps,controls,overflow:boxes.filter(b=>b.left< -1||b.top< -1||b.right>innerWidth+1||b.bottom>innerHeight+1),
    text:[...document.querySelectorAll('.clock-time,.clock-date,.weather-condition,.weather-city,.indoor-readings,.forecast-day,.photo-title,.photo-author,.photo-category,.slide.active .slide-half-credit .title,.slide.active .slide-half-credit .author,.connection-info')].map(el=>({name:el.className,font:parseFloat(getComputedStyle(el).fontSize),truncated:getComputedStyle(el).textOverflow==='ellipsis'||parseInt(getComputedStyle(el).webkitLineClamp)>0,width:el.clientWidth,scroll:el.scrollWidth,...rect(el)}))};
};
const overlayViewports = [[320,568],[375,667],[568,320],[1280,720],[1920,1080],[900,1400]];
const overlayOptions = (badge,category) => ({category,widgets:{clock:true,weather:true,indoorEnvironment:true,qrcode:badge},environmentControl:{current:{
  enabled:true,stale:false,source:'ecowitt-gw1200',device:environmentDeviceKey({activeDeviceId:'fixture',devices:[{id:'fixture',adapterId:'ecowitt-local-http',baseUrl:'http://fixture.example.test'}]}),
  observedAt:new Date().toISOString(),indoor:{temperatureC:22,humidityPercent:50,pressureRelativeHpa:1015},units:{temperature:'F'}
}}});
const overlayConfigurations = [false,true].flatMap(split=>[false,true].flatMap(badge=>[false,true].map(long=>({split,badge,long,google:false}))));
overlayConfigurations.push({split:false,badge:true,long:true,google:true});
const overlayCases = overlayConfigurations.map(({split,badge,long,google})=>{
  const label=`${google?'google-':''}${split?'split':'single'}-${badge?'badge':'no-badge'}-${long?'long':'normal'}`;
  const category=long?'Fixture '+ 'PhotographicRegion'.repeat(8):'Fixture';
  const rows=(split?portraitPhotos():landscapePhotos()).filter(row=>!row.url.includes('broken')).map(row=>({...row,category,
    title:long?'A very long photographic title with an unbroken '+ 'panorama'.repeat(12):'Evening light over the mountain',
    author:long?'Photographer '+ 'LongAuthor'.repeat(10):'Fixture Photographer',...(google?{source:'google_photos',createTime:'2026-11-23T12:00:00Z'}:{})}));
  return [`TV overlay viewport and attribution coherence ${label}`,async ({page,fixture})=>{
    const baseline=process.env.LUMINA_OVERLAY_BASELINE==='1';
    await page.route('https://api.qrserver.com/**',route=>route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="white"/></svg>'}));
    if(long){fixture.weather.location.city='A very long regional location name';fixture.weather.location.regionName='Extended region';fixture.weather.current.weather_code=95;fixture.weather.daily.weather_code=[95,95,95,95];}
    await page.reload();
    await expect(page.locator('.indoor-trend')).toHaveCount(0);
    await expect(page.locator('.slide.active .slide-half')).toHaveCount(split?2:0);
    if(google&&!baseline){
      await expect(page.locator('.slide.active .single-slide-credit')).toHaveCount(0);
      await expect(page.locator('.photo-info-widget .single-slide-credit')).toHaveCount(1);
      await expect(page.locator('.photo-title')).toContainText('2026');
    }
    const measurements=[];
    for(const [width,height] of overlayViewports){
      await page.setViewportSize({width,height});
      await expect(page.locator('.forecast-day')).toHaveCount(3);
      await expect(page.locator('.connection-widget')).toHaveCount(badge?1:0);
      const geometry=await page.evaluate(overlayGeometry);measurements.push(geometry);
      await page.screenshot({path:path.join(captureDirectory,`overlay-${label}-${width}x${height}.png`)});
      if(!baseline){
        assert.deepEqual(geometry.overflow,[],`viewport edges ${label} ${width}x${height}`);
        assert.deepEqual(geometry.overlaps,[],`overlay collisions ${label} ${width}x${height}`);
        for(const text of geometry.text){
          assert(text.width>=Math.min(80,width/4)&&text.height>0,`meaningful text remains visible: ${text.name}`);
          assert(text.left>=-1&&text.top>=-1&&text.right<=width+1&&text.bottom<=height+1,`text viewport ${text.name}`);
          for(const control of geometry.controls)assert(!(Math.min(text.right,control.right)-Math.max(text.left,control.left)>1&&Math.min(text.bottom,control.bottom)-Math.max(text.top,control.top)>1),`controls do not cover ${text.name}`);
          assert(text.scroll<=text.width+1||text.truncated,`text stays inside ${text.name} at ${width}x${height}`);
          if(width<=1000&&height<=740)assert(text.font>=12,`short-screen font floor ${text.name}`);
        }
        for(const forecast of await page.locator('.forecast-day').all())await expect(forecast).toBeVisible();
        if(long&&width<=1000&&height<=740){
          const titles=page.locator(split?'.slide.active .slide-half-credit .title':'.photo-title');
          for(const title of await titles.all())assert.equal(await title.getAttribute('title'),await title.textContent(),'full title retained for truncation');
        }
      }
    }
    if(split&&badge&&long&&!baseline){
      await page.setViewportSize({width:568,height:320});
      // Compare one settled React viewport, not pre-resize styles against post-resize styles.
      await expect.poll(() => fixture.reportedViewport).toEqual({width:568,height:320});
      const imageStyles=await page.locator('.slide.active .slide-half-image').evaluateAll(els=>els.map(el=>el.getAttribute('style')));
      const originalBytes=await (await page.request.get(fixture.url+'/fixtures/p1.svg')).text();
      fixture.state.widgets.blueLightFilter=true;fixture.broadcastStateSync();
      await expect(page.locator('.lumina-tv-container')).toHaveClass(/blue-light-filter/);
      const filtered=await page.evaluate(overlayGeometry);
      assert.deepEqual(filtered.overflow,[]);assert.deepEqual(filtered.overlaps,[]);
      assert.deepEqual(await page.locator('.slide.active .slide-half-image').evaluateAll(els=>els.map(el=>el.getAttribute('style'))),imageStyles,'layout does not modify original image crop/styles');
      assert.equal(await (await page.request.get(fixture.url+'/fixtures/p1.svg')).text(),originalBytes);
      fs.writeFileSync(path.join(captureDirectory,'overlay-blue-filter.json'),JSON.stringify(filtered,null,2));
      await page.screenshot({path:path.join(captureDirectory,'overlay-blue-filter.png')});
    }
    fs.writeFileSync(path.join(captureDirectory,`overlay-${label}.json`),JSON.stringify(measurements,null,2));
  },rows,()=>overlayOptions(badge,category)];
});

const unratedPlaybackCases = [
  ['unrated playback draft uses narrow keyboard form; failed identical retry persists and reloads without changing ratings', async ({page,fixture}) => {
    const original=fixture.collections.Fixture.map(({url,rating})=>({url,rating}));
    const remote=await page.context().newPage();
    await remote.setViewportSize({width:320,height:900});
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'System',exact:true}).click();
    const form=remote.locator('.unrated-playback-control'), select=form.getByRole('combobox',{name:'Unrated playback weight',exact:true});
    await expect(select).toHaveValue('10');
    await expect(form).toContainText('not a human rating');
    for(const width of [320,375,1280]) {
      await remote.setViewportSize({width,height:900});
      const box=await form.evaluate(el=>({scroll:el.scrollWidth,width:el.clientWidth}));
      assert.ok(box.scroll<=box.width+1,JSON.stringify(box));
      for(const target of await form.locator('select,button').all()) {
        const bounds=await target.boundingBox();assert.ok(bounds.height>=44 && bounds.width>=44);
      }
      await form.screenshot({path:path.join(captureDirectory,`unrated-compact-${width}.png`)});
    }
    await select.focus();await select.press('Home');await select.press('ArrowDown');await select.press('Tab');
    await expect(select).toHaveValue('3');
    await expect(form.getByRole('button',{name:'Save weight',exact:true})).toBeFocused();
    await expect(form.getByRole('status')).toHaveText('Draft — not saved');
    assert.notEqual(fixture.readPersisted().unratedPlaybackWeight,3,'Editing alone does not persist');
    await select.selectOption('4');fixture.persistence.fail=true;
    await form.getByRole('button',{name:'Save weight',exact:true}).click();
    await expect(form.getByRole('status')).toContainText('Save not confirmed');
    await expect(select).toHaveValue('4');
    assert.equal(fixture.state.unratedPlaybackWeight,4);
    assert.notEqual(fixture.readPersisted().unratedPlaybackWeight,4);
    await form.screenshot({path:path.join(captureDirectory,'unrated-retry.png')});
    fixture.persistence.fail=false;
    await form.getByRole('button',{name:'Retry save weight',exact:true}).click();
    await expect(form.getByRole('status')).toHaveText('Weight saved');
    assert.equal(fixture.readPersisted().unratedPlaybackWeight,4);
    assert.deepEqual(fixture.collections.Fixture.map(({url,rating})=>({url,rating})),original);
    await remote.reload();await remote.getByRole('button',{name:'System',exact:true}).click();
    await expect(select).toHaveValue('4');
    // An older/ignoring server can return200 without accepting the new setting.
    await remote.route('**/api/state', route => route.request().method()==='PATCH'
      ? route.fulfill({json:{unratedPlaybackWeight:4}}) : route.continue());
    await select.selectOption('5');await form.getByRole('button',{name:'Save weight',exact:true}).click();
    await expect(form.getByRole('status')).toContainText('Save not confirmed');
    assert.equal(fixture.readPersisted().unratedPlaybackWeight,4);
    await remote.unroute('**/api/state');
    await form.getByRole('button',{name:'Retry save weight',exact:true}).click();
    await expect(form.getByRole('status')).toHaveText('Weight saved');
    assert.equal(fixture.readPersisted().unratedPlaybackWeight,5);
    await remote.close();
  }],
  ['display layout failures stay visible and retry the exact setting without deleting duplicate rows', async ({page,fixture}) => {
    const remote=await page.context().newPage();
    await remote.setViewportSize({width:320,height:900});
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'System',exact:true}).click();
    const card=remote.locator('.remote-card').filter({has:remote.getByText('Display Layout & Scaling',{exact:true})});
    const fit=card.getByRole('switch',{name:'Fit to Screen',exact:true});
    const split=card.getByRole('switch',{name:'Split Portrait Display',exact:true});
    fixture.persistence.fail=true;
    const before=fixture.readPersisted();
    await fit.click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    await expect(card.getByRole('alert')).toContainText('may have changed in memory');
    assert.deepEqual(fixture.readPersisted(),before);
    assert.equal(fixture.state.scaleMode,'contain');
    fixture.persistence.fail=false;
    const retry=card.getByRole('button',{name:'Retry display save',exact:true});
    const bounds=await retry.boundingBox();assert(bounds.width>=44 && bounds.height>=44);
    await retry.focus();await expect(retry).toBeFocused();await retry.press('Enter');
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.equal(fixture.readPersisted().scaleMode,'contain');
    await expect(fit).toHaveAttribute('aria-checked','true');

    const clean=fixture.readPersisted(), duplicate=structuredClone(clean);
    duplicate.feeds.Other=[{...duplicate.feeds.Fixture[0]}];
    fixture.writePersistedFixture(duplicate);
    await split.click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    assert.deepEqual(fixture.readPersisted(),duplicate,'duplicate occurrence is not discarded');
    assert.equal(fixture.state.splitPortrait,false);
    fixture.writePersistedFixture(clean); // Fixture-only conflict resolution.
    await card.getByRole('button',{name:'Retry display save',exact:true}).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.equal(fixture.readPersisted().splitPortrait,false);
    await expect(split).toHaveAttribute('aria-checked','false');

    await remote.route('**/api/state',async route=>{
      if(route.request().method()!=='PATCH') return route.continue();
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({scaleMode:'contain'})});
    });
    await fit.click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    assert.equal(fixture.readPersisted().scaleMode,'contain');
    await remote.unroute('**/api/state');
    await card.getByRole('button',{name:'Retry display save',exact:true}).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.equal(fixture.readPersisted().scaleMode,'cover');
    let releaseOld,enteredOld;
    const heldOld=new Promise(resolve=>{releaseOld=resolve;}),startedOld=new Promise(resolve=>{enteredOld=resolve;});
    try {
      await remote.route('**/api/state',async route=>{
        if(route.request().method()!=='PATCH') return route.continue();
        const response=await route.fetch();enteredOld();await heldOld;await route.fulfill({response});
      });
      await fit.click();await startedOld;
      await expect(fit).toHaveAttribute('aria-checked','true');
      await fixture.dispatch({type:'patch-state',payload:{scaleMode:'cover'}});
      await expect(fit).toHaveAttribute('aria-checked','false');
      releaseOld();
      await expect(fit).toHaveAttribute('aria-disabled','false');
      await expect(fit).toHaveAttribute('aria-checked','false');
      assert.equal(fixture.readPersisted().scaleMode,'cover','late receipt must not replace a newer socket observation');
    } finally {releaseOld();await remote.unroute('**/api/state');}
    await remote.close();
  }],
  ['display layout switches do not overlap writes before pending state renders', async ({page,fixture}) => {
    const remote=await page.context().newPage();let release,entered,attempts=0;
    const held=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
    try {
      await remote.route('**/api/state',async route=>{
        if(route.request().method()!=='PATCH') return route.continue();
        attempts++;entered();await held;await route.continue();
      });
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'System',exact:true}).click();
      const fit=remote.getByRole('switch',{name:'Fit to Screen',exact:true});
      await fit.focus();
      await remote.evaluate(()=>{
        document.querySelector('[role="switch"][aria-label="Fit to Screen"]').click();
        document.querySelector('[role="switch"][aria-label="Split Portrait Display"]').click();
      });
      await started;
      await expect(fit).toHaveAttribute('aria-disabled','true');
      await expect(fit).toBeFocused();
      await remote.keyboard.press('Space');
      await new Promise(resolve=>setTimeout(resolve,500));
      assert.equal(attempts,1,'only one setting write may be in flight');
      release();
      await expect(fit).toHaveAttribute('aria-checked','true');
      await expect(fit).toHaveAttribute('aria-disabled','false');
      await expect(fit).toBeFocused();
    } finally {release();await remote.close();}
  }],
  ['display layout stalled request becomes uncertain without replay', async ({page,fixture}) => {
    const remote=await page.context().newPage();
    await remote.addInitScript(()=>{
      const native=AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout=ms=>native(Math.min(ms,300));
    });
    let attempts=0;
    await remote.route('**/api/state',async route=>{
      if(route.request().method()!=='PATCH') return route.continue();
      attempts++;
      await new Promise(resolve=>setTimeout(resolve,1000));
      await route.abort().catch(()=>{});
    });
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'System',exact:true}).click();
    const card=remote.locator('.remote-card').filter({has:remote.getByText('Display Layout & Scaling',{exact:true})});
    await card.getByRole('switch',{name:'Fit to Screen',exact:true}).click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    assert.equal(attempts,1,'no automatic retry');
    await remote.unroute('**/api/state');
    await card.getByRole('button',{name:'Retry display save',exact:true}).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.equal(fixture.readPersisted().scaleMode,'contain');
    await remote.close();
  }],
  ['global exclusion save shows an unconfirmed outcome and explicitly retries the same list', async ({page,fixture}) => {
    const remote=await page.context().newPage();
    await remote.setViewportSize({width:320,height:900});
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'System',exact:true}).click();
    const input=remote.getByPlaceholder('Add exclusion keyword...');
    const card=remote.locator('.remote-card').filter({has:input});
    await input.fill('fixture-exclusion');
    const before=fixture.readPersisted().excludedKeywords || [];
    fixture.persistence.fail=true;
    await card.getByRole('button',{name:'Add',exact:true}).click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    await expect(card.getByRole('alert')).toContainText('may have changed in memory');
    await expect(input).toHaveValue('fixture-exclusion');
    assert.deepEqual(fixture.readPersisted().excludedKeywords || [],before);
    fixture.persistence.fail=false;
    const retry=card.getByRole('button',{name:'Retry exclusion save',exact:true});
    const bounds=await retry.boundingBox();assert(bounds.width>=44 && bounds.height>=44);
    await retry.focus();await expect(retry).toBeFocused();await retry.press('Enter');
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(input).toHaveValue('');
    assert.deepEqual(fixture.readPersisted().excludedKeywords,[...before,'fixture-exclusion']);
    const remove=card.getByRole('button',{name:'Remove exclusion fixture-exclusion'});
    await expect(remove).toBeVisible();
    const clean=fixture.readPersisted(), duplicate=structuredClone(clean);
    duplicate.feeds.Other=[{...duplicate.feeds.Fixture[0]}];
    fixture.writePersistedFixture(duplicate);
    await remove.click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    assert.deepEqual(fixture.readPersisted(),duplicate,'the duplicate occurrence is not removed');
    fixture.writePersistedFixture(clean); // Fixture-only conflict resolution.
    await card.getByRole('button',{name:'Retry exclusion save',exact:true}).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.deepEqual(fixture.readPersisted().excludedKeywords,before);
    await expect(card.getByRole('button',{name:'Remove exclusion fixture-exclusion'})).toHaveCount(0);
    await remote.route('**/api/state', async route => {
      if(route.request().method()!=='PATCH') return route.continue();
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({excludedKeywords:['wrong']})});
    });
    await input.fill('not-yet-confirmed');
    await card.getByRole('button',{name:'Add',exact:true}).click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    await expect(input).toHaveValue('not-yet-confirmed');
    assert.deepEqual(fixture.readPersisted().excludedKeywords,before);
    await remote.unroute('**/api/state');
    await card.getByRole('button',{name:'Retry exclusion save',exact:true}).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.deepEqual(fixture.readPersisted().excludedKeywords,[...before,'not-yet-confirmed']);
    await remote.close();
  }],
  ['global exclusion submits do not overlap before pending state renders', async ({page,fixture}) => {
    const remote=await page.context().newPage();let release,entered,attempts=0;
    const held=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
    try {
      await remote.route('**/api/state',async route=>{
        if(route.request().method()!=='PATCH') return route.continue();
        attempts++;entered();await held;await route.continue();
      });
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'System',exact:true}).click();
      const input=remote.getByPlaceholder('Add exclusion keyword...');
      await input.fill('single-flight-fixture');
      await input.evaluate(el=>{el.form.requestSubmit();el.form.requestSubmit();});
      await started;
      await new Promise(resolve=>setTimeout(resolve,500));
      assert.equal(attempts,1,'only one exclusion write may be in flight');
      release();
      await expect(input).toHaveValue('');
    } finally {release();await remote.close();}
  }],
  ['global exclusion stalled request becomes uncertain without replay', async ({page,fixture}) => {
    const remote=await page.context().newPage();
    await remote.addInitScript(() => {
      const native=AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout=ms=>native(Math.min(ms,300));
    });
    let attempts=0;
    await remote.route('**/api/state',async route=>{
      if(route.request().method()!=='PATCH') return route.continue();
      attempts++;
      await new Promise(resolve=>setTimeout(resolve,1000));
      await route.abort().catch(()=>{});
    });
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'System',exact:true}).click();
    const input=remote.getByPlaceholder('Add exclusion keyword...');
    const card=remote.locator('.remote-card').filter({has:input});
    await input.fill('timeout-fixture');
    await card.getByRole('button',{name:'Add',exact:true}).click();
    await expect(card.getByRole('alert')).toContainText('Save not confirmed');
    await expect(input).toHaveValue('timeout-fixture');
    assert.equal(attempts,1,'no automatic retry');
    assert.notDeepEqual(fixture.readPersisted().excludedKeywords,['timeout-fixture']);
    await remote.unroute('**/api/state');
    await card.getByRole('button',{name:'Retry exclusion save',exact:true}).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    assert.deepEqual(fixture.readPersisted().excludedKeywords,['timeout-fixture']);
    await remote.close();
  }],
  ['delayed unrated save acknowledgement cannot clear a newer draft or claim it saved', async ({page,fixture}) => {
    const remote=await page.context().newPage();let release,entered;
    const started=new Promise(resolve=>{entered=resolve;}),held=new Promise(resolve=>{release=resolve;});
    await remote.route('**/api/state',async route=>{
      if(route.request().method()!=='PATCH')return route.continue();
      const response=await route.fetch();entered();await held;await route.fulfill({response});
    });
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'System',exact:true}).click();
    const form=remote.locator('.unrated-playback-control'),select=form.getByRole('combobox');
    await select.selectOption('4');await form.getByRole('button',{name:'Save weight',exact:true}).click();await started;
    await expect(form.getByRole('status')).toContainText('Saving');
    await select.selectOption('6');fixture.broadcastStateSync();
    release();
    await expect(form.getByRole('status')).toHaveText('Draft — not saved');
    await expect(select).toHaveValue('6');
    assert.equal(fixture.readPersisted().unratedPlaybackWeight,4);
    await remote.unroute('**/api/state');
    await form.getByRole('button',{name:'Save weight',exact:true}).click();
    await expect(form.getByRole('status')).toHaveText('Weight saved');
    assert.equal(fixture.readPersisted().unratedPlaybackWeight,6);
    await remote.close();
  }]
];

const imageFeedsCases = [
  ['Image Feeds compact arrangement matches saved DOM, keyboard order and remembered open states', async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    await remote.addInitScript(() => {
      if (!localStorage.getItem('lumina.image-feeds.panels')) localStorage.setItem('lumina.image-feeds.panels', JSON.stringify({
        order: ['google', 'sources', 'rating', 'categories'],
        open: { categories: false, rating: false, sources: false, google: false }
      }));
    });
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    const panels = remote.locator('.image-feeds-panel');
    const arrangement = remote.locator('.image-feeds-arrangement summary');
    for (const width of [320, 375, 1280]) {
      await remote.setViewportSize({ width, height: 900 });
      await expect(remote.getByRole('toolbar', { name: /Reorder/ })).toHaveCount(0);
      assert.deepEqual(await panels.evaluateAll(els => els.map(el => el.querySelector('h2').textContent)),
        ['Google Photos Picker', 'Scenic Feed Source Manager', 'Independent Rating Deck', 'Curated Scenic Categories']);
      // Actual Tab traversal, not just a DOM-order inference.
      await panels.first().getByRole('button', { name: 'Expand Google Photos Picker', exact: true }).focus();
      await remote.keyboard.press('Tab');
      await expect(remote.getByRole('button', { name: 'Focus Google Photos Picker', exact: true })).toBeFocused();
      await remote.keyboard.press('Tab');
      await expect(remote.getByRole('button', { name: 'Expand Scenic Feed Source Manager', exact: true })).toBeFocused();
      await remote.locator('.image-feeds-page').evaluate(el => el.scrollIntoView({ block: 'start' }));
      await remote.screenshot({ path: path.join(captureDirectory, `feeds-compact-${width}.png`), fullPage: true });
      await arrangement.focus(); await remote.keyboard.press('Enter');
      await expect(remote.getByRole('toolbar', { name: /Reorder/ })).toHaveCount(4);
      for (const bar of await remote.getByRole('toolbar', { name: /Reorder/ }).all()) {
        const geometry = await bar.evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
        assert.ok(geometry.scroll <= geometry.width + 1, JSON.stringify(geometry));
        for (const button of await bar.locator('button').all()) {
          const box = await button.boundingBox();
          assert.ok(box.width >= 44 && box.height >= 44, 'Arrangement targets remain44px');
        }
      }
      await remote.screenshot({ path: path.join(captureDirectory, `feeds-arrange-${width}.png`), fullPage: true });
      await arrangement.press('Enter');
    }
    await arrangement.click();
    const move = remote.getByRole('button', { name: 'Move Google Photos Picker later', exact: true });
    await move.focus(); await move.press('Enter');
    await expect(move).toBeFocused();
    await expect(panels.first()).toHaveClass(/image-feeds-sources/);
    const earlier = remote.getByRole('button', { name: 'Move Google Photos Picker earlier', exact: true });
    await earlier.click();
    await remote.clock.runFor(32);
    await expect(earlier).toBeDisabled();
    await expect(move).toBeFocused();
    await move.click();
    await remote.reload();
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    await expect(panels.first()).toHaveClass(/image-feeds-sources/);
    await expect(panels.locator('.image-feeds-panel-body')).toHaveCount(0);
    await expect(remote.getByRole('toolbar', { name: /Reorder/ })).toHaveCount(0);
    assert.equal(fixture.persistence.collections.length, 0, 'Arrangement never writes settings/curation');
    await remote.close();
  }],
  ['Image Feeds reorders without remounting source drafts; focus preserves gallery and failed policy edits', async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    fixture.state.feedConfigs = { Fixture: { unsplash: { enabled: true, keywords: [] } } };
    const remote = await page.context().newPage();
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    const gallery = remote.getByRole('button', { name: 'Gallery', exact: true });
    await gallery.click();
    await expect(remote.locator('.permanent-gallery h3')).toBeVisible();
    const draft = remote.locator('textarea[name="unsplash_input"]');
    await remote.locator('[data-source="unsplash"] > .source-parameter-editor > summary').click();
    await draft.fill('UNSAVED_SOURCE_DRAFT');
    await draft.evaluate(el => { el.draftIdentity = true; });
    await remote.locator('.image-feeds-arrangement summary').click();
    await remote.getByRole('button', { name: 'Move Scenic Feed Source Manager earlier', exact: true }).click();
    await expect(draft).toHaveValue('UNSAVED_SOURCE_DRAFT');
    assert.ok(await draft.evaluate(el => el.draftIdentity), 'Reorder keeps the same draft node');
    const focus = remote.getByRole('button', { name: 'Focus Scenic Feed Source Manager', exact: true });
    await focus.click();
    await expect(gallery).not.toBeVisible();
    await expect(remote.locator('.permanent-gallery h3')).toHaveCount(1);
    await expect(remote.locator('.image-feeds-panel:visible')).toHaveCount(1);
    for (const width of [320, 1280]) {
      await remote.setViewportSize({ width, height: 900 });
      await remote.screenshot({ path: path.join(captureDirectory, `feeds-focused-draft-${width}.png`), fullPage: true });
    }
    await draft.focus(); await remote.keyboard.press('Escape');
    await remote.clock.runFor(32);
    await expect(focus).toBeFocused();
    await expect(gallery).toBeVisible();
    await expect(draft).toHaveValue('UNSAVED_SOURCE_DRAFT');
    assert.equal(fixture.persistence.collections.length, 0);
    const card = remote.locator('.pool-lifecycle-card').filter({ hasText: 'Fixture' });
    await card.locator('summary').click();
    fixture.persistence.fail = true;
    const target = card.getByRole('spinbutton', { name: 'Crawl size target' });
    await target.fill('137'); await target.press('Tab');
    await expect(card.getByRole('status')).toContainText('Save not confirmed');
    await remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true }).click();
    await remote.getByRole('button', { name: 'Move Curated Scenic Categories later', exact: true }).click();
    await expect(target).toHaveValue('137');
    await expect(card.getByRole('status')).toContainText('Save not confirmed');
    await remote.screenshot({ path: path.join(captureDirectory, 'feeds-policy-error.png'), fullPage: true });
    fixture.persistence.fail = false;
    await card.getByRole('button', { name: 'Save changes' }).click();
    await expect(card.getByRole('status')).toHaveText('Saved');
    assert.equal(fixture.readPersisted().poolPolicies.Fixture.maxPhotos, 137);
    await remote.close();
  }]
];

async function runPoolDeletionSafety(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'], Other: ['other'] };
    fixture.collections.Other = [{ url: '/fixtures/other.svg', title: 'Other' }];
    const remote = await page.context().newPage();
    const confirmations = []; let cancelFirst = true, deleteRequests = 0;
    remote.on('dialog', dialog => {
      confirmations.push(dialog.message());
      if (cancelFirst) { cancelFirst = false; return dialog.dismiss(); }
      return dialog.accept();
    });
    let readFails = false, loseReceipt = false;
    await remote.route('**/api/pools', route => readFails
      ? route.fulfill({ status: 503, json: { error: 'fixture read failure' } }) : route.continue());
    await remote.route('**/api/pools/Fixture', async route => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deleteRequests++;
      if (!loseReceipt) return route.continue();
      await route.fetch();
      return route.fulfill({ status: 503, json: { error: 'fixture lost receipt' } });
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      await remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true }).click();
      const remove = remote.getByRole('button', { name: 'Delete Fixture Pool', exact: true });
      const disk = fixture.readPersisted();
      disk.feeds.Other = [{ url: '/fixtures/other.svg', title: 'Other' }];
      disk.feeds.Fixture.push({ ...disk.feeds.Fixture[0] });
      fixture.writePersistedFixture(disk);
      await remove.click();
      assert.match(confirmations[0],/saved entries and scores/i);
      assert.match(confirmations[0],/manual feeds.*unavailable.*missing references.*checked/i);
      assert.match(confirmations[0],/cannot be undone/i);
      assert.equal(deleteRequests,0,'cancelled confirmation never sends DELETE');
      assert.deepEqual(fixture.readPersisted(),disk);
      await remove.click();
      await expect(remote.getByText(/Deletion of .Fixture. was not confirmed/)).toBeVisible();
      await expect(remove).toBeDisabled();
      assert.deepEqual(fixture.readPersisted(), disk);
      assert.equal(fixture.collections.Fixture.length, 4);
      readFails = true;
      await remote.getByRole('button', { name: 'Check pool status', exact: true }).click();
      await expect(remote.getByText(/Pool status could not be checked/)).toBeVisible();
      await expect(remove).toBeDisabled();
      readFails = false;
      await remote.getByRole('button', { name: 'Check pool status', exact: true }).click();
      await expect(remote.getByText(/is present on the server/)).toBeVisible();
      await expect(remove).toBeEnabled();
      disk.feeds.Fixture.pop(); fixture.writePersistedFixture(disk);
      loseReceipt = true;
      await remove.click();
      await expect(remote.getByText(/Deletion of .Fixture. was not confirmed/)).toBeVisible();
      assert.equal(fixture.readPersisted().feeds.Fixture, undefined);
      await remote.getByRole('button', { name: 'Check pool status', exact: true }).click();
      await expect(remote.getByText(/is absent on the server/)).toBeVisible();
      await expect(remove).toHaveCount(0);
      await remote.getByRole('button', { name: 'Delete Other Pool', exact: true }).click();
      await expect(remote.getByText(/Server reported .Other. deleted/)).toBeVisible();
      assert.equal(fixture.readPersisted().feeds.Other, undefined);
    } finally { await remote.close(); }
  }, landscapePhotos(), { actualPoolReads: true, strictPoolDeletion: true });
  console.log('PASS: pool deletion refusal, status checks, retry and lost receipt');
}

async function runScenicPoolCreation(browser) {
  const record = process.env.LUMINA_POOL_CREATE_RECORD === '1';
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    const remote = await page.context().newPage(); remote.setDefaultTimeout(15000);
    const held = [], posts = []; let mode = 'hold', reads = 0, stateReads = 0, readMode = 'normal';
    await remote.route('**/api/state', route => { if (route.request().method() === 'GET') stateReads++; return route.continue(); });
    await remote.route('**/api/pools', async route => {
      if (route.request().method() === 'GET') {
        reads++;
        if (readMode === 'fail') return route.fulfill({ status: 503, json: { error: 'Read fixture unavailable' } });
        if (readMode === 'malformed') return route.fulfill({ status: 200, json: {} });
        return route.continue();
      }
      if (route.request().method() !== 'POST') return route.continue();
      posts.push(route.request().postDataJSON());
      if (mode === 'hold') { held.push(route); return; }
      if (mode === 'refuse') return route.fulfill({ status: 503, json: { error: 'Create fixture refused' } });
      if (mode === 'wrong') return route.fulfill({ status: 201, json: { pool: { name: 'Other', keywords: ['wrong'], feedConfigs: {} }, state: { theme: 'WRONG' } } });
      if (mode === 'wrong-keywords') return route.fulfill({ status: 201, json: { pool: { name: route.request().postDataJSON().name, keywords: ['wrong'], feedConfigs: {} } } });
      const response = await route.fetch();
      if (mode === 'lost') return route.fulfill({ status: 503, json: { error: 'Lost success fixture receipt' } });
      return route.fulfill({ response });
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      await remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true }).click();
      const name = remote.getByLabel('Pool name', { exact: true });
      const input = remote.getByRole('textbox', { name: 'Initial pool keywords', exact: true });
      const create = remote.getByRole('button', { name: 'Create Pool', exact: true });
      const form = create.locator('..');
      await name.fill('Quiet Places'); await input.fill('forest,FOREST,');
      await expect(form.getByRole('button', { name: 'Remove keyword forest', exact: true })).toHaveCount(1);
      await expect(form.getByRole('button', { name: 'Remove keyword FOREST', exact: true })).toHaveCount(0);
      await input.fill('misty valleys; MISTY VALLEYS; red wood');
      const geometry = [];
      for (const width of [320, 1280]) {
        await remote.setViewportSize({ width, height: 900 });
        geometry.push(await form.evaluate(el => ({ viewport: innerWidth, width: el.clientWidth, scroll: el.scrollWidth,
          buttons: [...el.querySelectorAll('button')].map(b => ({ text: b.textContent.trim(), width: b.getBoundingClientRect().width, height: b.getBoundingClientRect().height })) })));
        await form.screenshot({ path: path.join(captureDirectory, `pool-create-${record ? 'before' : 'after'}-${width}.png`) });
      }
      await create.click(); await expect.poll(() => held.length).toBe(1);
      const pending = { name: await name.inputValue(), input: await input.inputValue(), disabled: await create.isDisabled() };
      if (record) {
        await remote.getByRole('button', { name: 'Direct Control', exact: true }).click();
        await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
        fs.writeFileSync(path.join(captureDirectory, 'pool-create-baseline.json'), JSON.stringify({ geometry, pending, afterTab: { name: await name.inputValue(), input: await input.inputValue() }, posts }, null, 2));
        return;
      }
      await expect(name).toHaveValue('Quiet Places'); await expect(input).toHaveValue('misty valleys; MISTY VALLEYS; red wood');
      await expect(create).toBeDisabled(); await expect(form).toHaveAttribute('aria-busy', 'true');
      await create.evaluate(button => { button.disabled = false; button.click(); button.disabled = true; });
      assert.equal(posts.length, 1, 'Forced duplicate action still serialized by mounted owner');
      const status = form.getByRole('status'); await expect(status).toContainText('Quiet Places');
      await name.fill('Newer draft'); await input.fill('newer unsubmitted phrase');
      await remote.getByRole('button', { name: 'Direct Control', exact: true }).click();
      await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      await expect(name).toHaveValue('Newer draft'); await expect(input).toHaveValue('newer unsubmitted phrase'); await expect(create).toBeDisabled();
      // Focus mode intentionally keeps its panel open; leave it before testing collapse.
      await remote.getByRole('button', { name: 'Collapse Curated Scenic Categories', exact: true }).click();
      await expect(name).toHaveCount(0); await remote.getByRole('button', { name: 'Expand Curated Scenic Categories', exact: true }).click();
      await expect(name).toHaveValue('Newer draft'); await expect(input).toHaveValue('newer unsubmitted phrase');
      await name.evaluate(el => { el.creationIdentity = true; });
      await remote.locator('.image-feeds-arrangement summary').click();
      await remote.getByRole('button', { name: 'Move Curated Scenic Categories later', exact: true }).click();
      await remote.clock.runFor(32); assert(await name.evaluate(el => el.creationIdentity), 'Reorder retains the same creation input node');
      await remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true }).click();
      await input.focus(); await remote.keyboard.press('Escape'); await remote.clock.runFor(32);
      await expect(remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true })).toBeFocused();
      await expect(remote.getByRole('combobox', { name: 'Scenic pool', exact: true })).toHaveValue('Fixture');
      const route = held.shift(), response = await route.fetch(), json = await response.json();
      await route.fulfill({ response, json: { ...json, state: { theme: 'OBSOLETE', currentCategory: 'Other' } } });
      await expect(status).toContainText('Server reported'); await expect(status).toContainText('Quiet Places');
      await expect(name).toHaveValue('Newer draft'); await expect(input).toHaveValue('newer unsubmitted phrase');
      assert.deepEqual(fixture.readPersisted().searchKeywords['Quiet Places'], ['forest', 'misty valleys', 'red wood']);
      await expect(remote.getByRole('button', { name: /^Quiet Places Feed/ })).toHaveCount(1);
      assert.equal(fixture.state.currentCategory, 'Fixture');
      assert.equal(posts.length, 1); const stateReadsAfterCreate = stateReads;
      const reset = form.getByRole('button', { name: 'Start another pool', exact: true }); await reset.click();
      await expect(name).toHaveValue(''); await expect(input).toHaveValue('');
      await name.fill('Refused Pool'); await input.fill('quiet forest'); mode = 'refuse'; await create.click();
      await expect(status).toContainText('not confirmed'); await expect(name).toHaveValue('Refused Pool'); await expect(input).toHaveValue('quiet forest'); await expect(create).toBeDisabled();
      const check = form.getByRole('button', { name: 'Check pool status', exact: true }); readMode = 'fail'; await check.click();
      await expect(status).toContainText('Read not confirmed'); await expect(create).toBeDisabled();
      readMode = 'malformed'; await check.click(); await expect(status).toContainText('Read not confirmed'); await expect(create).toBeDisabled();
      readMode = 'normal'; await check.click(); await expect(status).toContainText('No pool named'); await expect(create).toBeEnabled();
      mode = 'lost'; await create.click(); await expect(status).toContainText('not confirmed'); await expect(input).toHaveValue('quiet forest');
      assert.deepEqual(fixture.readPersisted().searchKeywords['Refused Pool'], ['quiet forest']);
      const beforeRead = posts.length; await check.click(); await expect(status).toContainText('Observed pool'); assert.equal(posts.length, beforeRead);
      await expect(input).toHaveValue('quiet forest'); await expect(status).toContainText('Disk storage is not verified');
      await fixture.dispatch({ type: 'set-pool-keywords', payload: { name: 'Refused Pool', keywords: ['external change'] } });
      await check.click(); await expect(status).toContainText('different keywords');
      await expect(input).toHaveValue('quiet forest'); assert.deepEqual(fixture.readPersisted().searchKeywords['Refused Pool'], ['external change']);
      await fixture.dispatch({ type: 'delete-pool', payload: { name: 'Refused Pool' } });
      await check.click(); await expect(status).toContainText('No pool named'); await expect(create).toBeEnabled();
      await reset.click(); await name.fill('Wrong Receipt'); await input.fill('keep this phrase'); mode = 'wrong'; await create.click();
      await expect(status).toContainText('not confirmed'); await expect(name).toHaveValue('Wrong Receipt'); await expect(input).toHaveValue('keep this phrase');
      assert.equal(fixture.state.theme, 'Zen Retreat');
      await check.click(); await expect(status).toContainText('No pool named');
      mode = 'wrong-keywords'; await create.click(); await expect(status).toContainText('not confirmed'); await expect(input).toHaveValue('keep this phrase');
      await reset.click(); await name.fill('Runtime Only'); await input.fill('runtime phrase'); mode = 'normal'; fixture.persistence.disabled = true;
      await create.focus(); await remote.keyboard.press('Enter'); await expect(status).toContainText('Server reported');
      assert.deepEqual(fixture.state.searchKeywords['Runtime Only'], ['runtime phrase']); assert.equal(fixture.readPersisted().searchKeywords['Runtime Only'], undefined);
      await expect(status).toContainText('Disk storage is not verified'); await expect(input).toHaveValue('runtime phrase'); fixture.persistence.disabled = false;
      await reset.click(); await name.fill('Removed Before Receipt'); await input.fill('keep removed draft'); mode = 'hold';
      await create.click(); await expect.poll(() => held.length).toBe(1);
      const removedRoute = held.shift(), removedResponse = await removedRoute.fetch();
      await expect(remote.getByRole('button', { name: /^Removed Before Receipt Feed/ })).toHaveCount(1);
      await fixture.dispatch({ type: 'delete-pool', payload: { name: 'Removed Before Receipt' } });
      await expect(remote.getByRole('button', { name: /^Removed Before Receipt Feed/ })).toHaveCount(0);
      await removedRoute.fulfill({ response: removedResponse }); await expect(status).toContainText('Server reported');
      await expect(remote.getByRole('button', { name: /^Removed Before Receipt Feed/ })).toHaveCount(0);
      await expect(input).toHaveValue('keep removed draft');
      await reset.click(); await remote.evaluate(() => window.__socket.disconnect());
      await name.fill('Disconnected Pool'); await input.fill('offline fixture'); mode = 'normal';
      await create.click(); await expect(status).toContainText('Server reported');
      await expect(remote.getByRole('button', { name: /^Disconnected Pool Feed/ })).toHaveCount(1);
      await expect(input).toHaveValue('offline fixture');
      await reset.click(); await name.fill('Fixture'); await input.fill('must not replace');
      await expect(create).toBeDisabled(); await expect(form).toContainText('already exists');
      await name.fill('google photos'); const beforeInvalid = posts.length; await create.click();
      await expect(form.getByRole('alert')).toContainText('reserved'); await expect(name).toBeFocused(); assert.equal(posts.length, beforeInvalid);
      await name.fill(''); await create.click(); await expect(form.getByRole('alert')).toContainText('Enter a pool name');
      await name.fill('Empty Keywords'); await input.fill(''); await create.click(); await expect(form.getByRole('alert')).toContainText('at least one');
      await expect(input).toBeFocused();
      assert.equal(stateReads, stateReadsAfterCreate, 'Create/recovery never replace state with a full refetch');
      assert(geometry.every(g => g.scroll <= g.width + 1 && g.buttons.every(b => b.width >= 44 && b.height >= 44)), 'Creation controls readable with44px targets');
      await input.fill('extraordinarilylongunbrokenkeywordextraordinarilylongunbrokenkeyword,');
      await remote.setViewportSize({ width: 320, height: 900 }); await remote.addStyleTag({ content: 'html{font-size:200% !important}' });
      const text200 = await form.evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth })); assert(text200.scroll <= text200.width + 1);
      await form.screenshot({ path: path.join(captureDirectory, 'pool-create-text200.png') });
      fs.writeFileSync(path.join(captureDirectory, 'pool-create-result.json'), JSON.stringify({ geometry, text200, posts, reads, pendingDraftKept: true, newerTabDraftKept: true, refusedAndLostReadRecovery: true, wrongReceiptKept: true, noFullStateRefetch: true, runtimeDiskDistinguished: true, existingCrawlSkippedOnlyByTestMode: true, selectedPoolUnchanged: true }, null, 2));
    } finally { for (const route of held) await route.abort().catch(() => {}); await remote.close(); }
  }, landscapePhotos(), { actualPoolReads: true });
  console.log(record ? 'RECORDED: baseline scenic-pool creation' : 'PASS: scenic pool creation retains drafts, confirms scoped runtime receipts and recovers explicitly without stale state/refetch');
}

async function runPoolCatalogueRecovery(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    const remote = await page.context().newPage(); remote.setDefaultTimeout(15000);
    let answer = null, posts = 0, reads = 0;
    const results = [];
    await remote.route('**/api/pools', async route => {
      if (route.request().method() === 'GET') {
        reads++;
        return answer === null ? route.continue() : route.fulfill({ status: 200, json: answer });
      }
      if (route.request().method() !== 'POST') return route.continue();
      posts++;
      const response = await route.fetch();
      return posts === 1 ? route.fulfill({ status: 503, json: { error: 'Lost actual creation receipt' } }) : route.fulfill({ response });
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      await remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true }).click();
      await remote.evaluate(() => window.__socket.disconnect());
      const form = remote.getByRole('form', { name: 'Create scenic pool', exact: true });
      const name = form.getByLabel('Pool name', { exact: true }), input = form.getByRole('textbox', { name: 'Initial pool keywords', exact: true });
      const create = form.getByRole('button', { name: 'Create Pool', exact: true }), check = form.getByRole('button', { name: 'Check pool status', exact: true }), status = form.getByRole('status');
      const target = 'Uncertain A', keywords = ['retained forest'];
      await name.fill(target); await input.fill(keywords[0]); await create.click();
      await expect(status).toContainText('not confirmed'); await expect(create).toBeDisabled();
      assert.deepEqual(fixture.state.searchKeywords[target], keywords);
      assert.deepEqual(fixture.readPersisted().searchKeywords[target], keywords);
      const valid = { name: target, keywords, feedConfigs: {} }, unrelated = { name: 'Other', keywords: ['other'], feedConfigs: {} };
      const invalidCatalogues = [
        ['nonarray', {}], ['missing identity', [{}]], ['null row', [null]], ['string row', ['not a pool']],
        ['blank identity', [{ ...unrelated, name: '  ' }]], ['number identity', [{ ...unrelated, name: 7 }]],
        ['matching missing fields', [{ name: target }]], ['matching malformed keywords', [{ ...valid, keywords: [7] }]],
        ['unrelated missing fields', [{ name: 'Other' }]], ['valid match plus malformed unrelated', [valid, { name: 'Other' }]],
        ['valid unrelated plus unknown identity', [unrelated, {}]], ['malformed provider map', [{ ...unrelated, feedConfigs: [] }]],
        ['duplicate target', [valid, { ...valid, keywords: ['different'] }]],
        ['identical duplicate target', [valid, { ...valid }]], ['duplicate unrelated plus valid target', [unrelated, { ...unrelated }, valid]]
      ];
      for (const [label, value] of invalidCatalogues) {
        answer = value; await check.click(); await expect(form).toHaveAttribute('aria-busy', 'false');
        await expect(status, label).toContainText('Read not confirmed'); await expect(create, label).toBeDisabled();
        await expect(name).toHaveValue(target); await expect(input).toHaveValue(keywords[0]);
        assert.equal(posts, 1, label + ' must not send another POST');
        assert.deepEqual(fixture.readPersisted().searchKeywords[target], keywords);
        results.push({ label, unconfirmed: true, draftKept: true, posts });
      }
      await form.screenshot({ path: path.join(captureDirectory, 'pool-catalogue-invalid-keeps-draft.png') });
      // Check absence before admitting a match into the known local catalogue.
      // The existing known-name guard intentionally remains conservative.
      for (const [label, value] of [['valid unrelated', [unrelated]], ['valid empty', []]]) {
        answer = value; await check.click(); await expect(status).toContainText('No pool named'); await expect(create).toBeEnabled();
        await expect(input).toHaveValue(keywords[0]); assert.equal(posts, 1); results.push({ label, validAbsenceOnly: true, noAutomaticPost: true, posts });
      }
      await form.screenshot({ path: path.join(captureDirectory, 'pool-catalogue-valid-absence.png') });
      await create.click(); await expect(status).toContainText('not confirmed'); await expect(create).toBeDisabled();
      assert.equal(posts, 2, 'Only deliberate retry after a valid absence sends another POST');
      assert.deepEqual(fixture.state.searchKeywords[target], keywords);
      assert.deepEqual(fixture.readPersisted().searchKeywords[target], keywords);
      results.push({ label: 'actual duplicate-route guard', posts, originalPoolPreserved: true, noAutomaticRetry: true });
      answer = null; await check.click(); await expect(status).toContainText('Observed pool'); await expect(create).toBeDisabled();
      await expect(status).toContainText('Disk storage is not verified'); results.push({ label: 'actual matching read', confirmedRuntimeOnly: true, posts });
      await fixture.dispatch({ type: 'set-pool-keywords', payload: { name: target, keywords: ['external change'] } });
      await check.click(); await expect(status).toContainText('different keywords'); await expect(create).toBeDisabled();
      assert.deepEqual(fixture.readPersisted().searchKeywords[target], ['external change']);
      results.push({ label: 'actual different read', externalChangeKept: true, posts });
      await expect(name).toHaveValue(target); await expect(input).toHaveValue(keywords[0]);
      fs.writeFileSync(path.join(captureDirectory, 'pool-catalogue-recovery.json'), JSON.stringify({ results, reads, posts }, null, 2));
    } finally { await remote.close(); }
  }, landscapePhotos(), { actualPoolReads: true });
  console.log('PASS: whole-catalogue recovery rejects malformed or ambiguous rows after real lost success; valid reads and duplicate guard preserved');
}

async function runRecrawlFeedback(browser) {
  const record = process.env.LUMINA_RECRAWL_RECORD === '1';
  const warningNegative = process.env.LUMINA_RECRAWL_NEGATIVE === 'warning';
  await withFixture(browser, async ({ page, fixture }) => {
    const admin = await page.context().newPage(); admin.setDefaultTimeout(15000);
    await admin.clock.install();
    let mode = 'refuse', writes = 0, held;
    const job = (status, extra = {}) => ({ id: 'recrawl-fixture-1', type: 'recrawl', status,
      requestedAt: '2026-11-30T03:00:00.000Z', progress: { message: status === 'succeeded'
        ? 'Feed recrawl completed with warnings: Fixture provider unavailable.' : 'Fixture recrawl ' + status },
      result: status === 'succeeded' ? { visibleCount: 7, providerFailures: [{ provider: 'Fixture' }] } : null, ...extra });
    await admin.route('**/api/jobs/recrawl', route => {
      writes++;
      if (mode === 'hold') { held = route; return; }
      if (mode === 'lost') return route.abort();
      if (mode === 'legacy') return route.fulfill({ status: 404, json: { error: 'Legacy fixture' } });
      if (mode === 'malformed') return route.fulfill({ status: 202, json: { job: { status: 'succeeded' } } });
      return mode === 'refuse' ? route.fulfill({ status: 503, json: { error: 'Fixture dispatcher unavailable' } })
        : route.fulfill({ status: 202, json: { job: job('succeeded'), reused: false } });
    });
    const emit = (event, payload) => fixture.emitJob(event, payload);
    try {
      await admin.goto(fixture.url + '/?mode=remote');
      await admin.getByRole('button', { name: 'System', exact: true }).click();
      const card = admin.locator('.remote-card').filter({ has: admin.getByText('Database & Feed Management', { exact: true }) });
      const status = card.getByRole('status'), action = card.getByRole('button');
      await Promise.all([admin.waitForResponse(response => response.url().endsWith('/api/jobs/recrawl')),
        action.click()]);
      await expect.poll(() => writes).toBe(1);
      if (!record && !warningNegative) await expect(status).toContainText('not confirmed');
      const observations = { refused: await card.innerText() };
      await admin.setViewportSize({ width: 320, height: 800 });
      await card.scrollIntoViewIfNeeded(); await admin.screenshot({ path: path.join(captureDirectory, 'recrawl-refused-320.png') });
      if (record || warningNegative) {
        await admin.reload(); await admin.getByRole('button', { name: 'System', exact: true }).click();
      }
      mode = 'warning';
      await action.click(); await expect.poll(() => writes).toBe(2);
      await expect(card).toContainText('7');
      observations.warning = await card.innerText();
      await card.scrollIntoViewIfNeeded(); await admin.screenshot({ path: path.join(captureDirectory, 'recrawl-warning-320.png') });
      fs.writeFileSync(path.join(captureDirectory, 'recrawl-baseline.json'), JSON.stringify(observations, null, 2));
      if (!record) await expect(status).toContainText('Fixture provider unavailable');
      if (record || warningNegative) return;
      // Replayed old terminal status is not confirmation of another explicit request.
      mode = 'hold'; await action.click(); await expect.poll(() => held).toBeTruthy();
      emit('job-status', job('succeeded'));
      await held.abort(); held = null;
      await expect(status).toContainText('not confirmed');
      // A genuinely newer completion restores a useful observation without any new request.
      emit('job-status', job('succeeded', { id: 'recrawl-fixture-1b', requestedAt: '2026-11-30T03:30:00.000Z' }));
      await admin.clock.fastForward(5000); await expect(status).toContainText('Fixture provider unavailable');
      await expect(status).toContainText('Reported visible images at completion: 7');
      // Adjacent modern Vision status/reset retains its original independent behavior.
      emit('job-status', { type: 'vision-analysis', status: 'running', progress: { message: 'Fixture vision running' } });
      await expect(admin.getByText('Fixture vision running', { exact: true })).toBeVisible();
      for (const [message, count] of [
        ['No analysis results were returned; no metadata was saved.', 0],
        ['Analysis completed; 1 photo returned no result.', 2],
        ['Vision analysis completed successfully.', 3]
      ]) {
        emit('job-status', { type: 'vision-analysis', status: 'succeeded', progress: { message }, result: { taggedCount: count } });
        await expect(admin.getByText(`✓ ${message} Tagged ${count} photos.`, { exact: true })).toBeVisible();
        await admin.clock.fastForward(5000);
      }
      // An older completion's reset must not erase a newer running job.
      emit('job-status', { type: 'vision-analysis', status: 'succeeded', progress: { message: 'Earlier completion' }, result: { taggedCount: 1 } });
      await expect(admin.getByText('✓ Earlier completion Tagged 1 photos.', { exact: true })).toBeVisible();
      await admin.clock.fastForward(2000);
      emit('job-status', { type: 'vision-analysis', status: 'running', progress: { message: 'Newer analysis running' } });
      await admin.clock.fastForward(2500);
      await expect(admin.getByText('Newer analysis running', { exact: true })).toBeVisible();
      emit('job-status', { type: 'vision-analysis', status: 'failed', error: 'Fixture save not confirmed' });
      await expect(admin.getByText('✗ Fixture save not confirmed', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000); await expect(admin.getByRole('button', { name: 'Run Vision Analysis', exact: true })).toBeVisible();
      await expect(status).toContainText('Fixture provider unavailable');
      // A refused request without a job event must not spin forever or claim failure.
      await admin.route('**/api/jobs/vision-analysis', route => route.fulfill({ status: 503, json: { error: 'Fixture dispatcher unavailable' } }));
      await admin.getByRole('button', { name: 'Run Vision Analysis', exact: true }).click();
      await expect(admin.getByText('✗ Vision request not confirmed; a job may already be running.', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000);
      await admin.unroute('**/api/jobs/vision-analysis');
      // A malformed receipt is unconfirmed, not a perpetual queue.
      await admin.route('**/api/jobs/vision-analysis', route => route.fulfill({ status: 202, json: { job: { status: 'succeeded' } } }));
      await admin.getByRole('button', { name: 'Run Vision Analysis', exact: true }).click();
      await expect(admin.getByText('✗ Vision request not confirmed; a job may already be running.', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000); await admin.unroute('**/api/jobs/vision-analysis');
      // A valid failed receipt must expose the failure even without a socket event.
      await admin.route('**/api/jobs/vision-analysis', route => route.fulfill({ status: 202, json: { job: { id: 'vision-receipt-fail', type: 'vision-analysis', requestedAt: '2026-12-02T11:58:00.000Z', status: 'failed', error: 'Vision receipt failure' } } }));
      await admin.getByRole('button', { name: 'Run Vision Analysis', exact: true }).click();
      await expect(admin.getByText('✗ Vision receipt failure', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000); await admin.unroute('**/api/jobs/vision-analysis');
      // A rejected stale event cannot hide an unconfirmed request.
      let staleHeld;
      await admin.route('**/api/jobs/vision-analysis', route => { staleHeld = route; });
      await admin.getByRole('button', { name: 'Run Vision Analysis', exact: true }).click();
      await expect.poll(() => staleHeld).toBeTruthy();
      emit('job-status', { id: 'vision-stale-before-request', type: 'vision-analysis', requestedAt: '2026-12-02T11:57:00.000Z', status: 'succeeded', progress: { message: 'Stale event' }, result: { taggedCount: 2 } });
      await staleHeld.abort();
      await expect(admin.getByText('✗ Vision request not confirmed; a job may already be running.', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000); await admin.unroute('**/api/jobs/vision-analysis');
      // A delayed HTTP success must not overwrite a newer observed failure.
      let heldVision;
      await admin.route('**/api/jobs/vision-analysis', route => { heldVision = route; });
      await admin.getByRole('button', { name: 'Run Vision Analysis', exact: true }).click();
      await expect.poll(() => heldVision).toBeTruthy();
      emit('job-status', { id: 'vision-newer', requestedAt: '2026-12-02T12:01:00.000Z', type: 'vision-analysis', status: 'failed', error: 'Newer Vision save failure' });
      await expect(admin.getByText('✗ Newer Vision save failure', { exact: true })).toBeVisible();
      // A stale socket event must not replace a newer terminal observation.
      emit('job-status', { id: 'vision-stale', requestedAt: '2026-12-02T11:59:00.000Z', type: 'vision-analysis', status: 'succeeded', progress: { message: 'Stale Vision success' }, result: { taggedCount: 1 } });
      await expect(admin.getByText('✗ Newer Vision save failure', { exact: true })).toBeVisible();
      const visionResponse = admin.waitForResponse(response => response.url().endsWith('/api/jobs/vision-analysis'));
      await heldVision.fulfill({ status: 202, json: { job: { id: 'vision-older', requestedAt: '2026-12-02T12:00:00.000Z', type: 'vision-analysis', status: 'succeeded', progress: { message: 'Older Vision success' }, result: { taggedCount: 1 } } } });
      await visionResponse; await admin.clock.fastForward(500);
      await expect(admin.getByText('✗ Newer Vision save failure', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000);
      await admin.unroute('**/api/jobs/vision-analysis');
      // A genuinely newer receipt must still be allowed to advance an older event.
      heldVision = null;
      await admin.route('**/api/jobs/vision-analysis', route => { heldVision = route; });
      await admin.getByRole('button', { name: 'Run Vision Analysis', exact: true }).click();
      await expect.poll(() => heldVision).toBeTruthy();
      emit('job-status', { id: 'vision-prior', requestedAt: '2026-12-02T12:02:00.000Z', type: 'vision-analysis', status: 'failed', error: 'Prior failure' });
      await expect(admin.getByText('✗ Prior failure', { exact: true })).toBeVisible();
      const newerResponse = admin.waitForResponse(response => response.url().endsWith('/api/jobs/vision-analysis'));
      await heldVision.fulfill({ status:  202, json: { job: { id: 'vision-later', requestedAt: '2026-12-02T12:03:00.000Z', type: 'vision-analysis', status: 'succeeded', progress: { message: 'Newer Vision success' }, result: { taggedCount: 2 } } } });
      await newerResponse;
      await expect(admin.getByText('✓ Newer Vision success Tagged 2 photos.', { exact: true })).toBeVisible();
      // Once the receipt settles, older socket jobs and phase regressions stay stale.
      emit('job-status', { id: 'vision-prior', requestedAt: '2026-12-02T12:02:00.000Z', type: 'vision-analysis', status: 'failed', error: 'Stale after receipt' });
      await expect(admin.getByText('✓ Newer Vision success Tagged 2 photos.', { exact: true })).toBeVisible();
      emit('job-status', { id: 'vision-later', requestedAt: '2026-12-02T12:03:00.000Z', type: 'vision-analysis', status: 'running', progress: { message: 'Stale phase' } });
      await expect(admin.getByText('✓ Newer Vision success Tagged 2 photos.', { exact: true })).toBeVisible();
      emit('job-status', { id: 'vision-latest', requestedAt: '2026-12-02T12:04:00.000Z', type: 'vision-analysis', status: 'running', progress: { message: 'Latest Vision running' } });
      await expect(admin.getByText('Latest Vision running', { exact: true })).toBeVisible();
      emit('job-status', { id: 'vision-latest', requestedAt: '2026-12-02T12:04:00.000Z', type: 'vision-analysis', status: 'failed', error: 'Latest Vision failed' });
      await expect(admin.getByText('✗ Latest Vision failed', { exact: true })).toBeVisible();
      // An unscoped legacy event cannot supersede a known modern job.
      emit('job-status', { type: 'vision-analysis', status: 'succeeded', progress: { message: 'Unscoped stale success' }, result: { taggedCount: 9 } });
      await expect(admin.getByText('✗ Latest Vision failed', { exact: true })).toBeVisible();
      await admin.clock.fastForward(5000);
      await admin.unroute('**/api/jobs/vision-analysis');

      // Real narrow/wide layout and keyboard target, with text-only200% expansion.
      const geometry = [];
      for (const width of [320, 1280]) {
        await admin.setViewportSize({ width, height: 800 }); await card.scrollIntoViewIfNeeded();
        geometry.push(await card.evaluate(el => ({ viewport: innerWidth, width: el.clientWidth, scroll: el.scrollWidth,
          target: el.querySelector('button').getBoundingClientRect().toJSON(), text: el.innerText })));
        assert(geometry.at(-1).scroll <= geometry.at(-1).width + 1); assert(geometry.at(-1).target.height >= 44);
        await admin.screenshot({ path: path.join(captureDirectory, `recrawl-warning-${width}.png`) });
      }
      await admin.setViewportSize({ width: 320, height: 800 });
      const zoom = await card.locator('h2, p, button').evaluateAll(nodes => {
        const original = nodes.map(node => ({ style: node.getAttribute('style'), before: parseFloat(getComputedStyle(node).fontSize) }));
        nodes.forEach((node, i) => {
          node.style.setProperty('transition', 'none', 'important');
          node.style.setProperty('font-size', `${original[i].before * 2}px`, 'important');
        });
        return original.map((saved, i) => ({ ...saved, after: parseFloat(getComputedStyle(nodes[i]).fontSize) }));
      });
      fs.writeFileSync(path.join(captureDirectory, 'recrawl-text200.json'), JSON.stringify(zoom, null, 2));
      assert(zoom.every(({ before, after }) => Math.abs(after - before * 2) < 0.1), 'every visible text target really doubles: ' + JSON.stringify(zoom));
      assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await card.screenshot({ path: path.join(captureDirectory, 'recrawl-text200.png') });
      fs.writeFileSync(path.join(captureDirectory, 'recrawl-text200.json'), JSON.stringify(zoom, null, 2));
      await card.locator('h2, p, button').evaluateAll((nodes, original) => nodes.forEach((node, i) => {
        if (original[i].style === null) node.removeAttribute('style'); else node.setAttribute('style', original[i].style);
      }), zoom);
      // A real held POST, duplicate keyboard activation, tab changes and terminal-before-HTTP.
      mode = 'hold'; await action.focus(); await action.press('Enter'); await expect.poll(() => held).toBeTruthy();
      await expect(action).toHaveAttribute('aria-disabled', 'true'); await expect(action).toBeFocused();
      const beforeDuplicate = writes; await action.press('Enter'); await action.press('Space'); assert.equal(writes, beforeDuplicate);
      await admin.getByRole('textbox', { name: 'Enter UseAPI.net Token' }).fill('fixture-unsent-draft');
      await admin.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      await admin.getByRole('button', { name: 'System', exact: true }).click();
      const second = job('succeeded', { id: 'recrawl-fixture-2', requestedAt: '2026-11-30T04:00:00.000Z', result: { visibleCount: 0 }, progress: { message: 'Fixture second completed' } });
      emit('job-status', second); await expect(status).toContainText('Fixture second completed');
      await held.fulfill({ status: 202, json: { job: { ...second, status: 'queued', result: null, progress: { message: 'Obsolete queued receipt' } }, reused: true } }); held = null;
      await expect(action).toHaveAttribute('aria-disabled', 'false'); await expect(status).toContainText('Fixture second completed');
      await expect(status).toContainText('completion: 0');
      // The token draft lives in RemoteControl across General view unmount, never saved.
      await expect(admin.getByRole('textbox', { name: 'Enter UseAPI.net Token' })).toHaveValue('fixture-unsent-draft');
      emit('recrawl-complete', { success: true, count: 999 }); emit('job-status', job('running'));
      await admin.clock.fastForward(5000); await expect(status).toContainText('Fixture second completed');
      // Fresh later job errors remain actionable and cannot be erased by old resets/receipts.
      const third = job('failed', { id: 'recrawl-fixture-3', requestedAt: '2026-11-30T05:00:00.000Z', error: 'Fixture crawler refused' });
      emit('job-status', third); await expect(status).toContainText('Fixture crawler refused');
      for (const failure of ['lost', 'malformed', 'refuse']) {
        mode = failure; const before = writes; await action.click(); await expect.poll(() => writes).toBe(before + 1);
        await expect(status).toContainText('not confirmed'); await expect(action).toHaveAttribute('aria-disabled', 'false');
        await admin.clock.fastForward(5000); assert.equal(writes, before + 1, 'no automatic request retry');
      }
      // Modern live terminal wins over a late lost receipt as well.
      mode = 'hold'; await action.click(); await expect.poll(() => held).toBeTruthy();
      const fourth = job('failed', { id: 'recrawl-fixture-4', requestedAt: '2026-11-30T06:00:00.000Z', error: 'Fixture latest failure' });
      emit('job-status', fourth); await expect(status).toContainText('Fixture latest failure');
      await held.abort(); held = null; await expect(action).toHaveAttribute('aria-disabled', 'false'); await expect(status).toContainText('Fixture latest failure');
      // A missing REST route must not invoke the obsolete socket mutation.
      mode = 'legacy'; await admin.reload(); await admin.getByRole('button', { name: 'System', exact: true }).click();
      const beforeMissing = writes; await action.click(); await expect.poll(() => writes).toBe(beforeMissing + 1);
      await expect(status).toContainText('not confirmed'); assert.equal(fixture.count('trigger-recrawl'),0);
      emit('job-status', job('succeeded', {id:'current-after-404',requestedAt:'2026-11-30T07:00:00.000Z',
        result:{visibleCount:3},progress:{message:'Current completion with fixture warnings'}}));
      await expect(status).toContainText('Current completion with fixture warnings'); await expect(status).toContainText('completion: 3');
      mode = 'hold'; await action.click(); await expect.poll(() => held).toBeTruthy();
      await admin.getByRole('button', { name: 'Switch to TV View' }).click();
      await held.fulfill({ status: 202, json: { job: job('succeeded', { id: 'disposed-owner', requestedAt: '2026-11-30T08:00:00.000Z' }) } }); held = null;
      await admin.getByRole('button', { name: 'Switch to Remote' }).click();
      await admin.getByRole('button', { name: 'System', exact: true }).click();
      await expect(status).toContainText('No recrawl observed'); await expect(status).not.toContainText('7');
      fs.writeFileSync(path.join(captureDirectory, 'recrawl-journey.json'), JSON.stringify({ geometry, requests: writes,
        obsoleteSocketRequests: fixture.count('trigger-recrawl'), noProviderTraffic: true, actualEffects: fixture.persistence.collections.length,
        warningsVisible: true, receiptAndEventOrdering: true, noAutomaticRetry: true, retainedDraft: true }, null, 2));
      assert.equal(fixture.persistence.collections.length, 0);
    } finally { if (held) await held.abort().catch(() => {}); await admin.close(); }
  });
  console.log('PASS: recrawl feedback covers refusal, lost receipt, warnings, held and obsolete receipts, 404 without fallback, drafts and keyboard');
}

async function runRecrawlReceiptOrdering(browser) {
  await withFixture(browser, async ({ fixture, page }) => {
    const admin = await page.context().newPage(); admin.setDefaultTimeout(15000);
    let held, requests = 0, releaseExecute;
    const emitted = [];
    // Use a genuine existing-service submit receipt, with no provider or storage execution.
    const { createAsyncJobService } = require('./server/jobs/jobService.js');
    const service = createAsyncJobService({ type: 'recrawl', collections: { Fixture: [] },
      io: { emit: (event, job) => emitted.push({ event, job }) }, getActiveCategories: () => ['Fixture'],
      execute: () => new Promise(resolve => { releaseExecute = resolve; }),
      now: () => new Date('2026-11-30T02:00:00Z'), createJobId: () => 'newer-requested',
      queuedMessage: 'Newer crawl queued', startingMessage: 'Newer crawl running',
      completeMessage: 'Newer crawl finished', failureMessage: 'Newer crawl failed' });
    await admin.route('**/api/jobs/recrawl', route => { requests++; held = route; });
    try {
      await admin.goto(fixture.url + '/?mode=remote');
      await admin.getByRole('button', { name: 'System', exact: true }).click();
      const card = admin.getByRole('region', { name: 'Database & Feed Management', exact: true });
      const status = card.getByRole('status'), action = card.getByRole('button');
      await action.focus(); await action.press('Enter'); await expect.poll(() => Boolean(held)).toBe(true);
      await action.press('Enter'); assert.equal(requests, 1);
      const prior = { id: 'older-observed', type: 'recrawl', status: 'succeeded',
        requestedAt: '2026-11-30T01:00:00Z', progress: { message: 'Earlier crawl completed with warnings: prior provider' }, result: { visibleCount: 7 } };
      fixture.emitJob('job-status', prior); await expect(status).toContainText('Earlier crawl completed');
      const receipt = await service.submit();
      assert.equal(receipt.job.id, 'newer-requested'); assert.equal(receipt.job.status, 'queued');
      assert(emitted.some(({ job }) => job.status === 'running'));
      // B socket events deliberately withheld. Its newer HTTP receipt must suffice.
      await held.fulfill({ status: 202, json: receipt }); held = null;
      await expect(action).toHaveAttribute('aria-disabled', 'false');
      fs.writeFileSync(path.join(captureDirectory, 'recrawl-newer-receipt-text.json'), JSON.stringify({ text: await card.innerText(), receipt, requests }, null, 2));
      await card.screenshot({ path: path.join(captureDirectory, 'recrawl-newer-receipt.png') });
      await expect(status).toContainText('Newer crawl queued'); await expect(status).not.toContainText('completion: 7');
      assert.equal(requests, 1, 'no extra request or socket event needed to display B');
      fixture.emitJob('job-status', service.getLatestJob()); await expect(status).toContainText('Newer crawl running');
      releaseExecute({ visibleCount: 9 }); await service.waitForIdle();
      fixture.emitJob('job-status', service.getLatestJob()); await expect(status).toContainText('Newer crawl finished');
      // Opposite direction: newest terminal event stays against an older queued HTTP job.
      await action.click(); await expect.poll(() => Boolean(held)).toBe(true);
      const newest = { ...prior, id: 'latest-terminal', requestedAt: '2026-11-30T03:00:00Z', progress: { message: 'Latest completion retained' } };
      fixture.emitJob('job-status', newest); await expect(status).toContainText('Latest completion retained');
      await held.fulfill({ status: 202, json: receipt }); held = null;
      await expect(action).toHaveAttribute('aria-disabled', 'false'); await expect(status).toContainText('Latest completion retained');
      // Same job lifecycle: running progress outranks queued or same-phase HTTP data.
      await action.click(); await expect.poll(() => Boolean(held)).toBe(true);
      const running = { ...newest, id: 'same-job', requestedAt: '2026-11-30T04:00:00Z', status: 'running', result: null, progress: { message: 'Current running progress' } };
      fixture.emitJob('job-status', running); await expect(status).toContainText('Current running progress');
      await held.fulfill({ status: 202, json: { job: { ...running, status: 'queued', progress: { message: 'Old queued receipt' } }, reused: true } }); held = null;
      await expect(action).toHaveAttribute('aria-disabled', 'false'); await expect(status).toContainText('Current running progress');
      await action.click(); await expect.poll(() => Boolean(held)).toBe(true);
      fixture.emitJob('job-status', { ...running, progress: { message: 'New running progress' } });
      await expect(status).toContainText('New running progress');
      await held.fulfill({ status: 202, json: { job: running, reused: true } }); held = null;
      await expect(action).toHaveAttribute('aria-disabled', 'false'); await expect(status).toContainText('New running progress');
      assert.equal(fixture.persistence.collections.length, 0); assert.equal(fixture.persistence.env.length, 0);
      fs.writeFileSync(path.join(captureDirectory, 'recrawl-ordering.json'), JSON.stringify({ newerRealQueuedReceiptAdmittedWithoutSocket: true,
        oppositeOrderRetained: true, sameJobRunningAndSamePhaseProgressRetained: true, requests,
        providerCalls: 0, fixturePersistenceEffects: 0, realServiceReceipt: receipt }, null, 2));
    } finally {
      if (held) await held.abort().catch(() => {});
      if (releaseExecute) { releaseExecute({ visibleCount: 9 }); await service.waitForIdle(); }
      await admin.close();
    }
  });
  console.log('PASS: recrawl real newer HTTP receipt outranks older replay while newer events and same-job progress stay protected');
}

async function runEnvironmentAdminRecovery(browser) {
  const record = process.env.LUMINA_ENV_ADMIN_RECORD === '1';
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage(); remote.setDefaultTimeout(15000);
    const pageErrors = []; remote.on('pageerror', error => pageErrors.push(error.message));
    const units = { temperature: 'C', pressure: 'hPa', wind: 'km/h', rain: 'mm', light: 'lux' };
    const settings = { activeDeviceId: 'fixture-room', devices: [{ id: 'fixture-room', name: 'Fixture room', adapterId: 'ecowitt-local-http', baseUrl: 'http://sensor.fixture.test', pollIntervalMs: 60000, timeoutMs: 3000 }], units };
    const payloads = {
      readings: { enabled: true, stale: false, source: 'ecowitt-gw1200', device: 'fixture-device', observedAt: '2026-11-30T02:00:00.000Z', indoor: { temperatureC: 22, humidityPercent: 50, pressureRelativeHpa: 1013 }, units, metrics: {} },
      history: { readings: [{ observed_at: '2026-11-30T01:00:00.000Z', indoor_temperature_c: 21 }] }, settings,
      adapters: { adapters: [{ id: 'ecowitt-local-http', label: 'Fixture gateway', aliases: ['ecowitt-gw1200'], protocol: 'Local HTTP', endpoint: '/get_livedata_info', compatibility: { summary: 'Fixture compatible source' } }] }
    };
    const modes = { readings: 'ok', history: 'fail', settings: 'ok', adapters: 'ok' }, counts = { readings: 0, history: 0, settings: 0, adapters: 0 }, held = [], writes = [];
    const paths = { '/api/environment': 'readings', '/api/environment/history': 'history', '/api/environment/settings': 'settings', '/api/environment/adapters': 'adapters' };
    await remote.route('**/api/environment**', route => {
      const key = paths[new URL(route.request().url()).pathname];
      if (route.request().method() !== 'GET') {
        const body = route.request().postDataJSON(); writes.push(body); payloads.settings = structuredClone(body); payloads.readings.units = body.units;
        return route.fulfill({ status: 200, json: { settings: body } });
      }
      if (!key) return route.abort(); counts[key]++;
      if (modes[key] === 'hold') { held.push({ key, route, payload: structuredClone(payloads[key]) }); return; }
      return modes[key] === 'fail' ? route.fulfill({ status: 503, json: { error: 'Fixture ' + key + ' unavailable' } })
        : route.fulfill({ status: 200, json: modes[key] === 'malformed' ? {} : payloads[key] });
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote'); await remote.getByRole('button', { name: 'System', exact: true }).click();
      await remote.getByRole('tab', { name: 'Environment', exact: true }).click();
      const admin = remote.getByRole('main', { name: 'Environment', exact: true }), summary = admin.locator('.environment-summary-card');
      await expect.poll(() => Object.values(counts).every(n => n > 0)).toBe(true);
      if (record) {
        for (const width of [320, 1280]) { await remote.setViewportSize({ width, height: 900 }); await admin.screenshot({ path: path.join(captureDirectory, 'environment-before-' + width + '.png') }); }
        fs.writeFileSync(path.join(captureDirectory, 'environment-baseline.json'), JSON.stringify({ counts, summary: await summary.innerText(), deviceFields: await admin.getByRole('textbox', { name: 'Device name', exact: true }).count(), noDevicesClaim: await admin.getByText('No sensor devices yet', { exact: true }).count(), history: await admin.locator('#environment-history-title').locator('..').innerText() }, null, 2));
        return;
      }
      await expect(summary).toContainText('22.0°C');
      await expect(admin.getByRole('textbox', { name: 'Device name', exact: true })).toHaveValue('Fixture room');
      await expect(admin.getByRole('button', { name: 'Retry history', exact: true })).toBeVisible();
      const deviceName = admin.getByRole('textbox', { name: 'Device name', exact: true });
      const json = admin.getByRole('textbox', { name: 'Environment settings JSON', exact: true });
      const unit = admin.getByRole('region', { name: 'Display units', exact: true }).getByRole('combobox', { name: 'Temperature', exact: true });
      const historyCard = admin.getByRole('region', { name: 'History & diagnostics', exact: true });
      const refresh = admin.getByRole('button', { name: 'Refresh', exact: true });
      const retryHistory = admin.getByRole('button', { name: 'Retry history', exact: true });
      const release = async (key, value, status = 200) => { const index = held.findIndex(item => item.key === key); assert(index >= 0, 'Held ' + key + ' request exists'); const item = held.splice(index, 1)[0]; await item.route.fulfill({ status, json: value ?? item.payload }); };
      const resetModes = () => { for (const key of Object.keys(modes)) modes[key] = 'ok'; };
      for (const width of [320, 1280]) {
        await remote.setViewportSize({ width, height: 900 });
        const alert = admin.getByRole('alert').filter({ hasText: 'Recent history unavailable' });
        const box = await retryHistory.boundingBox(), g = await alert.evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
        assert(box.width >= 44 && box.height >= 44 && g.scroll <= g.width + 1);
        const lines = await retryHistory.evaluate(button => { const range = document.createRange(); range.selectNodeContents(button); return range.getClientRects().length; });
        assert.equal(lines, 1, 'Ordinary Retry label must stay on one readable line, not shrink into character fragments');
        await admin.screenshot({ path: path.join(captureDirectory, 'environment-after-' + width + '.png') });
      }
      await remote.setViewportSize({ width: 320, height: 900 }); await remote.addStyleTag({ content: 'html{font-size:200% !important}' });
      const text200 = await admin.getByRole('alert').filter({ hasText: 'Recent history unavailable' }).evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth })); assert(text200.scroll <= text200.width + 1);
      const lines200 = await retryHistory.evaluate(button => { const range = document.createRange(); range.selectNodeContents(button); return range.getClientRects().length; }); assert(lines200 <= 2, '200percent Retry wraps by words, not character fragments');
      await admin.getByRole('alert').screenshot({ path: path.join(captureDirectory, 'environment-retry-text200.png') });
      await remote.addStyleTag({ content: 'html{font-size:100% !important}' }); await remote.setViewportSize({ width: 1280, height: 900 });
      await expect(historyCard).not.toContainText('0 hourly snapshots available');
      await deviceName.fill('Unsaved room'); await unit.selectOption('F');
      await historyCard.locator('summary').filter({ hasText: 'Advanced settings JSON' }).click();
      for (const invalid of [{ ...settings, activeDeviceId: 'missing' }, { ...settings, units: { temperature: { x: 1 } } }]) {
        await json.fill(JSON.stringify(invalid));
        await admin.getByRole('button', { name: 'Apply to form', exact: true }).click();
        await expect(admin.getByText('Configuration JSON must include a valid device catalogue and active selection.', { exact: true })).toBeVisible();
        await expect(deviceName).toHaveValue('Unsaved room'); await expect(unit).toHaveValue('F'); assert.equal(writes.length, 0);
      }
      await json.fill('{"note":"unsaved local JSON"}');
      const settingsReads = counts.settings, adapterReads = counts.adapters;
      modes.history = 'hold'; await retryHistory.click(); await expect.poll(() => held.some(item => item.key === 'history')).toBe(true);
      await expect(retryHistory).toBeDisabled(); const pendingHistory = counts.history;
      await retryHistory.evaluate(button => { button.disabled = false; button.click(); button.disabled = true; });
      payloads.readings.indoor.temperatureC = 24; await refresh.click(); await expect(summary).toContainText('24.0°C');
      assert.equal(counts.history, pendingHistory, 'Pending history is not duplicated or allowed to block current readings');
      await deviceName.focus(); await release('history'); await expect(historyCard).toContainText('1 recent snapshots loaded');
      await expect(deviceName).toBeFocused(); await expect(deviceName).toHaveValue('Unsaved room'); await expect(unit).toHaveValue('F'); await expect(json).toHaveValue('{"note":"unsaved local JSON"}');
      assert.equal(counts.settings, settingsReads); assert.equal(counts.adapters, adapterReads); assert.equal(writes.length, 0);
      modes.readings = 'fail'; await refresh.click(); const retryReadings = admin.getByRole('button', { name: 'Retry readings', exact: true });
      await expect(retryReadings).toBeVisible(); await expect(summary).toContainText('24.0°C'); await expect(summary).toContainText('Refresh unconfirmed'); await expect(summary).toContainText('Previously loaded sensor state');
      await expect(admin.getByRole('button', { name: 'Retry settings', exact: true })).toHaveCount(0);
      modes.readings = 'ok'; payloads.readings.indoor.temperatureC = 26; await retryReadings.focus(); await remote.keyboard.press('Enter');
      await expect(summary).toContainText('26.0°C'); await expect(admin.locator('#indoor-summary-title')).toBeFocused(); await expect(json).toHaveValue('{"note":"unsaved local JSON"}');
      // An explicit existing save invalidates older read-only replies, not the backend contract.
      modes.readings = 'hold'; modes.history = 'hold'; await refresh.click(); await expect.poll(() => held.filter(item => ['readings', 'history'].includes(item.key)).length).toBe(2);
      resetModes(); payloads.readings.indoor.temperatureC = 31;
      await admin.getByRole('button', { name: 'Save display units', exact: true }).click(); await expect(summary).toContainText('87.8°F');
      await release('readings'); await release('history', { error: 'Obsolete history failed' }, 503); await remote.clock.runFor(100); await expect(summary).toContainText('87.8°F'); assert.equal(writes.length, 1);
      // Initial settings failure is not an empty device catalogue and has its own recovery.
      resetModes(); modes.settings = 'fail'; await remote.reload(); await remote.getByRole('button', { name: 'System', exact: true }).click(); await remote.getByRole('tab', { name: 'Environment', exact: true }).click();
      await expect(admin.getByRole('button', { name: 'Retry settings', exact: true })).toBeVisible(); await expect(summary).toContainText('87.8°F');
      await expect(admin.getByText('No sensor devices yet', { exact: true })).toHaveCount(0); await expect(unit).toBeDisabled();
      await expect(unit).toHaveValue(''); await expect(admin.locator('.environment-active-source')).toContainText('Source selection unavailable');
      await admin.locator('summary').filter({ hasText: 'Advanced settings JSON' }).click(); await expect(json).toBeDisabled();
      await admin.getByRole('button', { name: 'Save JSON changes', exact: true }).evaluate(button => { button.disabled = false; button.click(); }); assert.equal(writes.length, 1, 'Unknown settings cannot be force-saved');
      modes.settings = 'ok'; await admin.getByRole('button', { name: 'Retry settings', exact: true }).click(); await expect(deviceName).toHaveValue('Fixture room'); await expect(unit).toHaveValue('F');
      resetModes(); modes.adapters = 'fail'; await remote.reload(); await remote.getByRole('button', { name: 'System', exact: true }).click(); await remote.getByRole('tab', { name: 'Environment', exact: true }).click();
      await expect(admin.getByRole('button', { name: 'Retry connection types', exact: true })).toBeVisible(); await expect(deviceName).toHaveValue('Fixture room'); await expect(admin.getByRole('button', { name: 'Add device', exact: true })).toBeDisabled();
      await deviceName.fill('Keep adapter retry draft'); modes.adapters = 'ok'; await admin.getByRole('button', { name: 'Retry connection types', exact: true }).click(); await expect(admin.getByRole('button', { name: 'Add device', exact: true })).toBeEnabled(); await expect(deviceName).toHaveValue('Keep adapter retry draft');
      // Each unsupported 200 payload stays unknown; valid empty results are distinct.
      for (const key of Object.keys(modes)) modes[key] = 'malformed'; await remote.reload(); await remote.getByRole('button', { name: 'System', exact: true }).click(); await remote.getByRole('tab', { name: 'Environment', exact: true }).click();
      for (const label of ['Retry readings', 'Retry history', 'Retry settings', 'Retry connection types']) await expect(admin.getByRole('button', { name: label, exact: true })).toBeVisible();
      await expect(admin.locator('summary').filter({ hasText: 'Raw gateway payload' })).toContainText('not loaded');
      await expect(admin.getByText('No sensor devices yet', { exact: true })).toHaveCount(0); await expect(admin.getByRole('button', { name: 'Add device', exact: true })).toBeDisabled();
      resetModes(); payloads.history = { readings: [] }; await admin.getByRole('button', { name: 'Retry history', exact: true }).click(); await expect(historyCard).toContainText('0 recent snapshots loaded');
      payloads.settings = { activeDeviceId: null, devices: [], units }; payloads.adapters = { adapters: [] };
      await admin.getByRole('button', { name: 'Retry settings', exact: true }).click(); await admin.getByRole('button', { name: 'Retry connection types', exact: true }).click();
      await expect(admin.getByText('No sensor devices yet', { exact: true })).toBeVisible(); await expect(admin.getByText('No connection types available. Device creation is unavailable.', { exact: true })).toBeVisible();
      await expect(admin.getByRole('button', { name: 'Add device', exact: true })).toBeDisabled();
      payloads.settings = settings; payloads.adapters = { adapters: [{ id: 'ecowitt-local-http', label: 'Fixture gateway', protocol: 'Local HTTP', endpoint: '/get_livedata_info' }] };
      // Pending old owners cannot republish into a newly mounted editor.
      modes.readings = 'hold'; modes.settings = 'hold'; await remote.reload(); await remote.getByRole('button', { name: 'System', exact: true }).click(); await remote.getByRole('tab', { name: 'Environment', exact: true }).click();
      await expect.poll(() => held.filter(item => ['readings', 'settings'].includes(item.key)).length).toBe(2);
      await remote.getByRole('tab', { name: 'General', exact: true }).click(); resetModes(); payloads.readings = { ...payloads.readings, units, indoor: { ...payloads.readings.indoor, temperatureC: 30 } }; payloads.settings = { ...settings, devices: settings.devices.map(row => ({ ...row, name: 'Fresh room' })) };
      await remote.getByRole('tab', { name: 'Environment', exact: true }).click(); await expect(summary).toContainText('30.0°C'); await expect(deviceName).toHaveValue('Fresh room');
      await release('readings'); await release('settings'); await remote.clock.runFor(100); await expect(summary).toContainText('30.0°C'); await expect(deviceName).toHaveValue('Fresh room');
      assert.deepEqual(pageErrors, []); assert.equal(writes.length, 1);
      fs.writeFileSync(path.join(captureDirectory, 'environment-recovery.json'), JSON.stringify({ counts, explicitFixtureWrites: writes.length, historyFailureDoesNotHideReadingsSettings: true, heldHistoryIndependent: true, scopedRetryAndKeyboardFocus: true, deviceUnitJsonDraftsKeptByReads: true, retainedReadFailureHonest: true, unknownNotEmpty: true, malformedResponsesUnconfirmed: true, oldUnmountedAndPreSaveReadRepliesIgnored: true, validEmptyHistory: true, text200, noProviderOrLiveCalls: true }, null, 2));
    } finally { for (const item of held) await item.route.abort().catch(() => {}); await remote.close(); }
  });
  console.log(record ? 'RECORDED: environment admin partial-load baseline' : 'PASS: Environment admin independent partial-load recovery');
}

async function runBadgeDuplicateSafety(browser) {
  for (const mode of ['remote', 'dashboard']) {
    await withFixture(browser, async ({ page, fixture }) => {
      fixture.state.widgets.qrcode = false;
      fixture.broadcastStateSync();
      const stored = fixture.readPersisted();
      stored.feeds.Other = [{ ...stored.feeds.Fixture[0], title:'Other occurrence' }];
      fixture.writePersistedFixture(stored);
      const before = fixture.readPersisted();
      const view = mode === 'remote' ? await page.context().newPage() : page;
      await view.setViewportSize({ width:320, height:900 });
      let release, requests = 0, closing = false;
      const held = new Promise(resolve => { release = resolve; });
      try {
        await view.route('**/api/state', async route => {
          if (route.request().method() !== 'PATCH') return route.continue();
          requests++;
          if (requests === 1) await held;
          try { await route.continue(); } catch (error) { if (!closing) throw error; }
        });
        if (mode === 'remote') {
          await view.goto(fixture.url + '/?mode=remote');
          await view.getByRole('button', { name:'System', exact:true }).click();
        } else {
          await view.locator('.desktop-settings-btn').evaluate(button => button.click());
        }
        const toggle = view.getByRole('switch', { name:'QR & IP Badge', exact:true });
        await toggle.focus(); await view.keyboard.press('Space');
        await expect(toggle).toHaveAttribute('aria-disabled', 'true', { timeout:5000 });
        await expect(toggle).toBeFocused();
        await expect.poll(() => requests).toBe(1);
        await view.keyboard.press('Enter');
        assert.equal(requests, 1, 'pending QR request is not duplicated');
        release();
        const status = view.getByRole('status').filter({hasText:'Save not confirmed'});
        await expect(status).toBeVisible();
        await expect(status).toContainText('may replace newer changes');
        assert.deepEqual(fixture.readPersisted(), before, 'duplicate fixture stays unchanged');
        await view.unroute('**/api/state');
        const retry = view.getByRole('button', {name:'Retry QR badge save',exact:true});
        const retryBox = await retry.boundingBox();
        assert.ok(retryBox && retryBox.width >= 44 && retryBox.height >= 44, 'retry target is at least 44px');
        const attempts = fixture.persistence.collections.length;
        await retry.click();
        await expect.poll(() => fixture.persistence.collections.length).toBe(attempts + 1);
        await expect(status).toBeVisible();
        assert.deepEqual(fixture.readPersisted(), before);
        const repaired = fixture.readPersisted(); delete repaired.feeds.Other;
        fixture.writePersistedFixture(repaired); // Fixture-only resolution.
        await retry.click();
        await expect.poll(() => fixture.readPersisted().widgets?.qrcode ?? false).toBe(true);
        await expect(status).toHaveCount(0);
        await expect(toggle).toHaveAttribute('aria-checked', 'true');
        await view.route('**/api/state', route => route.request().method() === 'PATCH'
          ? route.fulfill({ json:{ widgets:{ qrcode:true } } }) : route.continue());
        await toggle.click();
        await expect(status).toBeVisible();
        assert.equal(fixture.readPersisted().widgets.qrcode, true, 'an incorrect acknowledgement is not accepted');
        await view.unroute('**/api/state');
        await retry.click();
        await expect.poll(() => fixture.readPersisted().widgets?.qrcode).toBe(false);
        await expect(status).toHaveCount(0);
      } finally {
        closing = true;
        release();
        await view.unroute('**/api/state').catch(() => {});
        if (mode === 'remote') await view.close();
      }
    });
  }
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    let release, closing = false, requests = 0;
    const held = new Promise(resolve => { release = resolve; });
    try {
      await remote.route('**/api/state', async route => {
        if (route.request().method() !== 'PATCH') return route.continue();
        requests++; await held;
        try { await route.continue(); } catch (error) { if (!closing) throw error; }
      });
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', {name:'System',exact:true}).click();
      const toggle = remote.getByRole('switch', {name:'QR & IP Badge',exact:true});
      await toggle.click();
      await expect.poll(() => requests).toBe(1);
      await remote.clock.runFor(15_100);
      await expect(remote.getByRole('status').filter({hasText:'Save not confirmed'})).toBeVisible({timeout:7000});
      await expect(toggle).toHaveAttribute('aria-disabled', 'false');
      assert.equal(requests, 1, 'timeout never automatically retries');
      await expect(remote.getByRole('button', {name:'Retry QR badge save',exact:true})).toBeVisible();
    } finally {
      closing = true; release();
      await remote.unroute('**/api/state').catch(() => {});
      await remote.close();
    }
  });
  console.log('PASS: QR badge duplicate refusal, pending focus, timeout and explicit retry in remote and Dashboard');
}

async function runWidgetSwitchAccessibility(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    const controls = [
      ['Cinematic Clock', 'clock'], ['Indoor Environment', 'indoorEnvironment'],
      ['Live Weather Hub', 'weather'], ['Show weather location', 'weatherLocation'],
      ['QR & IP Badge', 'qrcode'], ['Bokeh Particle Glow', 'particles'],
      ['Dynamic Backlight Aura', 'auraglow'], ['Cinematic Pan & Zoom', 'animations']
    ];
    fixture.state.widgets = { ...fixture.state.widgets, ...Object.fromEntries(controls.map(([, key]) => [key, false])) };
    fixture.state.widgets.weatherLocation = true; // Normalized legacy default is visible.
    const remote = await page.context().newPage(), writes = [];
    remote.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/state') writes.push(request.postDataJSON());
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'System', exact: true }).click();
      const card = remote.locator('.widget-toggle-list').first();
      assert.equal(writes.length, 0, 'opening switchboard makes no setting writes');
      await card.getByRole('switch', {name:'Blue light filter',exact:true}).focus();
      await remote.keyboard.press('Tab');
      await expect(card.getByRole('switch', {name:'Cinematic Clock',exact:true})).toBeFocused();
      for (const [label, key] of controls) {
        const initial = key === 'weatherLocation';
        const toggle = card.getByRole('switch', { name: label, exact: true });
        await expect(toggle).toHaveAttribute('aria-checked', String(initial));
        await toggle.focus(); await remote.keyboard.press('Space');
        await expect(toggle).toHaveAttribute('aria-checked', String(!initial));
        await expect.poll(() => writes.length).toBeGreaterThan(0);
        assert.deepEqual(writes.at(-1), { widgets: { [key]: !initial } });
        await expect(toggle).toBeFocused();
        assert(await toggle.evaluate(el => parseFloat(getComputedStyle(el).outlineWidth) >= 2 && getComputedStyle(el).outlineStyle !== 'none'), 'visible keyboard focus ' + label);
        await remote.keyboard.press('Enter'); await expect(toggle).toHaveAttribute('aria-checked', String(initial));
        assert.deepEqual(writes.at(-1), { widgets: { [key]: initial } });
      }
      assert.equal(writes.length, controls.length * 2, 'one patch per explicit keyboard activation');
      for (const width of [320, 1280]) {
        await remote.setViewportSize({ width, height: 900 });
        for (const [label] of controls) {
          const toggle = card.getByRole('switch', { name: label, exact: true });
          await toggle.evaluate(el => el.scrollIntoView({block:'center'})); const box = await toggle.boundingBox();
          assert(box.width >= 44 && box.height >= 44, '44px target ' + label);
          assert(await toggle.evaluate(el => {
            const r=el.getBoundingClientRect();
            return [[r.left+2,r.top+2],[r.right-2,r.bottom-2]].every(([x,y]) => {
              const hit=document.elementFromPoint(x,y); return hit===el || el.contains(hit);
            });
          }), 'target edges receive pointer events ' + label);
        }
        assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'switchboard fits viewport');
      }
      await remote.setViewportSize({width:320,height:900});
      await remote.addStyleTag({content:'html { font-size:200% !important; }'});
      assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'switchboard fits 200% text');
      const focused=card.getByRole('switch',{name:'Cinematic Clock',exact:true});
      await focused.evaluate(el => el.scrollIntoView({block:'center'})); await focused.focus();
      assert(await focused.evaluate(el => {const r=el.getBoundingClientRect();return r.left>=3 && r.right<=innerWidth-3 && r.top>=3 && r.bottom<=innerHeight-3;}), 'focus outline has viewport clearance');
      await remote.screenshot({path:path.join(captureDirectory,'widget-switches-320-text200-viewport.png')});
      await card.screenshot({path:path.join(captureDirectory,'widget-switches-320-text200.png')});
    } finally { await remote.close(); }
  });
  console.log('PASS: accessible TV widget switches, keyboard patch parity and responsive targets');
}

async function runManualLocationDraftControl(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    Object.assign(fixture.state,{scaleMode:'cover',autoLocation:false,manualLocation:{city:'Fixture',regionName:'Fixture',country:'CA',lat:12,lon:34}});
    const remote=await page.context().newPage();let snapshot=await (await remote.request.get(fixture.url+'/api/state')).json();const writes=[];
    await remote.route('**/api/state',route=>{
      if(route.request().method()!=='PATCH')return route.continue();
      const patch=route.request().postDataJSON();writes.push(patch);snapshot={...snapshot,...patch};return route.fulfill({status:200,json:snapshot});
    });
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'System',exact:true}).click();
      const latitude=remote.getByPlaceholder('e.g. 45.45');await latitude.fill('42.25');
      const fit=remote.getByText('Fit to Screen',{exact:true}).locator('..').locator('..').locator('..').locator('.switch-wrapper');
      await fit.click();await expect.poll(()=>writes.length).toBe(1);assert.deepEqual(writes[0],{scaleMode:'contain'});
      await expect(fit.locator('.switch-slider')).toHaveClass(/checked/); // Response applied, not merely intercepted.
      await expect(latitude).toHaveValue('42.25');
    } finally {await remote.close();}
  });
  console.log('PASS: equivalent settings snapshot preserves manual-location draft');
}

async function runGeneralSwitchAccessibility(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    Object.assign(fixture.state, { scaleMode:'cover', splitPortrait:false, alignTimeOfDay:false, autoLocation:false });
    const remote = await page.context().newPage(), writes = [];
    let simulated = await (await remote.request.get(fixture.url + '/api/state')).json();
    await remote.route('**/api/state', route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const patch = route.request().postDataJSON(); writes.push(patch); simulated = { ...simulated, ...patch };
      return route.fulfill({status:200,json:simulated});
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', {name:'System',exact:true}).click();
      const controls = [
        ['Fit to Screen','scaleMode','contain','cover'],
        ['Split Portrait Display','splitPortrait',true,false],
        ['Align with Time of Day','alignTimeOfDay',true,false],
        ['Auto IP Geolocation','autoLocation',true,false]
      ];
      assert.equal(writes.length,0,'opening settings makes no writes');
      const deliveredBefore=fixture.events.filter(event=>event.event==='patch-state').length;
      const latitude=remote.getByPlaceholder('e.g. 45.45');
      await latitude.fill('42.25');
      await remote.getByRole('switch',{name:'Cinematic Pan & Zoom',exact:true}).focus();
      await remote.keyboard.press('Tab');await expect(remote.getByRole('switch',{name:'Fit to Screen',exact:true})).toBeFocused();
      for (const [label,key,on,off] of controls) {
        const toggle=remote.getByRole('switch',{name:label,exact:true});
        await expect(toggle).toHaveAttribute('aria-checked','false');
        await toggle.focus(); await remote.keyboard.press('Space');
        await expect(toggle).toHaveAttribute('aria-checked','true');
        assert.deepEqual(writes.at(-1),{[key]:on});
        await expect(toggle).toBeFocused();
        assert(await toggle.evaluate(el=>parseFloat(getComputedStyle(el).outlineWidth)>=2 && getComputedStyle(el).outlineStyle!=='none'),'visible focus '+label);
        if(key==='splitPortrait')await expect(remote.getByText('Split Crop/Zoom Balance',{exact:true})).toBeVisible();
        if(key==='alignTimeOfDay')await expect(remote.getByText('Evening/Night Photo Ratio',{exact:true})).toBeVisible();
        if(key==='autoLocation')await expect(latitude).toHaveCount(0);
        await remote.keyboard.press('Enter');await expect(toggle).toHaveAttribute('aria-checked','false');
        assert.deepEqual(writes.at(-1),{[key]:off});
      }
      assert.equal(writes.length,controls.length*2,'one intercepted patch per activation');
      assert.equal(fixture.events.filter(event=>event.event==='patch-state').length,deliveredBefore,'intercepted patches never reach fixture backend');
      await expect(latitude).toHaveValue('42.25');
      fixture.state.manualLocation={...fixture.state.manualLocation,lat:43.75};fixture.broadcastStateSync();
      await expect(latitude).toHaveValue('43.75'); // Real canonical field changes still synchronize.
      for(const width of [320,1280]) {
        await remote.setViewportSize({width,height:900});
        for(const [label] of controls){
          const toggle=remote.getByRole('switch',{name:label,exact:true});await toggle.evaluate(el=>el.scrollIntoView({block:'center'}));const box=await toggle.boundingBox();
          assert(box.width>=44&&box.height>=44,'44px target '+label);
          assert(await toggle.evaluate(el=>{const r=el.getBoundingClientRect();return [[r.left+2,r.top+2],[r.right-2,r.bottom-2]].every(([x,y])=>{const hit=document.elementFromPoint(x,y);return hit===el||el.contains(hit);});}),'target edge hit '+label);
        }
      }
      await remote.setViewportSize({width:320,height:900});await remote.addStyleTag({content:'html {font-size:200% !important;}'});
      for(const [label] of controls){
        const toggle=remote.getByRole('switch',{name:label,exact:true});await toggle.evaluate(el=>el.scrollIntoView({block:'center'}));await toggle.focus();
        assert(await toggle.evaluate(el=>{const row=el.closest('.widget-toggle-item'),r=el.getBoundingClientRect();const point=document.elementFromPoint(r.left+2,r.top+2);return row.scrollWidth<=row.clientWidth+1 && el.closest('.remote-card').scrollWidth<=el.closest('.remote-card').clientWidth+1 && r.left>=3 && r.right<=innerWidth-3 && r.width>=44 && r.height>=44 && (point===el||el.contains(point));}),'200% switch row, focus and hit fit '+label);
      }
      const control=remote.getByRole('switch',{name:'Fit to Screen',exact:true});await control.evaluate(el=>el.scrollIntoView({block:'center'}));await control.focus();
      await remote.screenshot({path:path.join(captureDirectory,'general-switches-320-text200.png')});
    } finally { await remote.close(); }
  });
  console.log('PASS: General settings native switches, conditional panels, drafts and intercepted patch parity');
}

async function runVisionSettingsAccessibility(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.state.alignWeather=false;
    fixture.state.allowOpenAiFallback=true;
    fixture.state.visionConfig={apiUrl:'http://fixture.invalid/v1',model:'old-vl',apiKey:'',fallbackUrl:'',fallbackModel:'',fallbackApiKey:''};
    const remote=await page.context().newPage(), writes=[], consentWrites=[], consentStatuses=[];
    let simulated={...fixture.state}, failModelSave=false;
    await remote.route('**/api/vision/model', route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const patch=route.request().postDataJSON(); writes.push(patch);
      if (failModelSave && patch.field) return route.fulfill({status:500,json:{error:'Save not confirmed'}});
      simulated={...simulated,visionModelRevision:`fixture-receipt-${writes.length}`,visionConfig:{...simulated.visionConfig,[patch.field]:patch.value}};
      return route.fulfill({status:200,json:simulated});
    });
    await remote.route('**/api/vision/fallback-consent', async route => {
      consentWrites.push(route.request().postDataJSON());
      const response=await route.fetch();
      consentStatuses.push(response.status());
      await route.fulfill({response});
    });
    try {
      await remote.goto(fixture.url+'/?mode=remote'); await remote.getByRole('button',{name:'System',exact:true}).click();
      const section=remote.getByRole('region',{name:'Vision API settings'});
      await expect(section).toBeVisible(); assert.equal(writes.length,0,'opening settings does not write');
      await expect(section.getByText('Primary API URL: configured locally')).toBeVisible();
      const fallback=section.getByRole('switch',{name:'Allow Fallback API'});
      await expect(fallback).toHaveAttribute('aria-checked','true');
      await expect(section.locator('#vision-fallback-privacy')).toContainText('Fallback API URL: default (OpenAI)');
      await expect(fallback).toHaveAccessibleDescription('Fallback enabling is unavailable until a trusted consent mechanism is added. If already enabled, turn it off here; photos may otherwise be sent to the fallback provider. Fallback API URL: default (OpenAI).');
      fixture.state.visionConfig.fallbackUrl = 'https://synthetic.invalid/v1';
      fixture.broadcastStateSync();
      await expect(fallback).toHaveAccessibleDescription(/Fallback API URL: configured locally/);
      const unknown = await remote.evaluate(() => window.__state);
      delete unknown.visionConfig.hasFallbackUrl;
      fixture.emitJob('state-sync', unknown);
      await expect(fallback).toHaveAccessibleDescription(/Fallback API URL: status unavailable/);
      fixture.state.visionConfig.fallbackUrl = '';
      fixture.broadcastStateSync();
      await expect(fallback).toHaveAccessibleDescription(/Fallback API URL: default \(OpenAI\)/);
      await expect(section.locator('#vision-fallback-privacy')).toBeVisible();
      await expect(remote.locator('#vision-fallback-privacy')).toHaveCount(1);
      for (const label of ['Model ID','Fallback Model']) {
        const input=section.getByLabel(label,{exact:true}); await expect(input).toBeVisible(); await input.focus();
        assert(await input.evaluate(el=>{const s=getComputedStyle(el),r=el.getBoundingClientRect();return s.outlineStyle!=='none'&&parseFloat(s.outlineWidth)>=2&&r.width>=44&&r.height>=44;}),label+' focus and target');
      }
      await section.getByLabel('Model ID',{exact:true}).fill('new-vl');
      await section.getByLabel('Model ID',{exact:true}).blur();
      await expect.poll(()=>writes.at(-1)?.value).toBe('new-vl');
      assert.equal(writes.at(-1).field,'model'); assert.equal(typeof writes.at(-1).expectedRevision,'string');
      for (const [label, field] of [['Model ID','model'],['Fallback Model','fallbackModel']]) {
        const input=section.getByLabel(label,{exact:true});
        failModelSave=true; await input.fill('retry-fixture'); await input.blur();
        await expect(section.getByRole('alert')).toBeVisible();
        await expect(input).toHaveValue('retry-fixture');
        failModelSave=false; await input.focus(); await input.blur();
        await expect.poll(()=>writes.at(-1)?.value).toBe('retry-fixture');
        await expect(section.getByRole('alert')).toHaveCount(0);
        await expect(input).toHaveValue('');
      }
      await remote.getByRole('switch',{name:'News & weather mood'}).click(); await expect(section).toBeVisible();
      await remote.getByRole('switch',{name:'News & weather mood'}).click(); await expect(section).toBeVisible();
      await remote.setViewportSize({width:320,height:900}); await remote.addStyleTag({content:'html {font-size:200% !important}'});
      for (const label of ['Model ID','Fallback Model']) {
        const input=section.getByLabel(label,{exact:true}); await input.scrollIntoViewIfNeeded();
        assert(await input.evaluate(el=>{const r=el.getBoundingClientRect(),card=el.closest('.remote-card');return r.left>=0&&r.right<=innerWidth&&r.width>=44&&r.height>=44&&card.scrollWidth<=card.clientWidth+1;}),label+' fits');
      }
      await section.screenshot({path:path.join(captureDirectory,'vision-settings-320-text200.png')});
      await fallback.focus(); await remote.keyboard.press('Enter');
      await expect(fallback).toHaveAttribute('aria-checked','false');
      await expect(fallback).toBeDisabled();
      await expect(section.getByLabel('Fallback Model',{exact:true})).toHaveCount(0);
      assert.equal(consentWrites.length,1);
      assert.equal(consentWrites[0].enabled,false);
      assert.equal(typeof consentWrites[0].expectedRevision,'string');
      await expect.poll(()=>consentStatuses[0]).toBe(200);
      assert.equal(fixture.state.allowOpenAiFallback,false);
      assert(!writes.some(value=>Object.hasOwn(value,'allowOpenAiFallback')),'consent remains revision guarded');
      assert(!fixture.events.some(e => e.event === 'patch-state'
        && (Object.hasOwn(e.payload, 'visionConfig') || Object.hasOwn(e.payload, 'allowOpenAiFallback'))),
      'Vision settings do not use generic state-patch writes');
    } finally {await remote.close();}
  });
  console.log('PASS: Vision settings discoverability, keyboard, isolated patch parity and responsive layout');
}

async function runVisionSecretPrivacy(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.state.allowOpenAiFallback=true;
    fixture.state.visionConfig={apiUrl:'http://fixture.invalid/v1',model:'old',apiKey:'SYNTHETIC_PRIMARY_SECRET',fallbackUrl:'http://fallback.invalid/v1',fallbackModel:'old-fallback',fallbackApiKey:'SYNTHETIC_FALLBACK_SECRET'};
    fixture.saveLegacy();fixture.broadcastStateSync();
    const remote=await page.context().newPage(), writes=[];
    remote.on('request', request => { if(request.method()==='PATCH' && request.url().endsWith('/api/vision/model')) writes.push(request.postDataJSON()); });
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'System',exact:true}).click();
      const section=remote.getByRole('region',{name:'Vision API settings'});
      await expect(section.getByText('Primary API URL: configured locally')).toBeVisible();
      await expect(section.getByText('Primary key: configured')).toBeVisible();
      await expect(section.getByText('Fallback key: configured')).toBeVisible();
      await expect(section.getByText(/API URLs and keys can only be changed in local configuration/)).toBeVisible();
      await expect(section.locator('input[type=password]')).toHaveCount(0);
      const consent=section.getByRole('switch',{name:'Allow Fallback API'});
      await expect(consent).toHaveAttribute('aria-checked','true');
      await expect(section.getByText('Fallback API URL: configured locally')).toBeVisible();
      const initialState = await remote.evaluate(() => window.__state);
      assert.equal(initialState.visionConfig.hasModel, true);
      assert.equal(initialState.visionConfig.model, '');
      assert.doesNotMatch(JSON.stringify(initialState), /SYNTHETIC_(PRIMARY|FALLBACK)_SECRET/);
      await section.getByLabel('Model ID',{exact:true}).fill('new-model');
      const savedResponse = remote.waitForResponse(response => response.url().endsWith('/api/vision/model') && response.request().method() === 'PATCH');
      await section.getByLabel('Model ID',{exact:true}).blur();
      const response = await savedResponse;
      assert.equal(response.status(), 200);
      const savedBody = await response.json();
      const savedState = savedBody.state || savedBody;
      assert.equal(savedState.visionConfig.model, '');
      assert.equal(savedState.visionConfig.hasModel, true);
      assert.notEqual(savedState.visionModelRevision, initialState.visionModelRevision);
      assert.doesNotMatch(JSON.stringify(savedBody), /SYNTHETIC_(PRIMARY|FALLBACK)_SECRET/);
      await expect.poll(()=>fixture.state.visionConfig.model).toBe('new-model');
      assert.equal(writes.at(-1).field,'model'); assert.equal(writes.at(-1).value,'new-model'); assert.equal(typeof writes.at(-1).expectedRevision,'string');
      assert.equal(fixture.state.visionConfig.apiKey,'SYNTHETIC_PRIMARY_SECRET');
      assert.equal(fixture.state.visionConfig.fallbackApiKey,'SYNTHETIC_FALLBACK_SECRET');
      await remote.evaluate(() => {
        window.__visionSyncs = [];
        window.__socket.on('state-sync', snapshot => window.__visionSyncs.push(snapshot));
      });
      fixture.state.splitSeed += 1;
      fixture.broadcastStateSync();
      await expect.poll(() => remote.evaluate(() => window.__visionSyncs.at(-1)?.splitSeed)).toBe(fixture.state.splitSeed);
      const socketState = await remote.evaluate(() => window.__visionSyncs.at(-1));
      assert.equal(socketState.visionConfig.model, '');
      assert.equal(socketState.visionConfig.hasModel, true);
      assert.equal(socketState.visionModelRevision, savedState.visionModelRevision);
      assert.doesNotMatch(JSON.stringify(socketState), /SYNTHETIC_(PRIMARY|FALLBACK)_SECRET/);
    } finally {await remote.close();}
  },landscapePhotos(),{actualStateRoute:true});
  console.log('PASS: Vision endpoints and keys are local-only; model edits preserve secrets');
}

async function runVisionModelSaveTimeout(browser) {
  await withFixture(browser, async ({page, fixture}) => {
    fixture.state.allowOpenAiFallback = true;
    const remote = await page.context().newPage(), writes = [];
    let release, hold = true, closing = false;
    const stalled = new Promise(resolve => { release = resolve; });
    await remote.route('**/api/vision/model', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      writes.push(route.request().postDataJSON());
      if (hold) await stalled;
      try { await route.fulfill({ status: 200, json: { ...fixture.state, visionModelRevision: `fixture-receipt-${writes.length}` } }); }
      catch (error) { if (!closing && !hold) throw error; }
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'System', exact: true }).click();
      const section = remote.getByRole('region', { name: 'Vision API settings' });
      for (const [label, field] of [['Model ID', 'model'], ['Fallback Model', 'fallbackModel']]) {
        hold = true;
        const input = section.getByLabel(label, { exact: true }), before = writes.length;
        await input.fill('synthetic-model'); await input.blur();
        await expect.poll(() => writes.length).toBe(before + 1);
        await expect(input).toBeDisabled();
        await remote.clock.runFor(15_100);
        await expect(section.getByRole('alert')).toContainText('Save not confirmed', { timeout: 20_000 });
        await expect(input).toBeEnabled();
        await expect(input).toHaveValue('synthetic-model');
        assert.equal(writes.length, before + 1, 'timeout does not automatically retry');
        hold = false;
        await input.focus(); await input.blur();
        await expect.poll(() => writes.length).toBe(before + 2);
        assert.equal(writes.at(-1).field, field); assert.equal(writes.at(-1).value, 'synthetic-model'); assert.equal(typeof writes.at(-1).expectedRevision, 'string');
        await expect(section.getByRole('alert')).toHaveCount(0);
        await expect(input).toHaveValue('');
      }
    } finally {
      closing = true; release();
      await remote.unroute('**/api/vision/model').catch(() => {});
      await remote.close();
    }
  });
  console.log('PASS: stalled Vision model saves time out and allow explicit retry');
}

async function runVisionModelReceiptOrdering(browser) {
  await withFixture(browser, async ({page, fixture}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.state.visionConfig = { model: '', fallbackModel: '' };
    const remote = await page.context().newPage();
    let release, heldResponse, immediateResponse;
    await remote.route('**/api/vision/model', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      if (immediateResponse) return route.fulfill({ status: 200, json: immediateResponse });
      const response = await route.fetch();
      heldResponse = response;
      await new Promise(resolve => { release = resolve; });
      await route.fulfill({ response });
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'System', exact: true }).click();
      const section = remote.getByRole('region', { name: 'Vision API settings' });
      immediateResponse = await remote.evaluate(() => ({ ...window.__state,
        visionConfig: { ...window.__state.visionConfig, hasModel: true } }));
      fixture.state.visionModelRevision = 'fixture-immediate-revision';
      immediateResponse.visionModelRevision = fixture.state.visionModelRevision;
      const primary = section.getByLabel('Model ID', { exact: true });
      await primary.fill('synthetic-immediate');
      await primary.blur();
      await expect(section.getByText('Model: configured.', { exact: false })).toBeVisible();
      await expect(primary).toHaveValue('');
      immediateResponse = null;
      for (const [label, field, status] of [
        ['Model ID', 'model', 'Model: automatic.'],
        ['Fallback Model', 'fallbackModel', 'Fallback model: default.']
      ]) {
        heldResponse = null;
        const input = section.getByLabel(label, { exact: true });
        await input.fill('synthetic-model');
        await input.blur();
        await expect.poll(() => Boolean(heldResponse)).toBe(true);
        assert.equal(heldResponse.status(), 200);
        fixture.state.visionConfig[field] = '';
        fixture.state.theme = field === 'model' ? 'Cosmic Night' : 'Zen Retreat';
        fixture.state.activePhoto = photo(field === 'model' ? 'b' : 'c');
        fixture.broadcastStateSync();
        await expect.poll(() => remote.evaluate(() => window.__state.activePhoto?.url)).toBe(fixture.state.activePhoto.url);
        await expect(section.getByText(status, { exact: false })).toBeVisible();
        const expectedTheme = fixture.state.theme, expectedPhoto = fixture.state.activePhoto.url;
        release();
        await expect(input).toHaveValue('');
        await expect(input).toBeEnabled();
        assert.equal(await remote.evaluate(() => window.__state.theme), expectedTheme);
        assert.equal(await remote.evaluate(() => window.__state.activePhoto.url), expectedPhoto);
        await expect(section.getByText(status, { exact: false })).toBeVisible();
      }
    } finally {
      release?.();
      await remote.close();
    }
  }, landscapePhotos(), { actualStateRoute: true });
  console.log('PASS: delayed Vision model receipts preserve newer socket observations');
}

async function runGeneralRangeAccessibility(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.state.alignTimeOfDay=true;
    delete fixture.state.splitCropPercent; delete fixture.state.nightPercentage;
    const remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'System',exact:true}).click();
      const split=remote.getByRole('slider',{name:'Split Crop/Zoom Balance',exact:true});
      const night=remote.getByRole('slider',{name:'Evening/Night Photo Ratio',exact:true});
      await expect(split).toBeVisible();await expect(night).toBeVisible();
      await expect(split).toHaveValue('50');await expect(night).toHaveValue('50');
      await remote.getByRole('switch',{name:'Split Portrait Display',exact:true}).focus();await remote.keyboard.press('Tab');await expect(split).toBeFocused();
      await remote.getByRole('switch',{name:'Align with Time of Day',exact:true}).focus();await remote.keyboard.press('Tab');await expect(night).toBeFocused();
      await expect(split).toHaveAttribute('min','0');await expect(split).toHaveAttribute('max','100');
      await expect(night).toHaveAttribute('min','0');await expect(night).toHaveAttribute('max','100');await expect(night).toHaveAttribute('step','5');
      const cropSave=remote.getByRole('button',{name:'Save crop/zoom balance',exact:true});
      const commitCrop=async value=>{
        await expect(split).toHaveValue(String(value));await cropSave.click();
        await expect.poll(()=>fixture.state.splitCropPercent).toBe(value);
        await expect(remote.getByText('Saving display setting…',{exact:true})).toHaveCount(0);
      };
      await split.focus();await remote.keyboard.press('ArrowRight');await commitCrop(51);
      await night.focus();await remote.keyboard.press('ArrowRight');await expect.poll(()=>fixture.state.nightPercentage).toBe(55);
      assert.deepEqual(fixture.events.filter(e=>e.event==='patch-state').slice(-2).map(e=>e.payload),[{splitCropPercent:51},{nightPercentage:55}]);
      await split.focus();await remote.keyboard.press('ArrowLeft');await commitCrop(50);
      await night.focus();await remote.keyboard.press('ArrowLeft');await expect.poll(()=>fixture.state.nightPercentage).toBe(50);
      assert.deepEqual(fixture.events.filter(e=>e.event==='patch-state').slice(-2).map(e=>e.payload),[{splitCropPercent:50},{nightPercentage:50}]);
      await split.focus();await remote.keyboard.press('Home');await commitCrop(0);
      await split.focus();await remote.keyboard.press('End');await commitCrop(100);
      await night.focus();await remote.keyboard.press('Home');await expect.poll(()=>fixture.state.nightPercentage).toBe(0);
      await night.focus();await remote.keyboard.press('End');await expect.poll(()=>fixture.state.nightPercentage).toBe(100);
      for(const [slider,field] of [[split,'splitCropPercent'],[night,'nightPercentage']]){
        const box=await slider.boundingBox();await slider.click({position:{x:Math.max(2,box.width*0.15),y:box.height/2}});
        if(field==='splitCropPercent') await commitCrop(Number(await slider.inputValue()));
        await expect.poll(()=>fixture.state[field]).toBeLessThan(100);
        assert.deepEqual(fixture.events.filter(e=>e.event==='patch-state').at(-1).payload,{[field]:fixture.state[field]});
      }
      assert.deepEqual(fixture.events.filter(e=>e.event==='patch-state').slice(-6,-2).map(e=>e.payload),[{splitCropPercent:0},{splitCropPercent:100},{nightPercentage:0},{nightPercentage:100}]);
      for(const width of [320,1280]){await remote.setViewportSize({width,height:900});for(const slider of [split,night]){const box=await slider.boundingBox();assert(box.width>=44&&box.height>=44);}}
      await remote.setViewportSize({width:320,height:900});await remote.addStyleTag({content:'html {font-size:200% !important}'});await remote.keyboard.press('Tab');
      for(const slider of [split,night]){await slider.focus();const g=await slider.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el),card=el.closest('.remote-card');return {left:r.left,right:r.right,width:r.width,height:r.height,outline:s.outlineStyle,scroll:card.scrollWidth,client:card.clientWidth};});assert(g.left>=0&&g.right<=320&&g.width>=44&&g.height>=44&&g.outline!=='none'&&g.scroll<=g.client+1,JSON.stringify(g));}
      for(const heading of await remote.locator('.settings-range-heading').all()){
        const g=await heading.evaluate(el=>{const a=el.children[0].getBoundingClientRect(),b=el.children[1].getBoundingClientRect();return {scroll:el.scrollWidth,client:el.clientWidth,aRight:a.right,aBottom:a.bottom,bLeft:b.left,bTop:b.top};});
        assert(g.scroll<=g.client+1&&(g.aRight<=g.bLeft+1||g.aBottom<=g.bTop+1),`range heading fits: ${JSON.stringify(g)}`);
      }
      await split.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));await split.locator('xpath=../..').screenshot({path:path.join(captureDirectory,'general-split-200.png')});
      await night.scrollIntoViewIfNeeded();await remote.screenshot({path:path.join(captureDirectory,'general-range-200.png')});
      await remote.getByRole('switch',{name:'Split Portrait Display',exact:true}).click();await expect(split).toHaveCount(0);
      await remote.getByRole('switch',{name:'Align with Time of Day',exact:true}).click();await expect(night).toHaveCount(0);
      await remote.getByRole('switch',{name:'Split Portrait Display',exact:true}).click();await expect(split).toBeVisible();await expect(split).toHaveValue(String(fixture.state.splitCropPercent));
      await remote.getByRole('switch',{name:'Align with Time of Day',exact:true}).click();await expect(night).toBeVisible();await expect(night).toHaveValue(String(fixture.state.nightPercentage));
    } finally {await remote.close();}
  });
  console.log('PASS: General range controls preserve exact bounds, actions and conditional visibility');
}

async function runDeckPhotoControlAccessibility(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    const remote=await page.context().newPage(), patches=[];
    remote.on('request', request => { if (new URL(request.url()).pathname==='/api/photos' && request.method()==='PATCH') patches.push(request.postDataJSON()); });
    try {
      await remote.goto(fixture.url+'/?mode=remote'); await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const deck=remote.locator('.image-feeds-rating'), preview=deck.locator('.image-feeds-rating-preview');
      await expect(preview).toContainText('p1'); await deck.getByRole('button',{name:'Next',exact:true}).click(); await expect(preview).toContainText('p2');
      const selected=fixture.state.photosList.find(photo=>photo.title==='p2').url, other=fixture.state.photosList.find(photo=>photo.title==='p1').url;
      const crop=deck.getByRole('slider',{name:'Photo crop/zoom (Rating Deck)',exact:true}); await expect(crop).toBeVisible();
      await crop.focus();await remote.keyboard.press('ArrowLeft');const value=Number(await crop.inputValue());await remote.clock.runFor(40);
      await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===selected).cropPercent).toBe(value);
      assert(patches.some(p=>p.url===selected&&p.cropPercent===value&&!Object.hasOwn(p,'expectedSelection')),
        'Rating Deck edits an observed off-screen photo without a TV-selection guard');
      const pairing=deck.getByRole('switch',{name:'Allow Side-by-Side Pairing (Rating Deck)',exact:true});await expect(pairing).toHaveAttribute('aria-checked','true');
      await pairing.focus();await remote.keyboard.press('Space');await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===selected).preventPairing).toBe(true);await expect(pairing).toHaveAttribute('aria-checked','false');
      await pairing.focus();await remote.keyboard.press('Enter');await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===selected).preventPairing).toBe(false);await expect(pairing).toHaveAttribute('aria-checked','true');
      await pairing.click();await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===selected).preventPairing).toBe(true);await expect(pairing).toHaveAttribute('aria-checked','false');
      await pairing.click();await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===selected).preventPairing).toBe(false);await expect(pairing).toHaveAttribute('aria-checked','true');
      assert.notEqual(fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===other).preventPairing,true);
      const clean=fixture.readPersisted(), duplicate=structuredClone(clean);
      duplicate.feeds.Other=[{...duplicate.feeds.Fixture[0]}];fixture.writePersistedFixture(duplicate);
      await pairing.click();
      const retry=remote.getByRole('button',{name:'Retry photo pairing save',exact:true});
      await expect(retry).toBeVisible();
      fixture.holdBroadcastSync(true);await fixture.select('p3');
      const pending=remote.getByRole('status').filter({hasText:'Waiting for the current photo update'});
      await expect(pending).toBeVisible();await expect(retry).toBeEnabled();
      fixture.writePersistedFixture(clean);await retry.click();
      await expect(retry).toHaveCount(0);
      await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(photo=>photo.url===selected).preventPairing).toBe(true);
      fixture.holdBroadcastSync(false);fixture.broadcastStateSync();await expect(pending).toHaveCount(0);
      for(const width of [320,1280]){await remote.setViewportSize({width,height:900});for(const control of [crop,pairing]){const box=await control.boundingBox();assert(box.width>=44&&box.height>=44);}}
      await remote.setViewportSize({width:320,height:900});const initialText=await deck.locator('.deck-crop-heading').evaluate(el=>parseFloat(getComputedStyle(el).fontSize));
      await remote.addStyleTag({content:'html {font-size:200% !important}'});
      await expect.poll(()=>deck.locator('.deck-crop-heading').evaluate(el=>parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(initialText*1.9);await remote.keyboard.press('Tab');
      for(const control of [crop,pairing]){await control.focus();const g=await control.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {left:r.left,right:r.right,width:r.width,height:r.height,outline:s.outlineStyle};});assert(g.left>=0&&g.right<=320&&g.width>=44&&g.height>=44&&g.outline!=='none',JSON.stringify(g));}
      for(const selector of ['.deck-photo-navigation','.deck-crop-heading','.deck-pairing-row']) assert(await deck.locator(selector).evaluate(el=>el.scrollWidth<=el.clientWidth+1), `${selector} fits`);
      const row=await pairing.evaluate(el=>{const parent=el.parentElement,label=parent.firstElementChild.getBoundingClientRect(),button=el.getBoundingClientRect();return {labelRight:label.right,buttonLeft:button.left,labelBottom:label.bottom,buttonTop:button.top};});
      assert(row.labelRight<=row.buttonLeft+1||row.labelBottom<=row.buttonTop+1, 'pairing text does not overlap switch');
      const nav=deck.locator('.deck-photo-navigation button');await expect(nav).toHaveCount(3);
      for(const button of await nav.all()) assert(await button.evaluate(el=>{const b=el.getBoundingClientRect();const nodes=[...el.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE&&n.textContent.trim());return b.width>=44&&b.height>=44&&el.scrollWidth<=el.clientWidth+1&&nodes.every(n=>{const r=document.createRange();r.selectNodeContents(n);return [...r.getClientRects()].every(x=>x.left>=b.left-1&&x.right<=b.right+1);});}), 'deck navigation label fits');
      await remote.screenshot({path:path.join(captureDirectory,'deck-photo-200.png')});
    } finally {fixture.holdBroadcastSync(false);await remote.close();}
  },portraitPhotos().filter(photo=>!photo.url.includes('broken')), {strictPhotoEdits:true, actualStateRoute:true});
  console.log('PASS: Rating Deck crop and pairing are keyboard accessible and affect selected fixture photo');
}

async function runMoodChoiceAccessibility(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    const remote = await page.context().newPage();
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const disclosure = remote.locator('summary').filter({hasText:'TV Mood Aesthetics'});
      await disclosure.focus(); await remote.keyboard.press('Enter');
      const names = ['Zen Retreat','Cosmic Night','Art Museum','Cyberpunk Rain'];
      const buttons = names.map(name => remote.getByRole('button',{name,exact:true}));
      await remote.keyboard.press('Tab'); await expect(buttons[0]).toBeFocused();
      for (const [i, button] of buttons.entries()) await expect(button).toHaveAttribute('aria-pressed', String(i === 0));
      for (let i = 1; i < buttons.length; i++) {
        await remote.keyboard.press('Tab'); await expect(buttons[i]).toBeFocused();
        await remote.keyboard.press(i % 2 ? 'Enter' : 'Space');
        await expect.poll(() => fixture.state.theme).toBe(names[i]);
        await expect(disclosure).toContainText(names[i]);
        for (const [j, button] of buttons.entries()) await expect(button).toHaveAttribute('aria-pressed', String(i === j));
      }
      assert.deepEqual(fixture.events.filter(e=>e.event==='patch-state').map(e=>e.payload), names.slice(1).map(theme=>({theme})));
      fixture.state.theme=''; fixture.broadcastStateSync();
      await expect(disclosure).toContainText('Zen Retreat'); await expect(buttons[0]).toHaveAttribute('aria-pressed','true');
      fixture.state.theme='Unknown Fixture Theme'; fixture.broadcastStateSync();
      await expect(disclosure).toContainText('Unknown Fixture Theme');
      for (const button of buttons) await expect(button).toHaveAttribute('aria-pressed','false');

      for (const width of [320,375,540,541,1280]) {
        await remote.setViewportSize({width,height:900});
        for (const button of buttons) { const box = await button.boundingBox(); assert(box.width>=44 && box.height>=44); }
      }
      await remote.setViewportSize({width:320,height:900});
      const initial = await buttons[0].evaluate(el=>parseFloat(getComputedStyle(el).fontSize));
      await remote.addStyleTag({content:'html {font-size:200% !important}'});
      await expect.poll(()=>buttons[0].evaluate(el=>parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(initial*1.9);
      const grid = remote.locator('.theme-selector-grid');
      assert.equal(await grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 1, 'mood choices use one column when text is enlarged');
      assert(await disclosure.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'mood disclosure text fits');
      await remote.keyboard.press('Tab');
      for (const button of buttons) {
        await button.focus();
        const g=await button.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {left:r.left,right:r.right,width:r.width,height:r.height,scroll:el.scrollWidth,client:el.clientWidth,outline:s.outlineStyle};});
        assert(g.left>=0 && g.right<=320 && g.width>=44 && g.height>=44 && g.scroll<=g.client+1 && g.outline!=='none',JSON.stringify(g));
      }
      const manualButtons = remote.locator('.manual-controls-row button');
      await expect(manualButtons).toHaveCount(3);
      for (const button of await manualButtons.all()) {
        const fits = await button.evaluate(el => {
          const box=el.getBoundingClientRect();
          const ranges=[...el.childNodes].filter(node=>node.nodeType===Node.TEXT_NODE && node.textContent.trim()).flatMap(node=>{const range=document.createRange();range.selectNodeContents(node);return [...range.getClientRects()];});
          return box.left>=0 && box.right<=innerWidth && box.width>=44 && box.height>=44 && el.scrollWidth<=el.clientWidth+1 && ranges.every(rect=>rect.left>=box.left-1 && rect.right<=box.right+1);
        });
        assert(fits, 'manual control text remains inside its target at enlarged text');
      }
      await remote.screenshot({path:path.join(captureDirectory,'mood-200.png')});
    } finally { await remote.close(); }
  });
  console.log('PASS: mood choices expose selection, keyboard and fixture theme actions');
}

async function runDirectPhotoControlAccessibility(browser) {
  await withFixture(browser, async ({page, fixture}) => {
    const remote = await page.context().newPage(), patches = [];
    remote.on('request', request => {
      if (new URL(request.url()).pathname === '/api/photos' && request.method() === 'PATCH') patches.push(request.postDataJSON());
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const left = fixture.state.activePhoto.url, right = fixture.state.activeSecondPhoto.url;
      const leftRange = remote.getByRole('slider', {name:'Photo crop/zoom (Left Photo)', exact:true});
      await expect(leftRange).toBeVisible();
      await leftRange.focus(); await remote.keyboard.press('ArrowLeft'); const leftValue = Number(await leftRange.inputValue()); await remote.clock.runFor(40);
      await expect.poll(() => fixture.readPersisted().feeds.Fixture.find(photo => photo.url === left).cropPercent).toBe(leftValue);
      assert(patches.some(p => p.url === left && p.cropPercent === leftValue));
      await remote.getByRole('button', {name:'Select right photo', exact:true}).press('Enter');
      const rightRange = remote.getByRole('slider', {name:'Photo crop/zoom (Right Photo)', exact:true});
      await expect(rightRange).toBeVisible(); await rightRange.focus(); await remote.keyboard.press('ArrowLeft'); const rightValue = Number(await rightRange.inputValue()); await remote.clock.runFor(40);
      await expect.poll(() => fixture.readPersisted().feeds.Fixture.find(photo => photo.url === right).cropPercent).toBe(rightValue);
      assert(patches.some(p => p.url === right && p.cropPercent === rightValue));
      const pairing = remote.getByRole('switch', {name:'Allow Side-by-Side Pairing (Right Photo)', exact:true});
      await expect(pairing).toHaveAttribute('aria-checked', 'true');
      for (const width of [320, 1280]) {
        await remote.setViewportSize({width, height:900});
        for (const control of [pairing, rightRange]) { const box = await control.boundingBox(); assert(box.width >= 44 && box.height >= 44); }
      }
      await remote.setViewportSize({width:320, height:900}); await remote.addStyleTag({content:'html {font-size:200% !important}'});
      for (const control of [pairing, rightRange]) {
        await control.focus(); const geometry = await control.evaluate(el => {const r=el.getBoundingClientRect(), s=getComputedStyle(el);return {left:r.left,right:r.right,width:r.width,height:r.height,outline:s.outlineStyle};});
        assert(geometry.left >= 0 && geometry.right <= 320 && geometry.width >= 44 && geometry.height >= 44 && geometry.outline !== 'none', JSON.stringify(geometry));
      }
      const rowGeometry = await pairing.evaluate(el => {
        const row=el.parentElement, label=row.firstElementChild.getBoundingClientRect(), button=el.getBoundingClientRect();
        return {scroll:row.scrollWidth, client:row.clientWidth, labelRight:label.right, buttonLeft:button.left, labelBottom:label.bottom, buttonTop:button.top};
      });
      assert(rowGeometry.scroll <= rowGeometry.client + 1 && (rowGeometry.labelRight <= rowGeometry.buttonLeft + 1 || rowGeometry.labelBottom <= rowGeometry.buttonTop + 1), `pairing row fits without overlap: ${JSON.stringify(rowGeometry)}`);
      await remote.screenshot({path:path.join(captureDirectory,'direct-photo-200.png')});
      await pairing.focus(); await remote.keyboard.press('Space');
      await expect.poll(() => fixture.readPersisted().feeds.Fixture.find(photo => photo.url === right).preventPairing).toBe(true);
      assert(patches.some(p => p.url === right && p.preventPairing === true), 'pairing acts on selected photo');
      assert.notEqual(fixture.readPersisted().feeds.Fixture.find(photo => photo.url === left).preventPairing, true);
      const after = remote.getByRole('switch', {name:/^Allow Side-by-Side Pairing/});
      await expect(after).toHaveAttribute('aria-checked', 'false');
      await after.focus(); await remote.keyboard.press('Enter');
      await expect.poll(() => fixture.readPersisted().feeds.Fixture.find(photo => photo.url === right).preventPairing).toBe(false);
      await expect(remote.getByRole('switch', {name:/^Allow Side-by-Side Pairing/})).toHaveAttribute('aria-checked', 'true');
    } finally { await remote.close(); }
  }, portraitPhotos().filter(photo => !photo.url.includes('broken')), { actualStateRoute: true });
  await withFixture(browser, async ({page, fixture}) => {
    const remote = await page.context().newPage();
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const left = fixture.state.activePhoto.url, right = fixture.state.activeSecondPhoto.url;
      const pairing = remote.getByRole('switch', {name:'Allow Side-by-Side Pairing (Left Photo)', exact:true});
      await pairing.focus(); await remote.keyboard.press('Enter');
      await expect.poll(() => fixture.readPersisted().feeds.Fixture.find(photo => photo.url === left).preventPairing).toBe(true);
      assert.notEqual(fixture.readPersisted().feeds.Fixture.find(photo => photo.url === right).preventPairing, true);
    } finally { await remote.close(); }
  }, portraitPhotos().filter(photo => !photo.url.includes('broken')), { actualStateRoute: true });
  await withFixture(browser, async ({page, fixture}) => {
    const remote = await page.context().newPage();
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await expect.poll(() => remote.evaluate(() => window.__state?.activePhoto?.url)).toBe('/fixtures/a.svg');
      const socketId = await remote.evaluate(() => {
        window.__syncRequests = 0; window.__remoteReconnects = 0; window.__hints = 0;
        window.__socket.onAnyOutgoing(event => { if (event === 'request-state-sync') window.__syncRequests++; });
        window.__socket.on('connect', () => { window.__remoteReconnects++; });
        window.__socket.on('photo-update', () => { window.__hints++; });
        return window.__socket.id;
      });
      await fixture.select('b');
      await expect.poll(() => remote.evaluate(() => window.__state?.slideshowRevision)).toBe(fixture.state.slideshowRevision);
      await remote.clock.runFor(1200);
      assert.equal(await remote.evaluate(() => window.__syncRequests), 0, 'normal sync needs no recovery request');
      const priorRevision = await remote.evaluate(() => window.__state.slideshowRevision);
      const priorHints = await remote.evaluate(() => window.__hints);
      fixture.holdBroadcastSync(true); await fixture.select('c');
      await expect.poll(() => remote.evaluate(() => window.__hints)).toBeGreaterThan(priorHints);
      await expect.poll(() => remote.evaluate(() => window.__state?.activePhoto?.url)).toBe('/fixtures/c.svg');
      assert.equal(await remote.evaluate(() => window.__state.slideshowRevision), priorRevision,
        'the delivered photo hint is not a full snapshot');
      const pending = remote.getByRole('status').filter({ hasText: 'Waiting for the current photo update' });
      await expect(pending).toBeVisible();
      await expect(remote.getByRole('button', {name:/Set rating 7 for/})).toBeDisabled();
      await remote.clock.runFor(1100);
      await expect.poll(() => remote.evaluate(() => window.__state?.slideshowRevision)).toBe(fixture.state.slideshowRevision);
      await expect(pending).toHaveCount(0);
      await expect(remote.getByRole('button', {name:/Set rating 7 for/})).toBeEnabled();
      assert.equal(await remote.evaluate(() => window.__socket.id), socketId, 'recovery preserves the socket');
      assert.equal(await remote.evaluate(() => window.__remoteReconnects), 0);
      assert.equal(await remote.evaluate(() => window.__syncRequests), 1, 'one targeted request recovers the view');
      await remote.clock.runFor(5000);
      assert.equal(await remote.evaluate(() => window.__syncRequests), 1, 'successful recovery does not poll');
    } finally { fixture.holdBroadcastSync(false); await remote.close(); }
  }, landscapePhotos().filter(photo => !photo.url.includes('broken')), { observeActivePhoto: true });
  await withFixture(browser, async ({page, fixture}) => {
    const remote = await page.context().newPage();
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      await expect.poll(() => remote.evaluate(() => window.__state?.activePhoto?.url)).toBe('/fixtures/a.svg');
      const theme = await remote.evaluate(() => {
        window.__syncRequests = 0; window.__incomplete = 0;
        window.__socket.onAnyOutgoing(event => { if (event === 'request-state-sync') window.__syncRequests++; });
        window.__socket.on('state-sync', value => { if (!value?.currentFrame) window.__incomplete++; });
        return window.__state.theme;
      });
      fixture.holdBroadcastSync(true); fixture.holdTargetedSync(true); await fixture.select('b');
      const pending = remote.getByRole('status').filter({ hasText: 'Waiting for the current photo update' });
      await expect(pending).toBeVisible();
      fixture.holdBroadcastSync(false);
      fixture.emitJob('state-sync', {allowOpenAiFallback:false, fallbackConsentRevision:fixture.state.fallbackConsentRevision,
        photosList:fixture.state.photosList, slideshowRevision:fixture.state.slideshowRevision});
      await expect.poll(() => remote.evaluate(() => window.__incomplete)).toBe(1);
      await remote.getByRole('button', {name:'System', exact:true}).click();
      await expect(remote.getByRole('switch', {name:'Allow Fallback API', exact:true})).toBeDisabled();
      await remote.getByRole('button', {name:'Direct Control', exact:true}).click();
      await expect(pending).toBeVisible();
      await expect(remote.getByRole('button', {name:/Set rating 7 for/})).toBeDisabled();
      assert.equal(await remote.evaluate(() => window.__state.theme), theme, 'a frame-less reply cannot replace the view');
      await remote.clock.runFor(1100);
      await expect.poll(() => remote.evaluate(() => window.__syncRequests)).toBe(1);
      await remote.clock.runFor(5000);
      assert.equal(await remote.evaluate(() => window.__syncRequests), 1, 'a missing reply is not retried forever');
      await expect(pending).toBeVisible();
      fixture.holdTargetedSync(false); fixture.broadcastStateSync();
      await expect(pending).toHaveCount(0);
      await expect(remote.getByRole('button', {name:/Set rating 7 for/})).toBeEnabled();
    } finally { fixture.holdBroadcastSync(false); fixture.holdTargetedSync(false); await remote.close(); }
  }, landscapePhotos().filter(photo => !photo.url.includes('broken')), { observeActivePhoto: true });
  console.log('PASS: Direct photo controls and Remote lost-snapshot recovery');
}

async function runAdminNavigationAccessibility(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    const remote = await page.context().newPage();
    let writes = 0;
    await remote.route('**/api/**', route => {
      if (['GET', 'HEAD'].includes(route.request().method())) return route.continue();
      writes += 1;
      return route.abort();
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote');
      const labels = ['Direct Control', 'Image Feeds', 'System'];
      const buttons = labels.map(name => remote.getByRole('button', { name, exact: true }));
      const assertSelection = async index => {
        for (const [i, button] of buttons.entries()) await expect(button).toHaveAttribute('aria-pressed', String(i === index));
      };
      const assertPanel = async index => {
        const panels = [remote.getByText('TV Gesture Controller', {exact:true}), remote.locator('.image-feeds-page'), remote.getByRole('combobox', {name:'Unrated playback weight', exact:true})];
        for (const [i, panel] of panels.entries()) {
          if (i === index) await expect(panel).toBeVisible(); else await expect(panel).toHaveCount(0);
        }
      };
      await assertSelection(0); await assertPanel(0);
      await buttons[0].focus(); await remote.keyboard.press('Tab'); await expect(buttons[1]).toBeFocused();
      await remote.keyboard.press('Enter'); await assertSelection(1); await assertPanel(1); await expect(buttons[1]).toBeFocused();
      await remote.keyboard.press('Tab'); await expect(buttons[2]).toBeFocused();
      await remote.keyboard.press('Space'); await assertSelection(2); await assertPanel(2); await expect(buttons[2]).toBeFocused();
      await buttons[0].click(); await assertSelection(0); await assertPanel(0);
      for (const width of [320, 1280]) {
        await remote.setViewportSize({ width, height: 850 });
        for (const button of buttons) {
          const box = await button.boundingBox();
          assert.ok(box && box.width >= 44 && box.height >= 44, `navigation target remains usable at ${width}: ${JSON.stringify(box)}`);
        }
      }
      await remote.setViewportSize({ width: 320, height: 900 });
      const initialFont = await buttons[0].evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      await remote.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await expect.poll(() => buttons[0].evaluate(el => parseFloat(getComputedStyle(el).fontSize)),
        { message: 'navigation text actually enlarges' }).toBeGreaterThan(initialFont * 1.9);
      await remote.keyboard.press('Tab');
      for (const button of buttons) {
        await button.focus();
        const observed = await button.evaluate(el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return {left:r.left, right:r.right, width:r.width, height:r.height, viewport:innerWidth, outline:s.outlineStyle, outlineWidth:s.outlineWidth, scroll:el.scrollWidth, client:el.clientWidth}; });
        assert.ok(observed.left >= 0 && observed.right <= observed.viewport && observed.width >= 44 && observed.height >= 44 && observed.outline !== 'none' && parseFloat(observed.outlineWidth) > 0 && observed.scroll <= observed.client + 1, `navigation focus and target at enlarged text: ${JSON.stringify(observed)}`);
      }
      await remote.screenshot({path:path.join(captureDirectory, 'admin-nav-200.png')});
      assert.equal(writes, 0, 'navigation sends no non-read API requests');
    } finally { await remote.close(); }
  });
  console.log('PASS: admin navigation exposes current selection and keyboard transitions');
}

async function runManualLocationAccessibility(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    Object.assign(fixture.state,{autoLocation:false,manualLocation:{city:'Fixture',regionName:'Fixture',country:'CA',lat:12,lon:34}});
    const remote=await page.context().newPage(), writes=[], dialogs=[];
    let snapshot=await (await remote.request.get(fixture.url+'/api/state')).json();
    await remote.route('**/api/state',route=>{
      if(route.request().method()!=='PATCH')return route.continue();
      const patch=route.request().postDataJSON();writes.push(patch);snapshot={...snapshot,...patch};return route.fulfill({status:200,json:snapshot});
    });
    remote.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.accept();});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'System',exact:true}).click();
      const labels=['LATITUDE','LONGITUDE','CITY NAME','PROVINCE / STATE','COUNTRY'];
      const fields=labels.map(label=>remote.getByLabel(label,{exact:true}));
      for(const field of fields)await expect(field).toHaveCount(1);
      await expect(fields[0]).toHaveAccessibleDescription(/-90.*90/);await expect(fields[1]).toHaveAccessibleDescription(/-180.*180/);
      await remote.getByRole('switch',{name:'Auto IP Geolocation',exact:true}).focus();await remote.keyboard.press('Tab');await expect(fields[0]).toBeFocused();
      assert(await fields[0].evaluate(el=>parseFloat(getComputedStyle(el).outlineWidth)>=2 && getComputedStyle(el).outlineStyle!=='none'),'visible keyboard focus');
      for(const field of fields.slice(1)){await remote.keyboard.press('Tab');await expect(field).toBeFocused();}
      const button=remote.getByRole('button',{name:'Update Coordinates & Refresh Weather',exact:true});
      await remote.keyboard.press('Tab');await expect(button).toBeFocused();
      const saveBox=await button.boundingBox();assert(saveBox.width>=44&&saveBox.height>=44,'44px save target');
      await fields[0].fill('-91');await button.click();await expect.poll(()=>dialogs.length).toBe(1);assert.equal(writes.length,0);
      await fields[0].fill('42.25');await fields[1].fill('181');await button.click();await expect.poll(()=>dialogs.length).toBe(2);assert.equal(writes.length,0);
      await fields[1].fill('-72.5');await fields[2].fill('   ');await button.click();await expect.poll(()=>dialogs.length).toBe(3);assert.equal(writes.length,0);
      await fields[2].fill(' Sample City ');await fields[3].fill(' Sample Region ');await fields[4].fill(' CA ');
      for(const width of [320,1280]){
        await remote.setViewportSize({width,height:900});
        for(const field of fields){await field.evaluate(el=>el.scrollIntoView({block:'center'}));const box=await field.boundingBox();assert(box.width>=44&&box.height>=44,'44px input');assert(await field.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth && el.scrollWidth<=el.clientWidth+1;}),'input fits viewport');}
      }
      await remote.setViewportSize({width:320,height:900});await remote.addStyleTag({content:'html {font-size:200% !important;}'});
      for(const field of fields){await field.evaluate(el=>el.scrollIntoView({block:'center'}));assert(await field.evaluate(el=>{const card=el.closest('.remote-card'),r=el.getBoundingClientRect();return card.scrollWidth<=card.clientWidth+1&&r.left>=0&&r.right<=innerWidth;}),'200% form reflows');}
      await fields[0].focus();await remote.screenshot({path:path.join(captureDirectory,'manual-location-320-text200.png')});
      const before=fixture.events.filter(event=>event.event==='patch-state').length;
      await button.click();await expect.poll(()=>writes.length).toBe(1);
      assert.deepEqual(writes[0],{manualLocation:{lat:42.25,lon:-72.5,city:'Sample City',regionName:'Sample Region',country:'CA'}});
      assert.equal(fixture.events.filter(event=>event.event==='patch-state').length,before,'synthetic patch never reaches fixture backend');
    } finally {await remote.close();}
  });
  console.log('PASS: manual location labels, focus, responsive layout and intercepted validation');
}

async function runNewsMoodSettings(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.state.newsSentiment = { status: 'unobserved', score: 0, label: 'Overcast / Calm', weatherMatch: 'Cloudy', headlinesCount: 0 };
    fixture.state.physicalWeather = { temp: 15, condition: 'Cloudy / Overcast', weatherMatch: 'Cloudy' };
    const remote = await page.context().newPage(), writes = [];
    remote.on('request', request => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/state') writes.push(request.postDataJSON());
    });
    try {
      await remote.goto(fixture.url + '/?mode=remote'); await remote.getByRole('button', { name: 'System', exact: true }).click();
      const toggle = remote.getByRole('switch', { name: 'News & weather mood', exact: true });
      await expect(toggle).toHaveAttribute('aria-checked', 'false'); await toggle.focus(); await remote.keyboard.press('Space');
      const panel = remote.getByRole('region', { name: 'Mood signal status', exact: true });
      await expect(panel).toBeVisible(); await expect(toggle).toHaveAttribute('aria-checked', 'true');
      assert.equal(fixture.state.alignWeather, true); assert.equal(fixture.readPersisted().alignWeather, undefined, 'Existing codec omission retained'); assert.deepEqual(writes.at(-1), { alignWeather: true });
      await expect(panel.getByRole('status')).toHaveText('No usable headline observation yet.');
      await expect(panel).not.toContainText('Overcast / Calm'); await expect(panel.locator('time')).toHaveCount(0);
      await expect(panel).toContainText('Canadian English Google News edition'); await expect(panel).toContainText('outside Canada');
      await expect(remote.getByText('Global News Sentiment', { exact: true })).toHaveCount(0);
      const metrics = [];
      for (const width of [320, 1280]) {
        await remote.setViewportSize({ width, height: 900 }); await toggle.scrollIntoViewIfNeeded();
        const g = await panel.evaluate(el => ({ viewport: innerWidth, width: el.clientWidth, scroll: el.scrollWidth }));
        const box = await toggle.boundingBox(); assert(g.scroll <= g.width + 1); assert(box.width >= 44 && box.height >= 44); metrics.push({ ...g, target: box });
        await panel.screenshot({ path: path.join(captureDirectory, `news-cold-${width}.png`) });
      }
      fixture.state.newsSentiment = { ...fixture.state.newsSentiment, status: 'unavailable' }; fixture.broadcastStateSync();
      await expect(panel.getByRole('status')).toContainText('unavailable; no usable'); await expect(panel.locator('time')).toHaveCount(0);
      const observedAt = '2026-11-29T12:34:00.000Z';
      fixture.state.newsSentiment = { status: 'ready', score: 0, label: 'Overcast / Calm', weatherMatch: 'Cloudy', headlinesCount: 2, observedAt }; fixture.broadcastStateSync();
      await expect(panel.getByRole('status')).toHaveText('Usable headline result.'); await expect(panel).toContainText('score 0 · 2 usable headlines');
      await expect(panel.locator('time')).toHaveAttribute('datetime', observedAt); await expect(panel).toContainText('not headline publication time');
      fixture.state.newsSentiment = { ...fixture.state.newsSentiment, status: 'unavailable' }; fixture.broadcastStateSync();
      await expect(panel.getByRole('status')).toContainText('retaining the previous usable result');
      await expect(panel).toContainText('score 0 · 2 usable headlines'); await expect(panel.locator('time')).toHaveAttribute('datetime', observedAt);
      await panel.screenshot({ path: path.join(captureDirectory, 'news-retained.png') });
      fixture.state.newsSentiment = { status: 'ready', score: .667, label: 'Sunny / Hopeful', weatherMatch: 'Sunny', headlinesCount: 1, observedAt: '2026-11-29T13:00:00.000Z' }; fixture.broadcastStateSync();
      await expect(panel).toContainText('Sunny / Hopeful'); await expect(panel.locator('.news-mood-reading').last()).toContainText('Sunny');
      fixture.state.physicalWeather = { ...fixture.state.physicalWeather, weatherMatch: 'Rainy', condition: 'Rainy / Stormy' }; fixture.broadcastStateSync();
      await expect(panel.locator('.news-mood-reading').last()).toContainText('Rainy');
      await expect(panel).toContainText('not guaranteed');
      await remote.setViewportSize({ width: 320, height: 900 }); await remote.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      const scaled = await panel.evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth })); assert(scaled.scroll <= scaled.width + 1);
      await panel.screenshot({ path: path.join(captureDirectory, 'news-text200.png') });
      await remote.addStyleTag({ content: 'html { font-size: 100% !important; }' });
      await toggle.focus(); await remote.keyboard.press('Enter'); await expect(toggle).toHaveAttribute('aria-checked', 'false'); await expect(panel).toHaveCount(0);
      assert.equal(fixture.state.alignWeather, false); assert.equal(fixture.readPersisted().alignWeather, undefined); assert.equal(fixture.readPersisted().newsSentiment, undefined, 'Runtime news metadata is not persisted schema');
      assert.deepEqual(writes, [{ alignWeather: true }, { alignWeather: false }]);
      const file = path.join(captureDirectory, 'news-mood-ui.json');
      fs.writeFileSync(file, JSON.stringify({ coldNotObservation: true, genuineNeutralShown: true, unavailableAndRetainedDistinct: true, groundedCheckTime: true, recoveryShown: true, rainPriorityUnchanged: true, providerEditionAccurate: true, keyboardImmediateToggle: true, exactBooleanPatchAndRuntime: true, existingCodecOmissionPreserved: true, runtimeMetadataNotPersisted: true, noExtraSettingWrites: true, text200: scaled, metrics }, null, 2));
    } finally { await remote.close(); }
  });
  console.log('PASS: honest news edition/cold/neutral/unavailable/retained statuses, grounded check time and direct keyboard mood switch without policy change');
}

async function runSourceDuplicateSafety(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    fixture.state.feedConfigs = { Fixture: { unsplash: { enabled: false, keywords: ['existing'] } } };
    fixture.saveLegacy();
    const clean = fixture.readPersisted(), duplicate = structuredClone(clean);
    duplicate.feeds.Other = [{ ...duplicate.feeds.Fixture[0], title:'Other occurrence' }];
    fixture.writePersistedFixture(duplicate);
    const before = fixture.readPersisted();
    const remote = await page.context().newPage(), patches = [];
    try {
      await remote.setViewportSize({width:320,height:900});
      remote.on('request', request => {
        if (request.method() === 'PATCH' && new URL(request.url()).pathname.includes('/feed-sources/')) patches.push(request.postDataJSON());
      });
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      const card = remote.locator('[data-source="unsplash"]');
      const toggle = card.getByRole('switch',{name:'Use Unsplash Scenic for Fixture',exact:true});
      const status = card.getByRole('status');
      await card.locator('.source-parameter-editor > summary').click();
      const draft = card.getByRole('textbox',{name:'Add keywords for Unsplash Scenic',exact:true});
      await draft.fill('unsent draft');
      await toggle.focus(); await remote.keyboard.press('Space');
      await expect(status).toContainText('not confirmed');
      assert.equal(patches.length, 1);
      assert.deepEqual(fixture.readPersisted(), before, 'refusal preserves duplicate file');
      assert.equal(fixture.state.feedConfigs.Fixture.unsplash.enabled, true, 'memory may already have changed');
      await card.getByRole('button',{name:'Reload current settings',exact:true}).click();
      await expect(status).toContainText('storage not verified');
      await expect(status).toContainText('may replace newer changes');
      await expect(toggle).toHaveAttribute('aria-checked','true');
      assert.deepEqual(fixture.readPersisted(), before, 'reload does not save');
      const save = card.getByRole('button',{name:'Save current settings',exact:true});
      const box=await save.boundingBox(); assert(box && box.width>=44 && box.height>=44);
      await save.focus(); await remote.keyboard.press('Enter');
      await expect(status).toContainText('not confirmed');
      assert.equal(patches.length,2,'only explicit save resubmits');
      assert.deepEqual(fixture.readPersisted(), before);
      await card.getByRole('button',{name:'Reload current settings',exact:true}).click();
      await expect(status).toContainText('storage not verified');
      const repaired=fixture.readPersisted(); delete repaired.feeds.Other; // Fixture-only repair.
      fixture.writePersistedFixture(repaired);
      await save.click();
      await expect(status).toContainText('Server accepted');
      assert.equal(fixture.readPersisted().feedConfigs.Fixture.unsplash.enabled,true);
      await expect(draft).toHaveValue('unsent draft');
      assert.equal(patches.length,3);
    } finally { await remote.close(); }
  });
  console.log('PASS: source duplicate refusal, honest reload and explicit current-value save');
}

async function runFeedSourceSettlementRaces(browser) {
  const results = [];
  for (const mode of ['queued-native', 'queued-fast', 'delayed', 'queued-read', 'idle-external']) {
    await withFixture(browser, async ({ page, fixture }) => {
      fixture.state.searchKeywords = { Fixture: ['fixture'] };
      fixture.state.feedConfigs = { Fixture: { unsplash: { enabled: true, keywords: ['existing'] } } };
      fixture.saveLegacy();
      const remote = await page.context().newPage(), writes = [], reads = [];
      remote.on('request', request => {
        const url = new URL(request.url());
        if (request.method() === 'PATCH' && url.pathname.includes('/feed-sources/')) writes.push(request.postDataJSON());
        if (request.method() === 'GET' && url.pathname === '/api/state') reads.push(url.pathname);
      });
      try {
        await remote.goto(fixture.url + '/?mode=remote');
        await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
        await remote.getByRole('button', { name: 'Focus Scenic Feed Source Manager', exact: true }).click();
        const card = remote.locator('[data-source="unsplash"]'), input = card.locator('textarea');
        await card.locator('.source-parameter-editor > summary').click();
        const status = card.getByRole('status'), toggle = card.getByRole('switch');
        const add = card.getByRole('button', { name: 'Add keywords to Unsplash Scenic', exact: true });
        if (mode === 'queued-read' || mode === 'idle-external') {
          await input.fill('submitted phrase'); await add.click();
          await expect(status).toContainText('Server accepted'); await expect(input).toHaveValue('');
        }
        if (mode === 'idle-external') {
          await input.fill('new idle draft'); const beforeReads = reads.length;
          await fixture.dispatch({ type: 'merge-pool-feed-config', payload: {
            name: 'Fixture', source: 'unsplash', config: { enabled: false, keywords: ['fresh external'] }
          } });
          await expect(card).toContainText('fresh external'); await expect(toggle).toBeEnabled();
          await expect(toggle).toHaveAttribute('aria-checked', 'false'); await expect(input).toHaveValue('new idle draft');
          await expect(status).not.toContainText('while the request was pending');
          await toggle.focus(); await remote.keyboard.press('Space'); await expect(status).toContainText('Server accepted');
          assert.equal(reads.length, beforeReads, 'idle fresh observation needs no recovery read');
          assert.equal(fixture.readPersisted().feedConfigs.Fixture.unsplash.enabled, true);
          assert.deepEqual(fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords, ['fresh external']);
          await expect(input).toHaveValue('new idle draft');
        } else {
          // Native real response bytes, held only at delivery; no product-source instrumentation.
          await remote.evaluate(mode => {
            const original = window.fetch;
            window.fetch = async (...args) => {
              const response = await original(...args), url = String(args[0]);
              const target = mode === 'queued-read' ? url.endsWith('/api/state') && args[1]?.method === 'GET'
                : url.includes('/feed-sources/') && args[1]?.method === 'PATCH';
              if (!target) return response;
              const body = await response.json();
              return new Promise(resolve => { window.__settleSource = snapshot => {
                const emit = () => window.__socket.listeners('state-sync').forEach(listener => listener(snapshot));
                if (mode === 'queued-fast') emit();
                resolve({ ok: true, status: 200, headers: response.headers, json: () => mode === 'queued-fast'
                  ? Promise.resolve(body) : new Response(JSON.stringify(body)).json().then(parsed => {
                    if (mode !== 'delayed') emit(); return parsed;
                  }) });
              }; });
            };
          }, mode);
          await input.fill(mode === 'queued-read' ? 'retained read draft' : 'submitted phrase');
          if (mode === 'queued-read') await card.getByRole('button', { name: 'Reload current settings', exact: true }).click();
          else await add.click();
          await expect.poll(() => remote.evaluate(() => typeof window.__settleSource)).toBe('function');
          const newer = structuredClone(fixture.refreshSnapshot());
          newer.feedConfigs.Fixture.unsplash = { enabled: true, keywords: ['newer canonical'] };
          if (newer.config) newer.config.feedConfigs.Fixture.unsplash = { enabled: true, keywords: ['newer canonical'] };
          if (mode === 'delayed') {
            await remote.evaluate(snapshot => window.__socket.listeners('state-sync').forEach(listener => listener(snapshot)), newer);
            await expect(card).toContainText('newer canonical');
          }
          await remote.evaluate(snapshot => window.__settleSource(snapshot), newer);
          await expect(card).toHaveAttribute('aria-busy', 'false'); await expect(card).toContainText('newer canonical');
          await expect(input).toHaveValue(mode === 'queued-read' ? 'retained read draft' : 'submitted phrase');
          await expect(status).toContainText('Settings changed'); await expect(toggle).toBeDisabled();
          assert.equal(writes.length, 1, 'refusal never retries an obsolete list');
        }
        results.push({ mode, text: await input.inputValue(), status: await status.innerText(), writes: writes.length, reads: reads.length });
        await card.screenshot({ path: path.join(captureDirectory, `source-settlement-${mode}.png`) });
      } finally { await remote.close(); }
    });
  }
  fs.writeFileSync(path.join(captureDirectory, 'source-settlement-races.json'), JSON.stringify(results, null, 2));
  console.log('PASS: source receipt settlement follows queued projection, preserves ambiguous drafts and permits fresh idle toggles without reads');
}

async function runGooglePickerSetupUX(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage();let held,mode='hold',writes=0,login=0;
    await remote.route('**/api/auth/google/credentials',route=>{
      if(route.request().method()!=='POST')return route.continue();writes++;
      if(mode==='hold'){held=route;return;}
      return route.fulfill({status:200,json:{success:mode==='success'}});
    });
    await remote.route('**/api/auth/google/login',route=>{login++;return route.fulfill({status:200,contentType:'text/html',body:'<h1>Fixture authorization boundary</h1>'});});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Google Photos Picker',exact:true}).click();
      const picker=remote.locator('.image-feeds-google form[action="/api/auth/google/picker"]');
      const choose=picker.getByRole('button',{name:'Choose photos in Google Photos'});
      await expect(choose).toBeVisible();
      const identityWarning=remote.locator('#google-account-identity-warning');
      await expect(identityWarning).toContainText('Use the same Google account as before');
      await expect(identityWarning).toContainText('If IDs overlap');
      await expect(identityWarning).toContainText('cannot verify which account older Google data belongs to');
      await expect(identityWarning).toContainText('cached image bytes, private notes or manual-feed references');
      await expect(identityWarning).toContainText('This warning does not prevent that');
      await expect(choose).toHaveAccessibleDescription(/cannot verify which account/);
      fixture.emitJob('google-photos-import-result',{ok:false,message:'PRIVATE fixture detail'});
      await expect(remote.getByRole('alert').filter({hasText:'A sync was not confirmed'})).toContainText('Some changes may already be saved');
      await expect(remote.locator('.image-feeds-google')).not.toContainText('PRIVATE fixture detail');
      await expect(remote.locator('.image-feeds-google')).toContainText('Quick import applies the configured retention policy');
      fixture.emitJob('google-photos-import-result',{ok:false,reviewRequired:true,message:'PRIVATE fixture detail'});
      await expect(remote.getByRole('alert').filter({hasText:'existing history and need review'})).toContainText('Check the Gallery');
      await expect(remote.locator('.image-feeds-google')).not.toContainText('PRIVATE fixture detail');
      fixture.emitJob('google-photos-import-result',{ok:true});
      await expect(remote.getByRole('status').filter({hasText:'A sync finished'})).toContainText('downloads may still be in progress');
      const recovery=remote.locator('.image-feeds-google .google-picker-form').filter({has:remote.getByRole('button',{name:'Recover missing images'})});
      await expect(recovery).toContainText('keeps every existing library entry and file');
      await expect(recovery.getByRole('button',{name:'Recover missing images'})).toHaveAccessibleDescription(/cannot verify which account/);
      await remote.context().route('https://photos.google.com/picker/fixture/autoclose',route=>route.fulfill({status:200,contentType:'text/html',body:'<h1>Fixture recovery Picker</h1>'}));
      const [recoveryPopup]=await Promise.all([remote.waitForEvent('popup'),recovery.getByRole('button',{name:'Recover missing images'}).click()]);
      await expect(recoveryPopup.getByRole('heading',{name:'Fixture recovery Picker'})).toBeVisible();
      await expect(remote.getByRole('status').filter({hasText:'fixture-photo.jpg'})).toContainText('local bytes present');
      await recoveryPopup.close();
      fixture.recoveryControl.started=false; fixture.recoveryControl.hold=true;
      const [heldPopup]=await Promise.all([remote.waitForEvent('popup'),recovery.getByRole('button',{name:'Recover missing images'}).click()]);
      await expect.poll(()=>fixture.recoveryControl.started).toBe(true);
      await recovery.getByRole('button',{name:'Stop waiting'}).click();
      await expect(remote.getByRole('alert').filter({hasText:'Stopped waiting'})).toContainText('may still finish');
      fixture.recoveryControl.release();
      await expect.poll(()=>fixture.recoveryControl.completed).toBe(2);
      await expect(remote.getByRole('alert').filter({hasText:'Stopped waiting'})).toBeVisible();
      await heldPopup.close();
      await remote.context().unroute('https://photos.google.com/picker/fixture/autoclose');
      let pickerMethod='';
      await remote.context().route('**/api/auth/google/picker',route=>{pickerMethod=route.request().method();return route.fulfill({status:200,contentType:'text/html',body:'<h1>Fixture Picker</h1>'});});
      const [popup]=await Promise.all([remote.waitForEvent('popup'),picker.getByRole('button',{name:'Choose photos in Google Photos'}).click()]);
      await expect(popup.getByRole('heading',{name:'Fixture Picker'})).toBeVisible();assert.equal(pickerMethod,'POST');await popup.close();
      await remote.context().unroute('**/api/auth/google/picker');
      const form=remote.locator('.image-feeds-google form:has(#google-picker-client-id)'),id=form.getByLabel('Client ID',{exact:true}),secret=form.getByLabel('Client secret',{exact:true}),submit=form.getByRole('button',{name:'Set up Google Photos Picker'});
      await expect(id).toBeVisible();await expect(secret).toBeVisible();
      await expect(submit).toHaveAccessibleDescription(/cannot verify which account/);await submit.click();
      await expect(form.getByRole('alert')).toContainText('Enter both');assert.equal(writes,0);await expect(id).toHaveAttribute('aria-invalid','true');
      await id.fill('fixture-id');await expect(form.getByText('Enter both',{exact:false})).toHaveCount(0);await secret.fill('fixture-secret');
      for(const width of [320,1280]){await remote.setViewportSize({width,height:900});for(const input of [id,secret,submit]){const b=await input.boundingBox();assert(b.width>=44&&b.height>=44);}}
      await remote.setViewportSize({width:320,height:900});await remote.addStyleTag({content:'html{font-size:200% !important}'});
      await identityWarning.scrollIntoViewIfNeeded();
      const warningBox=await identityWarning.boundingBox();assert(warningBox.x>=0&&warningBox.x+warningBox.width<=320);
      assert(await identityWarning.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await remote.keyboard.press('Tab');for(const input of [id,secret,submit]){await input.scrollIntoViewIfNeeded();await input.focus();const b=await input.boundingBox();assert(b.x>=0&&b.x+b.width<=320);assert(await input.evaluate(el=>getComputedStyle(el).outlineStyle!=='none'));}
      assert(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1));await form.screenshot({path:path.join(captureDirectory,'google-setup-text200.png')});
      await submit.click();await expect.poll(()=>writes).toBe(1);await expect(form).toHaveAttribute('aria-busy','true');await expect(id).toBeDisabled();
      await form.evaluate(el=>el.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.equal(writes,1,'pending submission cannot duplicate');
      await held.fulfill({status:503,json:{error:'Fixture refusal'}});held=null;await expect(form.getByRole('alert')).toContainText('not confirmed; it may have been saved');
      await expect(form.getByRole('alert')).toContainText('Do not restart');
      await expect(id).toHaveValue('fixture-id');await expect(secret).toHaveValue('fixture-secret');await expect(id).toBeEnabled();assert.equal(login,0);
      mode='false';await submit.click();await expect(form.getByRole('alert')).toContainText('not confirmed. Your entries are kept');assert.equal(writes,2);assert.equal(login,0);
      await expect(form.getByRole('alert')).toContainText('Do not restart');
      for (const phase of ['headers','body']) {
        await remote.evaluate(phase=>{
          const original=window.fetch;window.__restoreCredentialFetch=()=>{window.fetch=original;};window.__credentialCalls=0;
          window.fetch=(url,options)=>{
            if(!String(url).endsWith('/api/auth/google/credentials'))return original(url,options);
            window.__credentialCalls++;window.__credentialSignal=options.signal;
            return phase==='headers' ? new Promise(resolve=>{window.__releaseCredential=()=>resolve(new Response('{"success":true}',{status:200,headers:{'content-type':'application/json'}}));})
              : Promise.resolve({ok:true,status:200,headers:new Headers({'content-type':'application/json'}),json:()=>new Promise(resolve=>{window.__releaseCredential=()=>resolve({success:true});})});
          };
        },phase);
        await submit.click();await expect.poll(()=>remote.evaluate(()=>typeof window.__releaseCredential)).toBe('function');
        await remote.clock.fastForward(15001);await expect(form.getByRole('alert')).toContainText('not confirmed');await expect(id).toBeEnabled();
        await expect(form.getByRole('alert')).toContainText('Do not restart');
        assert.equal(await remote.evaluate(()=>window.__credentialSignal.aborted),true);assert.equal(await remote.evaluate(()=>window.__credentialCalls),1);
        await remote.evaluate(()=>{window.__releaseCredential();delete window.__releaseCredential;window.__restoreCredentialFetch();});await remote.clock.runFor(32);
        assert.equal(login,0,'late '+phase+' completion must not navigate or retry');
      }
      mode='hold';await submit.click();await expect.poll(()=>writes).toBe(3);
      await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
      await held.fulfill({status:200,json:{success:true}});held=null;await remote.clock.runFor(32);assert.equal(login,0,'late success must not navigate after leaving Image Feeds');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await expect(form.getByRole('status')).toContainText('Credentials saved');
      const continueLogin=form.getByRole('link',{name:'Continue to Google authorization'});
      await expect(continueLogin).toHaveAccessibleDescription(/cannot verify which account/);
      await continueLogin.click();await expect.poll(()=>login).toBe(1);
      await expect(remote.getByRole('heading',{name:'Fixture authorization boundary'})).toBeVisible();
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await id.fill('fixture-id');await secret.fill('fixture-secret');mode='success';await submit.click();
      await expect.poll(()=>login).toBe(2);assert.equal(writes,4,'active successful submission opens login once');await expect(remote.getByRole('heading',{name:'Fixture authorization boundary'})).toBeVisible();
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await id.fill('fixture-id');await secret.fill('fixture-secret');mode='hold';await submit.click();await expect.poll(()=>writes).toBe(5);
      await remote.getByRole('button',{name:'Switch to TV View'}).click();await held.fulfill({status:200,json:{success:true}});held=null;await remote.clock.runFor(32);
      assert.equal(login,2,'late success after owner unmount must not navigate');
    } finally {if(held)await held.abort().catch(()=>{});await remote.close();}
  });
  console.log('PASS: Google Picker setup validation, labels, pending lock and isolated authorization boundary');
}

async function runScenicCategoryLayout(browser) {
  const names=['Scenic Nature','Cosmic Space','Abstract Art','Liminal Spaces','AI Creations','Classical Art','Japan','Night Mood','Buddhism','Montreal','Print','Japanese Night','Japanese Fashion'];
  await withFixture(browser,async({page,fixture})=>{
    fixture.state.searchKeywords=Object.fromEntries(names.map(name=>[name,['fixture']]));
    names.forEach((name,i)=>{fixture.collections[name]=[{...photo('category-'+i),title:'Fixture '+i,loved:true}];});fixture.saveLegacy();
    const remote=await page.context().newPage();
    try {
      await remote.route('**/api/pools',route=>route.fulfill({json:[...names,'Google Photos'].map((name,i)=>({name,usablePhotosCount:225+i*97}))}));
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const list=remote.locator('.image-feed-category-list');await expect(list.locator(':scope > div')).toHaveCount(names.length+1);
      await expect(list.locator('.image-feed-category-count')).toHaveCount(names.length+1);
      for(const width of [320,375,800,1200]) {
        await remote.setViewportSize({width,height:900});
        const geometry=await list.evaluate(el=>[...el.children].map(card=>{
          const label=card.querySelector('.image-feed-category-label');const title=label.querySelector('.image-feed-category-title')||label.children[1];
          const text=document.createRange();text.selectNodeContents(title);const lines=[...text.getClientRects()].filter(r=>r.width>0&&r.height>0);
          const box=card.getBoundingClientRect();return {name:title.textContent,width:title.getBoundingClientRect().width,height:box.height,overflow:card.scrollWidth-card.clientWidth,
            lines:lines.length,buttons:[...card.querySelectorAll('button')].map(b=>{const r=b.getBoundingClientRect();return {w:r.width,h:r.height,left:r.left,right:r.right};})};
        }));
        for(const card of geometry){if(card.name.length>=14)assert(card.width>=100,'title squeezed at '+width+': '+JSON.stringify(card));assert(card.lines<=5,'too many title lines at '+width+': '+JSON.stringify(card));assert(card.height<=190,'excessive card height at '+width+': '+JSON.stringify(card));assert(card.overflow<=1,'card overflow at '+width+': '+JSON.stringify(card));assert(card.buttons.every(b=>b.w>=44&&b.h>=44),'small control at '+width+': '+JSON.stringify(card));}
        assert(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'list overflow at '+width);
        if(width===800)await list.screenshot({path:path.join(captureDirectory,'scenic-categories-800.png')});
      }
      await remote.setViewportSize({width:375,height:900});await remote.addStyleTag({content:'html {font-size:200% !important}'});
      const long=remote.getByRole('button',{name:/Japanese Fashion Feed/});const label=await long.locator('.image-feed-category-label').evaluate(el=>({width:el.getBoundingClientRect().width,scroll:el.scrollWidth,client:el.clientWidth}));
      assert(label.width>=100&&label.scroll<=label.client+1,'zoom label does not fit '+JSON.stringify(label));
      const zoom=await list.evaluate(el=>[...el.children].map(card=>({height:card.getBoundingClientRect().height,overflow:card.scrollWidth-card.clientWidth,buttons:[...card.querySelectorAll('button')].map(button=>{const r=button.getBoundingClientRect();return {w:r.width,h:r.height};})})));
      assert(zoom.every(card=>card.height<=300&&card.overflow<=1&&card.buttons.every(button=>button.w>=44&&button.h>=44)),'zoom cards or controls do not fit '+JSON.stringify(zoom));
      await list.screenshot({path:path.join(captureDirectory,'scenic-categories-375-zoom.png')});
      await long.focus();await remote.keyboard.press('Tab');await remote.keyboard.press('Shift+Tab');await expect(long).toBeFocused();assert(await long.evaluate(el=>getComputedStyle(el).outlineStyle!=='none'),'keyboard focus visible');
      const toggle=remote.getByRole('button',{name:/^Classical Art Feed/});await expect(toggle).toHaveAttribute('aria-pressed','false');
      await toggle.click();await expect(toggle).toHaveAttribute('aria-pressed','true');
      await remote.getByRole('button',{name:'Browse Classical Art gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');await expect(gallery.getByLabel('Library')).toHaveValue('local:Classical Art');
      assert.equal(fixture.persistence.collections.length,0,'browsing does not write');
    } finally {await remote.close();}
  });
  console.log('PASS: scenic category labels, responsive geometry, zoom, focus and browse');
}

async function runCompactSourceEditors(browser) {
  await withFixture(browser,async({page,fixture})=>{
    fixture.state.searchKeywords={Fixture:['fixture']};
    fixture.state.feedConfigs={Fixture:{unsplash:{enabled:true,keywords:['existing']},wallhaven:{enabled:false,keywords:['unique','[06:00-12:00] a, b',{timeStart:'06:00',timeEnd:'12:00',keywords:['a','b']}]}}};
    fixture.saveLegacy();
    const remote=await page.context().newPage(),baseline=process.env.LUMINA_SOURCE_COMPACT_BASELINE==='1';
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      const grid=remote.locator('.image-feed-source-grid'),card=grid.locator('[data-source="unsplash"]'),measurements={};
      for(const width of [320,1280]) {
        await remote.setViewportSize({width,height:900});measurements[width]=await grid.evaluate(el=>({height:el.getBoundingClientRect().height,width:el.clientWidth,scroll:el.scrollWidth}));
        assert(measurements[width].scroll<=measurements[width].width+1);
      }
      fs.writeFileSync(path.join(captureDirectory,`source-compact-${baseline?'old':'new'}.json`),JSON.stringify(measurements,null,2));
      if(baseline)return;
      await expect(grid.locator('details.source-parameter-editor')).toHaveCount(7);
      const duplicateCard=grid.locator('[data-source="wallhaven"]');
      await duplicateCard.locator('.source-parameter-editor > summary').click();
      const firstDuplicate=duplicateCard.getByRole('button',{name:'Remove [06:00-12:00] a, b from Wallhaven SFW, item 2 of 3',exact:true});
      const secondDuplicate=duplicateCard.getByRole('button',{name:'Remove [06:00-12:00] a, b from Wallhaven SFW, item 3 of 3',exact:true});
      await expect(firstDuplicate).toHaveCount(1);await expect(secondDuplicate).toHaveCount(1);
      await secondDuplicate.focus();await remote.keyboard.press('Enter');await expect(duplicateCard.getByRole('status')).toContainText('Server accepted');
      assert.deepEqual(fixture.readPersisted().feedConfigs.Fixture.wallhaven.keywords,['unique','[06:00-12:00] a, b']);
      await expect(duplicateCard.getByRole('button',{name:'Remove [06:00-12:00] a, b from Wallhaven SFW',exact:true})).toHaveCount(1);
      await duplicateCard.locator('.source-parameter-editor > summary').click();
      const disclosure=card.locator('details.source-parameter-editor'),summary=disclosure.locator('summary').first(),input=card.locator('textarea');
      await expect(summary).toContainText('keywords');await expect(summary).toContainText('1');await expect(input).not.toBeVisible();
      await expect(card.getByRole('switch',{name:/Use Unsplash/})).toHaveAttribute('aria-checked','true');
      await summary.focus();await remote.keyboard.press('Enter');await expect(input).toBeVisible();await input.fill('unsent source draft');
      await summary.focus();await remote.keyboard.press('Enter');await expect(input).not.toBeVisible();
      await card.getByRole('switch',{name:/Use Unsplash/}).press('Space');await expect(card.getByRole('status')).toBeFocused();await expect(card.getByRole('status')).toContainText('Server accepted');
      await remote.route('**/api/pools/*/feed-sources/*',route=>route.fulfill({status:503,json:{error:'Fixture source refused'}}));
      await card.getByRole('switch',{name:/Use Unsplash/}).press('Space');await expect(card.getByRole('status')).toContainText('not confirmed');
      await expect(card.getByRole('button',{name:'Reload current settings'})).toBeVisible();await expect(input).not.toBeVisible();
      await remote.unroute('**/api/pools/*/feed-sources/*');await card.getByRole('button',{name:'Reload current settings'}).click();
      await expect(card.getByRole('status')).toContainText('Current server settings');
      await summary.click();await expect(input).toHaveValue('unsent source draft');
      await remote.getByRole('button',{name:'Exit focus mode for Scenic Feed Source Manager',exact:true}).click();
      await remote.getByRole('button',{name:'Collapse Scenic Feed Source Manager',exact:true}).click();
      await remote.getByRole('button',{name:'Expand Scenic Feed Source Manager',exact:true}).click();await expect(input).toBeVisible();await expect(input).toHaveValue('unsent source draft');
      await remote.setViewportSize({width:320,height:900});await remote.addStyleTag({content:'html{font-size:200% !important}'});
      for(const item of await grid.locator('summary,button').all()) {if(!await item.isVisible())continue;await item.scrollIntoViewIfNeeded();const b=await item.boundingBox();assert(b.width>=44&&b.height>=44&&b.x>=0&&b.x+b.width<=320);}
      assert(await grid.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert(await card.getByRole('switch',{name:/Use Unsplash/}).evaluate(el=>{const r=document.createRange();r.selectNodeContents(el);return r.getClientRects().length===1;}),'switch label must remain one line');
      await card.screenshot({path:path.join(captureDirectory,'source-compact-200.png')});
    } finally {await remote.close();}
  });
  console.log('PASS: compact source editors preserve switch, status and closed-draft behavior');
}

async function runFeedSourceSetup(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.collections.Other = [photo('other-source')];
    fixture.state.searchKeywords = { Fixture:['fixture'], Other:['other'] };
    fixture.state.feedConfigs = {
      Fixture:{ unsplash:{enabled:true,keywords:['existing'],custom:'preserve'}, wallhaven:{enabled:false,keywords:['wall']}, reddit:{enabled:false,subreddits:['EarthPorn']} },
      Other:{ unsplash:{enabled:true,keywords:['other original']} }
    };
    fixture.saveLegacy();
    const remote=await page.context().newPage(),held=[],patches=[],stateReads=[];
    const baseline=process.env.LUMINA_SOURCE_SETUP_BASELINE==='1';
    const negative=process.env.LUMINA_SOURCE_SETUP_NEGATIVE==='1';
    let mode='hold',releaseSuccess;
    remote.on('request',request=>{
      const url=new URL(request.url());
      if(request.method()==='PATCH'&&url.pathname.includes('/feed-sources/'))patches.push({path:url.pathname,body:request.postDataJSON()});
      if(request.method()==='GET'&&url.pathname==='/api/state')stateReads.push(url.pathname);
    });
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      const panel=remote.locator('.image-feeds-sources'),pool=panel.locator('select').first();
      await expect(pool).toHaveValue('Fixture');
      const card=panel.locator('.image-feed-source-grid > *').first();
      await card.locator('.source-parameter-editor > summary').click();
      const input=card.locator('textarea[name="unsplash_input"]'),add=card.locator('button[type="submit"]');
      await expect(card.getByRole('button',{name:'Add keywords to Unsplash Scenic',exact:true})).toHaveCount(1);
      await expect(card.getByRole('textbox',{name:'Add keywords for Unsplash Scenic',exact:true})).toHaveCount(1);
      await expect(card.getByRole('button',{name:'Remove existing from Unsplash Scenic',exact:true})).toHaveCount(1);
      const wallLabels=panel.locator('[data-source="wallhaven"]');
      await expect(wallLabels.locator('summary').first()).toHaveAttribute('aria-label','Edit keywords · 1 for Wallhaven SFW');
      await wallLabels.locator('summary').first().click();
      await expect(wallLabels.getByRole('button',{name:'Add keywords to Wallhaven SFW',exact:true})).toHaveCount(1);
      await expect(wallLabels.getByRole('button',{name:'Remove wall from Wallhaven SFW',exact:true})).toHaveCount(1);
      await wallLabels.locator('summary').first().click();
      const redditLabels=panel.locator('[data-source="reddit"]');
      await expect(redditLabels.locator('summary').first()).toHaveAttribute('aria-label','Edit subreddits · 1 for Reddit Subreddits');
      await redditLabels.locator('summary').first().click();
      await expect(redditLabels.getByRole('textbox',{name:'Add subreddits for Reddit Subreddits',exact:true})).toHaveCount(1);
      await expect(redditLabels.getByRole('button',{name:'Add subreddits to Reddit Subreddits',exact:true})).toHaveCount(1);
      await expect(redditLabels.getByRole('button',{name:'Remove EarthPorn from Reddit Subreddits',exact:true})).toHaveCount(1);
      await redditLabels.locator('summary').first().click();
      const measurements=[];
      for(const width of [320,1280]){
        await remote.setViewportSize({width,height:900});await panel.scrollIntoViewIfNeeded();
        const g=await card.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,buttons:[...el.querySelectorAll('button')].map(button=>{const r=button.getBoundingClientRect();return {text:button.textContent,width:r.width,height:r.height};})}));
        measurements.push({viewport:width,...g});
        await remote.screenshot({path:path.join(captureDirectory,`source-setup-${width}.png`),fullPage:true});
        if(!baseline&&!negative){assert(g.scroll<=g.width+1);assert(g.buttons.every(b=>b.width>=44&&b.height>=44),'all source targets at least44px');}
      }
      await remote.setViewportSize({width:320,height:900});
      await remote.route('**/api/pools/*/feed-sources/*',async route=>{
        if(route.request().method()!=='PATCH')return route.fallback();
        if(mode==='hold'){held.push(route);return;}
        if(mode==='wrong')return route.fulfill({json:{pool:{name:'Other',feedConfigs:{unsplash:{enabled:true,keywords:['WRONG']}}},feedSource:'unsplash',state:{theme:'OLD'}}});
        if(mode==='lost'){await route.fetch();return route.fulfill({status:503,json:{error:'Lost fixture acknowledgement'}});}
        if(mode==='late'){
          const response=await route.fetch();await new Promise(resolve=>{releaseSuccess=resolve;});return route.fulfill({response});
        }
        return route.fallback();
      });
      await input.fill('submitted phrase');await add.click();await expect.poll(()=>held.length).toBe(1);
      const pendingInput=await input.inputValue(),optimisticText=(await card.innerText()).includes('submitted phrase');
      await remote.screenshot({path:path.join(captureDirectory,'source-pending.png')});
      if(!baseline){await expect(input).toHaveValue('submitted phrase');assert(!optimisticText,'no optimistic parameter claim before receipt');}
      await input.fill('newer Fixture draft');await pool.selectOption('Other');await card.locator('.source-parameter-editor > summary').click();
      const otherInput=await input.inputValue();
      if(!baseline)await expect(input).toHaveValue('');
      await input.fill('Other draft');await pool.selectOption('Fixture');
      if(!baseline)await expect(input).toHaveValue('newer Fixture draft');
      await held.shift().fulfill({status:503,json:{error:'Fixture source refusal'}});
      if(baseline){
        fs.writeFileSync(path.join(captureDirectory,'source-baseline.json'),JSON.stringify({measurements,pendingInput,optimisticText,otherInput,patches:patches.length,fixtureDiskKeywords:fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords},null,2));return;
      }
      const status=card.getByRole('status'),toggle=card.getByRole('switch',{name:'Use Unsplash Scenic for Fixture',exact:true});
      await expect(status).toContainText('not confirmed');await expect(add).toBeDisabled();await expect(toggle).toBeDisabled();
      await expect(input).toHaveValue('newer Fixture draft');
      await remote.screenshot({path:path.join(captureDirectory,'source-refused.png')});
      assert.deepEqual(fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords,['existing']);
      mode='normal';const reload=card.getByRole('button',{name:'Reload current settings',exact:true});
      await reload.click();await expect(status).toContainText('Current server settings');
      const beforeSuccessRead=stateReads.length;await add.click();await expect(status).toContainText('Server accepted');
      await expect(input).toHaveValue('');assert.equal(stateReads.length,beforeSuccessRead,'success consumes narrow receipt without full refetch');
      assert.deepEqual(fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords,['existing','newer Fixture draft']);
      assert.equal(fixture.readPersisted().feedConfigs.Fixture.unsplash.custom,'preserve');
      // Strict source writer exposes disk failure; reload is read-only and explicit save persists memory.
      fixture.persistence.fail=true;await toggle.focus();await remote.keyboard.press('Space');await expect(status).toContainText('not confirmed');
      assert.equal(fixture.state.feedConfigs.Fixture.unsplash.enabled,false);assert.equal(fixture.readPersisted().feedConfigs.Fixture.unsplash.enabled,true);
      fixture.persistence.fail=false;await reload.click();await expect(status).toContainText('storage not verified');
      await expect(toggle).toHaveAttribute('aria-checked','false');
      await card.getByRole('button',{name:'Save current settings',exact:true}).click();await expect(status).toContainText('Server accepted');
      assert.equal(fixture.readPersisted().feedConfigs.Fixture.unsplash.enabled,false);
      // A lost successful append is not retried as an obsolete whole-list replacement.
      mode='lost';await input.fill('lost phrase');await add.click();await expect(status).toContainText('not confirmed');
      assert(fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords.includes('lost phrase'));await expect(input).toHaveValue('lost phrase');
      await fixture.dispatch({type:'merge-pool-feed-config',payload:{name:'Fixture',source:'unsplash',config:{keywords:[...fixture.state.feedConfigs.Fixture.unsplash.keywords,'other client']}}});
      mode='normal';const beforeReload=patches.length;await reload.click();await expect(status).toContainText('Current server settings');
      assert.equal(patches.length,beforeReload,'recovery reads, never resends unknown patch');
      await add.click();await expect(status).toContainText('already configured');assert.equal(patches.length,beforeReload);
      await input.fill('after recovery');await add.click();await expect(status).toContainText('Server accepted');
      assert(fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords.includes('other client'));
      // Later canonical state must beat a held old receipt/full snapshot.
      mode='late';await input.fill('held success');await add.click();await expect.poll(()=>typeof releaseSuccess).toBe('function');
      await input.fill('new unsent text');
      await fixture.dispatch({type:'merge-pool-feed-config',payload:{name:'Fixture',source:'unsplash',config:{keywords:[...fixture.state.feedConfigs.Fixture.unsplash.keywords,'new canonical']}}});
      fixture.state.theme='Cosmic Night';fixture.broadcastStateSync();
      releaseSuccess();releaseSuccess=null;await expect(status).toContainText('changed');
      await expect(input).toHaveValue('new unsent text');await expect(card).toContainText('new canonical');await expect(toggle).toBeDisabled();
      await pool.selectOption('Other');await expect(input).toHaveValue('Other draft');await pool.selectOption('Fixture');await expect(input).toHaveValue('new unsent text');
      mode='normal';await reload.click();await expect(status).toContainText('Current server settings');
      // Wrong-pool receipt is not acceptance and cannot erase the input.
      mode='wrong';await add.click();await expect(status).toContainText('not confirmed');await expect(input).toHaveValue('new unsent text');await expect(card).not.toContainText('WRONG');
      mode='normal';await reload.click();await expect(status).toContainText('Current server settings');
      // A stale explicit reload is likewise refused behind a newer canonical source.
      let heldRead;const oldSnapshot=fixture.refreshSnapshot();
      await remote.route('**/api/state',route=>{heldRead=route;});
      // Induce uncertain receipt again to make the explicit recovery control available.
      mode='wrong';await add.click();await expect(status).toContainText('not confirmed');await reload.click();await expect.poll(()=>Boolean(heldRead)).toBe(true);
      await fixture.dispatch({type:'merge-pool-feed-config',payload:{name:'Fixture',source:'unsplash',config:{keywords:[...fixture.state.feedConfigs.Fixture.unsplash.keywords,'after read started']}}});
      await heldRead.fulfill({json:oldSnapshot});await expect(status).toContainText('changed');await expect(card).toContainText('after read started');
      await remote.unroute('**/api/state');mode='normal';await reload.click();await expect(status).toContainText('Current server settings');
      await input.fill('red wood; quiet\n[06:00-12:00] morning, sunrise');await add.click();await expect(status).toContainText('Server accepted');
      const current=fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords;
      assert(current.includes('red wood')&&current.includes('quiet'));assert.deepEqual(current.at(-1),{timeStart:'06:00',timeEnd:'12:00',keywords:['morning','sunrise']});
      const remove=card.getByRole('button',{name:'Remove red wood from Unsplash Scenic',exact:true});
      mode='hold';await remove.focus();await remote.keyboard.press('Enter');await expect.poll(()=>held.length).toBe(1);
      await expect(card).toContainText('red wood');await held.shift().fulfill({status:503,json:{error:'Fixture remove refused'}});
      await expect(status).toContainText('not confirmed');assert(fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords.includes('red wood'));
      mode='normal';await reload.click();await expect(status).toContainText('Current server settings');
      await remove.focus();await remote.keyboard.press('Enter');await expect(status).toContainText('Server accepted');assert(!fixture.readPersisted().feedConfigs.Fixture.unsplash.keywords.includes('red wood'));
      await expect(input).toBeFocused();
      // Panel collapse/reorder keeps local source input without changing other drafts.
      await input.fill('retained panel draft');await remote.getByRole('button',{name:'Exit focus mode for Scenic Feed Source Manager',exact:true}).click();
      await remote.getByRole('button',{name:'Collapse Scenic Feed Source Manager',exact:true}).click();
      await remote.getByRole('button',{name:'Expand Scenic Feed Source Manager',exact:true}).click();await expect(input).toHaveValue('retained panel draft');
      await expect(toggle).toBeEnabled();
      // A settled request belongs to its submitted pool, not the now-selected pool.
      mode='hold';await toggle.click();await expect.poll(()=>held.length).toBe(1);await pool.selectOption('Other');
      await expect(input).toHaveValue('Other draft');const scopeReply=remote.waitForResponse(response=>response.request().method()==='PATCH'&&new URL(response.url()).pathname.includes('/feed-sources/'));
      await held.shift().continue();await scopeReply;await remote.clock.runFor(32);
      await expect(card.getByRole('status')).not.toContainText('Server accepted');await expect(input).toHaveValue('Other draft');
      await pool.selectOption('Fixture');await expect(status).toContainText('Server accepted');await expect(input).toHaveValue('retained panel draft');
      // Revision, not text equality: typing away and back while pending is a newer draft.
      await input.fill('repeat phrase');await add.click();await expect.poll(()=>held.length).toBe(1);
      await input.fill('different');await input.fill('repeat phrase');await held.shift().continue();await expect(status).toContainText('Server accepted');await expect(input).toHaveValue('repeat phrase');
      // Leaving the tab invalidates the receipt but retains an explicit recovery draft.
      await input.fill('pending across tab');await add.click();await expect.poll(()=>held.length).toBe(1);
      await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
      const tabReply=remote.waitForResponse(response=>response.request().method()==='PATCH'&&new URL(response.url()).pathname.includes('/feed-sources/'));
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await expect(input).toHaveValue('pending across tab');await expect(status).toContainText('Earlier request still pending');
      await expect(add).toBeDisabled();await expect(toggle).toBeDisabled();await expect(reload).toHaveCount(0);
      await input.fill('newer after return');const pendingCount=patches.length;
      await input.evaluate(element=>element.form.requestSubmit());assert.equal(patches.length,pendingCount);
      await held.shift().continue();await tabReply;await expect(status).toContainText('not confirmed');await expect(input).toHaveValue('newer after return');
      mode='normal';await reload.click();await expect(status).toContainText('Current server settings');
      await expect(input).toHaveValue('newer after return');await input.fill('pending across tab');
      const beforeDuplicate=patches.length;await add.click();await expect(status).toContainText('already configured');assert.equal(patches.length,beforeDuplicate);
      // Another provider's direct keyboard switch cannot follow an Unsplash draft or clear it.
      const wall=panel.locator('[data-source="wallhaven"]'),wallSwitch=wall.getByRole('switch');
      await wallSwitch.focus();await remote.keyboard.press('Space');await expect(wall.getByRole('status')).toContainText('Server accepted');
      assert.equal(fixture.readPersisted().feedConfigs.Fixture.wallhaven.enabled,true);await expect(input).toHaveValue('pending across tab');
      const nasa=panel.locator('[data-source="nasaApod"]'),nasaSwitch=nasa.getByRole('switch');
      mode='hold';await nasaSwitch.focus();await remote.keyboard.press('Space');await expect.poll(()=>held.length).toBe(1);
      await expect(nasa.getByRole('status')).toBeFocused();await input.focus();
      await held.shift().continue();await expect(nasa.getByRole('status')).toContainText('Server accepted');await expect(input).toBeFocused();mode='normal';
      await remote.addStyleTag({content:'html { font-size: 200% !important; }'});
      const textScale=await card.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));assert(textScale.scroll<=textScale.width+1);
      await card.screenshot({path:path.join(captureDirectory,'source-setup-320-text200.png')});
      await remote.addStyleTag({content:'html { font-size: 100% !important; }'});
      // A removed pool cannot be reintroduced by a valid but obsolete receipt.
      await pool.selectOption('Other');await input.fill('orphan draft');mode='hold';await add.click();await expect.poll(()=>held.length).toBe(1);
      await fixture.dispatch({type:'delete-pool',payload:{name:'Other'}});await expect(pool).toHaveValue('Fixture');
      await held.shift().fulfill({json:{pool:{name:'Other',feedConfigs:{unsplash:{enabled:true,keywords:['orphan draft']}}},feedSource:'unsplash'}});
      await remote.clock.runFor(32);await expect(pool.locator('option[value="Other"]')).toHaveCount(0);
      assert.equal(fixture.state.feedConfigs.Other,undefined);await expect(input).toHaveValue('pending across tab');await expect(card).not.toContainText('orphan draft');
      assert(!/retained panel draft|Other draft|new unsent text/.test(await remote.evaluate(()=>JSON.stringify({local:Object.entries(localStorage),session:Object.entries(sessionStorage)}))));
      assert.equal(fixture.state.theme,'Cosmic Night');
      assert(!fixture.events.some(e=>['run-crawler','trigger-recrawl','start-recrawl-job'].includes(e.event)));
      fs.writeFileSync(path.join(captureDirectory,'source-setup-behavior.json'),JSON.stringify({measurements,refusalKeepsDraft:true,poolDraftsSeparated:true,newerInputRetained:true,noOptimisticClaim:true,narrowReceiptNoFullRefetch:true,bestEffortDiskFailureNotMislabelled:true,lostAckReadBeforeNewIntent:true,noObsoleteListRetry:true,lateReceiptAndReadBehindCanonicalRefused:true,wrongScopeRefused:true,grammarPreserved:true,panelDraftRetained:true,keyboardSwitchAndRemove:true,text200NoHorizontalOverflow:true,refusedRemovalRetainsParameters:true,tabUncertaintyDraftRetained:true,tabReturnCannotUnlockUnsettledRequest:true,revisionAbaPreserved:true,receiptCannotReintroduceRemovedPool:true,patches:patches.length,stateReads:stateReads.length,providerOrCrawlCalls:0},null,2));
    }finally{releaseSuccess?.();for(const route of held)await route.abort().catch(()=>{});await remote.close();}
  });
  console.log('PASS: scoped source setup direct toggle, recoverable parameter edits and honest runtime receipts without obsolete retry');
}

// Disposable provider/owner replies for the private review UI; no provider is contacted.
const pickerReviewFixture = (() => {
  const crypto=require('node:crypto'), digest=value=>crypto.createHash('sha256').update(value).digest('hex');
  const items=['NEW_FIXTURE','EXIST_A','EXIST_B','MISSING_FIXTURE','ROWLESS_FIXTURE','LOCAL_COLLISION'].map(id=>({id,type:'PHOTO',mediaFile:{baseUrl:`https://lh3.googleusercontent.com/${id}`,mimeType:'image/jpeg'}}));
  const calls={batch:0,finished:0,associations:[],downloads:0,uncertain:false,hold:false,started:false,release:null,holdPreview:false,previewStarted:false,releasePreview:null};
  const preview=async color=>require('sharp')({create:{width:512,height:256,channels:3,background:color}}).jpeg().toBuffer();
  const service={
    async withPickerReviewItems(_session,options){if(calls.hold){calls.started=true;await new Promise(resolve=>{calls.release=resolve;});}try{return options.observeSelected(items);}finally{calls.finished++;}},
    appendReviewedNewMediaItems(_items,_session,_epoch,protectedIds){
      calls.batch++;assert(protectedIds.has('EXIST_A'));assert(protectedIds.has('EXIST_B'));assert(protectedIds.has('MISSING_FIXTURE'));assert(protectedIds.has('ROWLESS_FIXTURE'));assert(protectedIds.has('LOCAL_COLLISION'));
      if(calls.uncertain)throw new Error('synthetic uncertain publication');
      return {rows:[{id:'NEW_FIXTURE'}],reviewIndexes:[1,2,3,4,5],nonPhotos:0};
    },
    async downloadSyncMediaItems(){calls.downloads++;},
    async getPickerReviewPreview(_session,index,options){
      if(calls.holdPreview){calls.previewStarted=true;await new Promise(resolve=>{calls.releasePreview=resolve;});}
      const item=items[index],image=await preview('#4488cc');
      options.observeSelected({id:item.id,providerDigest:digest(JSON.stringify(item)),previewDigest:digest(image)},item,image);
      return {index,total:items.length,preview:image};
    },
    async fetchLocalReviewThumbnail(_id,options){const image=await preview('#cc8844');options.observeInput(digest(image));return image;},
    associateReviewedExistingMediaItem(item,_session,_epoch,_row,observedDigest){calls.associations.push({id:item.id,observedDigest});return {id:item.id};}
  };
  const inventory=callback=>callback({status:'available',complete:true,localIds:[],googleIds:['EXIST_A','EXIST_B','MISSING_FIXTURE','ROWLESS_FIXTURE']},{
    list:()=>({complete:true,feeds:[{id:'fixture-feed'}]}),
    read:()=>({id:'fixture-feed',name:'Family fixture',playbackEnabled:false,members:[{source:'google',id:'EXIST_A'},{source:'google',id:'EXIST_B'},{source:'google',id:'MISSING_FIXTURE'},{source:'google',id:'ROWLESS_FIXTURE'}]})});
  const comment=photo=>{const id=decodeURIComponent(photo.url.split('/').pop());return {key:`google:${id}`,comment:id==='EXIST_A'?'PRIVATE_NOTE':'',precondition:'exact-comment-v1'};};
  const google=id=>({cache:id==='ROWLESS_FIXTURE'?null:{id,url:`/api/google-photos/media/${id}?w=2560&h=1440`},media:id==='MISSING_FIXTURE'?{status:'absent'}:{status:'nonempty',stamp:['1','2','3','4','5']}});
  return {service,inventory,comment,google,keys:()=>new Set(['google:EXIST_A']),localIds:()=>new Set(['LOCAL_COLLISION']),calls};
})();

// The same synthetic selection without a configured manual-feed owner.
const unconfiguredPickerReviewFixture = (() => {
  const associations=[];
  return {
  ...pickerReviewFixture, inventory:undefined, calls:{associations},
  google:id=>id==='EXIST_A' ? {cache:null,media:{status:'nonempty',stamp:['1','2','3','4','5']}} : pickerReviewFixture.google(id),
  service:{...pickerReviewFixture.service,
    async withPickerReviewItems(_session,{observeSelected}) {
      return observeSelected(['NEW_FIXTURE','EXIST_A'].map(id=>({id,type:'PHOTO',mediaFile:{baseUrl:`https://lh3.googleusercontent.com/${id}`,mimeType:'image/jpeg'}})));
    },
    appendReviewedNewMediaItems(_items,_session,_epoch,protectedIds) {
      assert(protectedIds.has('EXIST_A'));assert(protectedIds.has('LOCAL_COLLISION'));
      return {rows:[{id:'NEW_FIXTURE'}],reviewIndexes:[1],nonPhotos:0};
    },
    async downloadSyncMediaItems() {},
    associateReviewedExistingMediaItem(item,_session,_epoch,_row,observedDigest) {
      associations.push({id:item.id,observedDigest}); return {id:item.id};
    }
  }
  };
})();

const galleryCases = [
  ['stalled local-cache preview releases feed controls for retry', async ({page,fixture}) => {
    const id='11111111-1111-4111-8111-111111111111', requestId='22222222-2222-4222-8222-222222222222';
    fixture.manualDb.prepare('INSERT INTO manual_feeds (id,name,name_key,request_id,request_hash,playback_enabled) VALUES (?,?,?,?,?,0)')
      .run(id,'Timeout fixture','timeout fixture',requestId,'synthetic');
    fixture.manualDb.prepare('INSERT INTO manual_feed_members (feed_id,ordinal,source,source_id) VALUES (?,0,?,?)')
      .run(id,'google','cache-one');
    fixture.manualControl.cache={'cache-one':'nonempty'};
    const beforeCategory=fixture.state.currentCategory, remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByRole('button',{name:'Review selection',exact:true}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByText('Saved manual feeds',{exact:true}).click();
      const feed=creator.locator('li').filter({hasText:'Timeout fixture'}).first();
      await feed.getByRole('button',{name:'Check references for Timeout fixture'}).click();
      await expect(feed.getByRole('status')).toContainText('1 of 1 references resolved');
      const check=feed.getByRole('button',{name:'Check local cache for Timeout fixture'});
      await expect(check).toBeVisible();
      let stalled;
      await remote.route('**/api/admin/manual-feeds/*/cache',route=>{stalled=route;});
      await check.click();await expect.poll(()=>Boolean(stalled)).toBe(true);
      await remote.clock.fastForward(10001);
      await expect(feed.getByRole('status')).toContainText('Local cache status unavailable.');
      await expect(check).toBeEnabled();
      await stalled.abort().catch(()=>{});await remote.unroute('**/api/admin/manual-feeds/*/cache');
      await check.click();
      await expect(feed.getByRole('status')).toContainText('1 of 1 references have nonempty local cache files');
      assert.equal(fixture.state.currentCategory,beforeCategory,'cache check and retry never select playback');
    } finally {await remote.close();}
  }, undefined, {manualFeeds:true,googlePhotos:[{id:'cache-one',url:'/api/google-photos/media/cache-one?w=2560&h=1440',title:'Cache fixture'}]}],
  ['a row save keeps its failed-announcement warning visible', async ({page,fixture}) => {
    fixture.collections.Fixture[1].loved=true;
    fixture.writePersistedFixture({feeds:structuredClone(fixture.collections),settings:{preserved:true}});
    const remote=await page.context().newPage();
    let refreshes=0, saves=0;
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByRole('button',{name:'Open b',exact:true}).click();
      const editor=remote.getByRole('dialog',{name:'Collection image inspector'}).getByRole('region',{name:'Single-image curation',exact:true});
      await editor.getByText('Edit one observed local row',{exact:true}).click();
      await editor.getByRole('button',{name:'Load / review individual rows'}).click();
      const row=editor.getByLabel('Select observed row'),score=editor.getByLabel('Row score');
      await expect(row).toBeEnabled();await row.selectOption('0');await score.selectOption('7');
      await remote.route('**/api/admin/permanent-gallery?*',route=>{refreshes++;return route.continue();});
      await remote.route('**/api/admin/photo-occurrence',async route=>{
        if(route.request().method()!=='PATCH')return route.continue();
        saves++;
        await route.fulfill({status:200,json:{saved:true,failedAnnouncements:['state-sync']}});
      });
      await editor.getByRole('button',{name:'Save this row'}).click();
      await expect.poll(()=>saves).toBe(1);
      console.log('CONTROL: simulated save returned a failed-announcement warning');
      await expect(editor.getByRole('alert')).toContainText('Saved, but some updates were not announced.');
      await remote.waitForTimeout(300);
      await expect(editor.getByRole('alert')).toBeVisible();
      assert.equal(refreshes,0,'failed announcement must not hide its warning behind a refresh');
    } finally {await remote.close();}
  }],
  ['unavailable Google review closes the blank popup before provider selection', async ({page,fixture}) => {
    const remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Google Photos Picker',exact:true}).click();
      const review=remote.getByRole('region',{name:'Review Google Photos selection'});
      const [popup]=await Promise.all([remote.waitForEvent('popup'),review.getByRole('button',{name:'Choose photos with review'}).click()]);
      await expect(review.getByRole('status')).toContainText('Reviewed import is unavailable. Check manual-feed setup or try again. No photos were selected.');
      await expect.poll(()=>popup.isClosed()).toBe(true);
      await expect(review.getByRole('button',{name:'Choose photos with review'})).toBeVisible();
    } finally {await remote.close();}
  }],
  ['reviewed Google selection discloses unchecked manual feeds', async ({page,fixture}) => {
    const remote=await page.context().newPage(),control=unconfiguredPickerReviewFixture.calls, priorAssociations=control.associations.length;
    await page.context().route('https://photos.google.com/picker/fixture/autoclose',route=>route.fulfill({status:200,contentType:'text/html',body:'<h1>Fixture Picker</h1>'}));
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Google Photos Picker',exact:true}).click();
      const review=remote.getByRole('region',{name:'Review Google Photos selection'});
      await expect(remote.getByText('Quick import requires configured manual feeds; otherwise choose photos with review above.',{exact:false})).toBeVisible();
      const quick=await remote.evaluate(async()=>{const response=await fetch('/api/auth/google/picker',{method:'POST'});return {status:response.status,body:await response.text()};});
      assert.equal(quick.status,409);assert.match(quick.body,/Choose photos with review/);
      const [popup]=await Promise.all([remote.waitForEvent('popup'),review.getByRole('button',{name:'Choose photos with review'}).click()]);
      await expect(popup.getByRole('heading',{name:'Fixture Picker'})).toBeVisible();await popup.close();
      await expect(review).toContainText('a matching reference could point to a selected photo');
      const finish=review.getByRole('button',{name:'Finished choosing photos'});
      await expect(finish).toBeDisabled();
      await review.getByLabel('I understand old manual-feed references cannot be checked.').check();
      await expect(finish).toBeEnabled();await finish.click();
      await expect(review).toContainText('1 photo with no known local history recorded');
      await expect(review).toContainText('old manual-feed references remain unchecked');
      await review.getByRole('button',{name:'Review selection 2'}).click();
      await expect(review.getByAltText('Selected Google photo preview')).toBeVisible();
      await expect(review.getByAltText('Existing local photo preview')).toBeVisible();
      await expect(review).toContainText('Old manual-feed references could point to this source');
      await expect(review).toContainText('Associating creates a pending record');
      await review.getByRole('button',{name:'Associate with existing photo'}).click();
      await expect(review.getByRole('status')).toContainText('Source associated');
      assert.equal(control.associations.length,priorAssociations+1);
      assert.equal(control.associations.at(-1).id,'EXIST_A');
      await review.getByRole('button',{name:'Close review'}).click();
    } finally {await remote.close();await page.context().unroute('https://photos.google.com/picker/fixture/autoclose');}
  }, undefined, {reviewFixture:unconfiguredPickerReviewFixture, observeActivePhoto:true}],
  ['private Picker review adds new items and explicitly compares overlaps', async ({page,fixture}) => {
    const remote=await page.context().newPage(),control=pickerReviewFixture.calls;
    await page.context().route('https://photos.google.com/picker/fixture/autoclose',route=>route.fulfill({status:200,contentType:'text/html',body:'<h1>Fixture Picker</h1>'}));
    try {
      await remote.setViewportSize({width:320,height:720});await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Google Photos Picker',exact:true}).click();
      const review=remote.getByRole('region',{name:'Review Google Photos selection'});
      await expect(review).toContainText('does not perform the older automatic disk cleanup');
      const [popup]=await Promise.all([remote.waitForEvent('popup'),review.getByRole('button',{name:'Choose photos with review'}).click()]);
      await expect(popup.getByRole('heading',{name:'Fixture Picker'})).toBeVisible();await popup.close();
      control.hold=true;
      await review.getByRole('button',{name:'Finished choosing photos'}).click();
      await expect.poll(()=>control.started).toBe(true);
      await expect(review.getByRole('status')).toContainText('Saving selection');
      const socketId=await remote.evaluate(()=>window.__socket.id);
      const previousRevision=await remote.evaluate(()=>window.__state.slideshowRevision);
      fixture.holdBroadcastSync(true);await fixture.select('b');
      await expect.poll(()=>remote.evaluate(()=>window.__state?.activePhoto?.url)).toBe('/fixtures/b.svg');
      assert.equal(await remote.evaluate(()=>window.__state.slideshowRevision),previousRevision,'only a photo hint arrived');
      await expect(remote.getByRole('status').filter({hasText:'Waiting for the current photo update'})).toBeVisible();
      await remote.clock.runFor(1100);
      await expect.poll(()=>remote.evaluate(()=>window.__state?.slideshowRevision)).toBe(fixture.state.slideshowRevision);
      assert.equal(await remote.evaluate(()=>window.__socket.id),socketId,'recovery keeps the Picker socket');
      await expect(review.getByRole('status')).toContainText('Saving selection');
      fixture.holdBroadcastSync(false);control.hold=false;control.release();control.started=false;
      await expect(review).toContainText('1 new photo recorded');await expect(review).toContainText('Downloads are pending');
      control.holdPreview=true;await review.getByRole('button',{name:'Review selection 2'}).click();
      await expect.poll(()=>control.previewStarted).toBe(true);
      const oldLimit=remote.evaluate(()=>new Promise(resolve=>{
        window.__reviewTimeoutProbeArmed=true;
        window.__socket.timeout(15000).emit('synthetic-no-ack',error=>resolve(Boolean(error)));
      }));
      await expect.poll(()=>remote.evaluate(()=>window.__reviewTimeoutProbeArmed===true)).toBe(true);
      await remote.clock.fastForward(16000);assert.equal(await oldLimit,true,'the old 15-second socket deadline actually elapsed');
      await expect(review.getByRole('status')).toContainText('Loading comparison');
      control.holdPreview=false;control.releasePreview();
      await expect(review.getByAltText('Selected Google photo preview')).toBeVisible();await expect(review.getByAltText('Existing local photo preview')).toBeVisible();
      assert.equal(await review.locator('.google-review-previews').evaluate(element=>element.scrollWidth <= element.clientWidth+1),true,'previews fit a narrow viewport');
      await expect(review).toContainText('A private note already exists');await expect(review).toContainText('Family fixture, position 1');
      assert.doesNotMatch(await review.textContent(),/PRIVATE_NOTE|EXIST_A|googleusercontent/);
      control.previewStarted=false;control.holdPreview=true;
      await review.getByRole('button',{name:'Associate with existing photo'}).click();
      await expect.poll(()=>control.previewStarted).toBe(true);await remote.clock.fastForward(16000);
      await expect(review.getByRole('status')).toContainText('Saving selection');
      control.holdPreview=false;control.releasePreview();
      await expect(review).toContainText('Google Photos · retained cache');assert.equal(control.associations.length,1);
      assert.equal(control.associations[0].id,'EXIST_A');assert.match(control.associations[0].observedDigest,/^[a-f0-9]{64}$/);
      await review.getByRole('button',{name:'Skip this selection'}).click();
      await review.getByRole('button',{name:'Review selection 4'}).click();
      await expect(review).toContainText('No previous local image is available to compare');
      const missing=review.getByRole('button',{name:'Associate missing image source'});await expect(missing).toBeDisabled();
      await review.getByLabel('I understand the old image cannot be compared.').check();await missing.click();
      await review.getByRole('button',{name:'Review selection 5'}).click();
      await expect(review).toContainText('No prior Google source record exists');
      await review.getByRole('button',{name:'Associate with existing photo'}).click();
      await review.getByRole('button',{name:'Review selection 6'}).click();
      await expect(review).toContainText('A saved local collection may refer to this Google photo');
      await expect(review.getByRole('button',{name:'Associate with existing photo'})).toHaveCount(0);
      await review.getByRole('button',{name:'Skip this selection'}).click();await expect(review).toContainText('no more selections');
      assert.equal(control.associations.length,3);assert.deepEqual(control.associations[1],{id:'MISSING_FIXTURE',observedDigest:'absent'});
      assert.equal(control.associations[2].id,'ROWLESS_FIXTURE');
      assert.equal(control.batch,1);assert.equal(control.downloads,1);await review.getByRole('button',{name:'Close review'}).click();
      control.uncertain=true;
      const [second]=await Promise.all([remote.waitForEvent('popup'),review.getByRole('button',{name:'Choose photos with review'}).click()]);
      await expect(second.getByRole('heading',{name:'Fixture Picker'})).toBeVisible();await second.close();
      await review.getByRole('button',{name:'Finished choosing photos'}).click();
      await expect(review.getByRole('alert')).toContainText('may have completed');
      assert.equal(control.batch,2);assert.equal(control.downloads,1);assert.equal(control.associations.length,3);
      await review.getByRole('button',{name:'Close review'}).click();
      await expect(review.getByRole('status')).toContainText('Check Gallery');assert.equal(control.batch,2);
      control.uncertain=false;control.hold=true;
      const [third]=await Promise.all([remote.waitForEvent('popup'),review.getByRole('button',{name:'Choose photos with review'}).click()]);
      await expect(third.getByRole('heading',{name:'Fixture Picker'})).toBeVisible();await third.close();
      await review.getByRole('button',{name:'Finished choosing photos'}).click();await expect.poll(()=>control.started).toBe(true);
      await review.getByRole('button',{name:'Close review'}).click();
      await expect(review.getByRole('status')).toContainText('may have completed');control.release();
      await expect.poll(()=>control.finished).toBe(3);assert.equal(control.batch,2);assert.equal(control.downloads,1);assert.equal(control.associations.length,3);
    } finally {fixture.holdBroadcastSync(false);control.release?.();control.releasePreview?.();await remote.close();await page.context().unroute('https://photos.google.com/picker/fixture/autoclose');}
  }, undefined, {reviewFixture:pickerReviewFixture, observeActivePhoto:true}],
  ['pending Google source decision requires explicit fresh review and no automatic replay', async ({page,fixture}) => {
    const remote=await page.context().newPage(), url='/api/google-photos/media/FIXTURE?w=2560&h=1440';
    const revision='a'.repeat(64), requests=[];let pending=true, missing=false, created=false, undoAvailable=true, reads=0, releaseHeld, startedHeld;
    const held=new Promise(resolve=>{releaseHeld=resolve;}),began=new Promise(resolve=>{startedHeld=resolve;});
    await remote.route('**/api/google-photos/**',route=>route.fulfill({status:200,contentType:'image/png',
      body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZ0AAAAASUVORK5CYII=','base64')}));
    await remote.route('**/api/admin/google-photos/review-status',route=>{
      assert.deepEqual(route.request().postDataJSON(),{url});reads++;
      return route.fulfill({status:200,json:pending?{pending:true,revision,...(missing?{missing:true}:{}),...(created?{created:true,undoAvailable}:{})}:{pending:false}});
    });
    await remote.route('**/api/admin/google-photos/review-resolve',async route=>{
      const body=route.request().postDataJSON();assert.equal(body.url,url);assert.equal(body.revision,revision);requests.push(body.choice);
      if(requests.length===1)return route.fulfill({status:409,json:{ok:false}});
      pending=false;
      if(requests.length===4){startedHeld();await held;return route.fulfill({status:200,json:{ok:true}}).catch(()=>{});}
      return route.fulfill(requests.length===2?{status:503,json:{ok:false,uncertain:true}}:{status:200,json:missing?{ok:true,localStatus:'pending',feedStatus:'not-selected'}:{ok:true}});
    });
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library',{exact:true}).selectOption('google-cache');
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 1 of 2');
      await expect(gallery.getByRole('button',{name:'Open Pending fixture',exact:true})).toHaveCount(0);
      await openGalleryFilters(gallery);
      await gallery.getByLabel('Sort images',{exact:true}).selectOption('review');
      const pendingPhoto=gallery.getByRole('button',{name:'Open Pending fixture',exact:true});
      await expect(pendingPhoto).toBeVisible();
      await expect(pendingPhoto).toHaveAccessibleDescription(/Source decision pending/);
      await expect(gallery.locator('.permanent-gallery-grid li').first()).toContainText('Pending fixture');
      await gallery.getByLabel('Library',{exact:true}).selectOption('local:Fixture');
      await expect(gallery.getByLabel('Sort images',{exact:true})).toHaveValue('stored');
      await expect(gallery.getByLabel('Sort images',{exact:true}).locator('option[value="review"]')).toHaveCount(0);
      await expect(gallery.getByRole('button',{name:'Open a',exact:true})).toBeVisible();
      await gallery.getByLabel('Library',{exact:true}).selectOption('google-cache');
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 1 of 2');
      await gallery.getByLabel('Sort images',{exact:true}).selectOption('review');
      await pendingPhoto.click();
      const review=gallery.getByRole('region',{name:'Google source decision'});
      await expect(review).toBeVisible();assert.equal(reads,0);assert.deepEqual(requests,[]);
      await review.getByRole('button',{name:'Review source decision'}).click();
      await expect(review.getByRole('button',{name:'Restore previous source'})).toBeVisible();
      await review.getByRole('button',{name:'Restore previous source'}).click();
      await expect(review.getByRole('alert')).toContainText('changed');assert.equal(reads,1);
      await review.getByRole('button',{name:'Check current status'}).click();
      await review.getByRole('button',{name:'Keep new source'}).click();
      await expect(review.getByRole('alert')).toContainText('may have completed');
      assert.equal(reads,2);assert.deepEqual(requests,['undo','keep']);
      await review.getByRole('button',{name:'Check current status'}).click();
      await expect(review.getByRole('status')).toContainText('No pending decision');assert.equal(reads,3);
      pending=true;await review.getByRole('button',{name:'Refresh Gallery'}).click();
      const refreshed=gallery.getByRole('region',{name:'Google source decision'});
      await refreshed.getByRole('button',{name:'Review source decision'}).click();
      await refreshed.getByRole('button',{name:'Restore previous source'}).click();
      await expect(refreshed.getByRole('status')).toContainText('local image was not changed');
      assert.deepEqual(requests,['undo','keep','undo']);assert.equal(reads,4);
      pending=true;await refreshed.getByRole('button',{name:'Refresh Gallery'}).click();
      const beforeLeave=gallery.getByRole('region',{name:'Google source decision'});
      await beforeLeave.getByRole('button',{name:'Review source decision'}).click();
      await beforeLeave.getByRole('button',{name:'Keep new source'}).click();await began;
      await gallery.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      await expect(beforeLeave).toHaveCount(0);releaseHeld();
      await gallery.getByRole('button',{name:'Open Pending fixture',exact:true}).click();
      const afterLeave=gallery.getByRole('region',{name:'Google source decision'});
      await expect(afterLeave.getByRole('button',{name:'Review source decision'})).toBeVisible();
      assert.equal(reads,5);assert.deepEqual(requests,['undo','keep','undo','keep']);
      await afterLeave.getByRole('button',{name:'Review source decision'}).click();
      await expect(afterLeave.getByRole('status')).toContainText('No pending decision');
      assert.equal(reads,6);assert.deepEqual(requests,['undo','keep','undo','keep']);
      pending=true;missing=true;await afterLeave.getByRole('button',{name:'Refresh Gallery'}).click();
      const missingReview=gallery.getByRole('region',{name:'Google source decision'});
      await missingReview.getByRole('button',{name:'Review source decision'}).click();
      await expect(missingReview).toContainText('old local image is missing');
      await missingReview.getByRole('button',{name:'Keep new source'}).click();
      await expect(missingReview.getByRole('status')).toContainText('Download is pending');
      assert.deepEqual(requests,['undo','keep','undo','keep','keep']);
      pending=true;missing=false;created=true;undoAvailable=false;await missingReview.getByRole('button',{name:'Refresh Gallery'}).click();
      const rowlessReview=gallery.getByRole('region',{name:'Google source decision'});
      await rowlessReview.getByRole('button',{name:'Review source decision'}).click();
      await expect(rowlessReview).toContainText('new record has later edits');
      await rowlessReview.getByText('Remove new source record',{exact:true}).click();
      await expect(rowlessReview).toContainText('manual feed referring to this photo may show it as unavailable');
      await expect(rowlessReview.getByRole('button',{name:'Confirm removal of source record'})).toBeDisabled();
      await rowlessReview.getByRole('button',{name:'Keep new source'}).click();
      await expect(rowlessReview.getByRole('status')).toContainText('Source decision saved');
      assert.deepEqual(requests,['undo','keep','undo','keep','keep','keep']);
      pending=true;undoAvailable=true;await rowlessReview.getByRole('button',{name:'Refresh Gallery'}).click();
      const confirmReview=gallery.getByRole('region',{name:'Google source decision'});
      await confirmReview.getByRole('button',{name:'Review source decision'}).click();
      await expect(confirmReview.locator('details button')).toBeHidden();
      await confirmReview.getByText('Remove new source record',{exact:true}).click();
      await expect(confirmReview).toContainText('references added since the comparison');
      assert.deepEqual(requests,['undo','keep','undo','keep','keep','keep']);
      await confirmReview.getByRole('button',{name:'Confirm removal of source record'}).click();
      await expect(confirmReview.getByRole('status')).toContainText('Source decision saved');
      assert.deepEqual(requests,['undo','keep','undo','keep','keep','keep','undo']);
    } finally { releaseHeld(); await remote.close(); }
  }, undefined, {googlePhotos:[...Array.from({length:25},(_,index)=>({url:`/api/google-photos/media/OTHER${index}?w=2560&h=1440`,title:`Other fixture ${index}`,source:'google_photos',loved:false})),
    {url:'/api/google-photos/media/FIXTURE?w=2560&h=1440',title:'Pending fixture',source:'google_photos',loved:true,
    __luminaGoogleSourceUndoV1:{before:{private:'SYNTHETIC_PRIVATE'}}}]}],
  ['gallery rejects mismatched scope and filter replies without writes', async ({page,fixture}) => {
    fixture.collections.QueryCheck = [{...photo('query-check'),title:'Query check',rating:1,isBroken:true}];
    const before=structuredClone(fixture.collections), writes=[], remote=await page.context().newPage();
    remote.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/') && !['GET','HEAD'].includes(request.method())) writes.push(request.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library',{exact:true}).selectOption('local:QueryCheck');
      await expect(gallery.getByRole('button',{name:'Open Query check',exact:true})).toBeVisible();
      let changed='scope';
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        const response=await route.fetch(), body=await response.json();
        const values={scope:'local:Other',sort:'title',membership:'true',score:'1',exclusion:'broken',q:'other',privateCommentSearch:true};
        body[changed]=values[changed];
        await route.fulfill({response,json:body});
      });
      const errors={scope:'library or sort',sort:'library or sort',membership:'Membership filter',
        score:'Saved-score or exclusion',exclusion:'Saved-score or exclusion',q:'search or page',privateCommentSearch:'Private comment search'};
      for (changed of Object.keys(errors)) {
        const reply=remote.waitForResponse(response=>new URL(response.url()).pathname==='/api/admin/permanent-gallery');
        await gallery.getByRole('button',{name:'Search images',exact:true}).click();
        await reply;
        await expect(gallery.getByRole('alert')).toContainText(errors[changed]);
        // Last-known results may remain visible, but the rejected response is never accepted.
        await expect(gallery.getByRole('button',{name:'Retry collection',exact:true})).toBeVisible();
      }
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      await expect(gallery.getByRole('button',{name:'Open Query check',exact:true})).toBeVisible();
      assert.deepEqual(fixture.collections,before);assert.deepEqual(writes,[]);assert.equal(fixture.persistence.collections.length,0);
    } finally {await remote.close();}
  }],
  ['gallery shortcut finds broken banned photos in the current library without edits', async ({page,fixture}) => {
    fixture.collections.JapanReview = [
      {...photo('review-both'),title:'Review both',rating:1,isBroken:true,loved:true},
      {...photo('review-broken'),title:'Broken only',rating:7,isBroken:true,loved:true},
      {...photo('review-banned'),title:'Banned only',rating:1,loved:true},
      {...photo('review-normal'),title:'Normal',rating:7,loved:true}
    ];
    fixture.collections.OtherReview = [{...photo('review-other'),title:'Other library',rating:1,isBroken:true,loved:true}];
    const before=structuredClone(fixture.collections), writes=[], remote=await page.context().newPage();
    remote.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/') && !['GET','HEAD'].includes(request.method())) writes.push(request.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library',{exact:true}).selectOption('local:JapanReview');
      await gallery.getByRole('searchbox',{name:'Search images'}).fill('Broken only');
      await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await openGalleryFilters(gallery);
      await gallery.getByLabel('Saved score',{exact:true}).selectOption('7');
      await gallery.getByLabel('Minimum saved score',{exact:true}).selectOption('6');
      await gallery.getByRole('button',{name:'Find broken photos with banned rating',exact:true}).click();
      await expect(gallery.getByLabel('Library',{exact:true})).toHaveValue('local:JapanReview');
      await expect(gallery.getByRole('searchbox',{name:'Search images'})).toHaveValue('');
      await expect(gallery.getByLabel('Saved score',{exact:true})).toHaveValue('1');
      await expect(gallery.getByLabel('Minimum saved score',{exact:true})).toHaveValue('any');
      await expect(gallery.getByLabel('Known exclusions',{exact:true})).toHaveValue('broken');
      await expect(gallery.locator('.permanent-gallery-grid > li')).toHaveCount(1);
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        const response=await route.fetch(), body=await response.json(); delete body.exclusion;
        await route.fulfill({response,json:body});
      });
      await gallery.getByRole('button',{name:'Find broken photos with banned rating',exact:true}).click();
      await expect(gallery.getByRole('alert')).toContainText('filter is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      await expect(gallery.locator('.permanent-gallery-grid > li')).toHaveCount(1);
      await gallery.getByRole('button',{name:'Open Review both',exact:true}).click();
      await expect(gallery.getByRole('region',{name:'Playback recovery'}).getByRole('button',{name:'Review recovery'})).toBeVisible();
      assert.deepEqual(fixture.collections,before);assert.deepEqual(writes,[]);assert.equal(fixture.persistence.collections.length,0);
    } finally {await remote.close();}
  }],
  ['gallery confirmed recovery remains visible when a broken filter removes the image', async ({page,fixture}) => {
    const first={...photo('recovered-filtered'),loved:true,rating:1,isBroken:true,title:'Recovered filtered'};
    const second={...photo('remaining-filtered'),loved:true,rating:1,isBroken:true,title:'Remaining filtered'};
    fixture.collections.ReviewRecovery=[first,second];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    const remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library',{exact:true}).selectOption('local:ReviewRecovery');
      await openGalleryFilters(gallery);
      await gallery.getByRole('button',{name:'Find broken photos with banned rating',exact:true}).click();
      await gallery.getByRole('button',{name:'Open Recovered filtered',exact:true}).click();
      const expanded=gallery.getByRole('region',{name:'Expanded collection image'});
      const recovery=expanded.getByRole('region',{name:'Playback recovery'});
      await recovery.getByRole('button',{name:'Review recovery'}).click();
      await recovery.getByLabel('Score when restoring').selectOption('unrated');
      await recovery.getByRole('button',{name:'Restore selected photo'}).click();
      await expect(expanded.getByText('Recovery saved; this photo is no longer on this page.',{exact:true})).toBeVisible();
      assert.equal(fixture.readPersisted().feeds.ReviewRecovery[0].rating,null);
      assert.equal(fixture.readPersisted().feeds.ReviewRecovery[0].isBroken,false);
      assert.deepEqual(fixture.readPersisted().feeds.ReviewRecovery[1],second);
      await expanded.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      await expect(gallery.getByRole('button',{name:'Open Remaining filtered',exact:true})).toBeVisible();
      await expect(gallery.getByRole('button',{name:'Open Recovered filtered',exact:true})).toHaveCount(0);
    } finally { await remote.close(); }
  }],
  ['gallery prior recovery cannot confirm a later curation save', async ({page,fixture}) => {
    fixture.collections.ReviewRecovery=[{...photo('previous-recovery'),loved:true,rating:1,isBroken:true,title:'Previously recovered'}];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    const remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library',{exact:true}).selectOption('local:ReviewRecovery');
      await openGalleryFilters(gallery);
      await gallery.getByRole('button',{name:'Find broken photos with banned rating',exact:true}).click();
      await gallery.getByRole('button',{name:'Open Previously recovered',exact:true}).click();
      const expanded=gallery.getByRole('region',{name:'Expanded collection image'});
      const recovery=expanded.getByRole('region',{name:'Playback recovery'});
      await recovery.getByRole('button',{name:'Review recovery'}).click();
      await recovery.getByRole('button',{name:'Restore selected photo'}).click();
      await expect(expanded.getByText('Recovery saved; this photo is no longer on this page.',{exact:true})).toBeVisible();
      await expanded.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      await gallery.getByLabel('Known exclusions',{exact:true}).selectOption('all');
      await gallery.getByRole('button',{name:'Open Previously recovered',exact:true}).click();
      const editor=expanded.getByRole('region',{name:'Single-image curation'});
      await editor.locator('summary').first().click();
      await expect(editor.getByLabel('Saved score',{exact:true})).toBeEnabled();
      await editor.getByLabel('Saved score',{exact:true}).selectOption('2');
      await editor.getByRole('button',{name:'Save curation',exact:true}).click();
      await expect(expanded.getByText('This image is not on this page.',{exact:false})).toBeVisible();
      await expect(expanded.getByText('Recovery saved; this photo is no longer on this page.',{exact:true})).toHaveCount(0);
      assert.equal(fixture.readPersisted().feeds.ReviewRecovery[0].rating,2);
    } finally {await remote.close();}
  }],
  ['gallery retains confirmed recovery when refreshing results fails', async ({page,fixture}) => {
    fixture.collections.ReviewRecovery=[{...photo('recovery-read-error'),loved:true,rating:1,isBroken:true,title:'Read error recovery'}];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    const remote=await page.context().newPage();
    let failRefresh=false;
    await remote.route('**/api/admin/photo-curation',async route=>{
      if(route.request().method() !== 'PATCH') return route.continue();
      const response=await route.fetch(); failRefresh=true; await route.fulfill({response});
    });
    await remote.route('**/api/admin/permanent-gallery?*',async route=>{
      if(!failRefresh) return route.continue();
      failRefresh=false; await route.fulfill({status:503,contentType:'application/json',body:'{}'});
    });
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library',{exact:true}).selectOption('local:ReviewRecovery');
      await openGalleryFilters(gallery);
      await gallery.getByRole('button',{name:'Find broken photos with banned rating',exact:true}).click();
      await gallery.getByRole('button',{name:'Open Read error recovery',exact:true}).click();
      const expanded=gallery.getByRole('region',{name:'Expanded collection image'});
      const recovery=expanded.getByRole('region',{name:'Playback recovery'});
      await recovery.getByRole('button',{name:'Review recovery'}).click();
      await recovery.getByLabel('Score when restoring').selectOption('unrated');
      await recovery.getByRole('button',{name:'Restore selected photo'}).click();
      await expect(expanded.getByText('Recovery saved; the image page could not be refreshed.',{exact:true})).toBeVisible();
      await expanded.getByRole('button',{name:'Retry image page'}).click();
      await expect(expanded.getByText('Recovery saved; this photo is no longer on this page.',{exact:true})).toBeVisible();
      assert.equal(fixture.readPersisted().feeds.ReviewRecovery[0].rating,null);
    } finally {await remote.close();}
  }],
  ['expanded gallery navigation focuses heading when concurrent removal clamps the next page empty', async ({ page, fixture }) => {
    // Retain the review's49-row/page2/last-image race against the real read-only route.
    fixture.collections.Hidden = Array.from({ length: 49 }, (_, index) => ({
      ...photo(`review-${index}`), loved: true, title: `Review ${index}`
    }));
    const remote = await page.context().newPage();
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    await remote.getByRole('button', { name: 'Gallery', exact: true }).click();
    const gallery = remote.locator('.permanent-gallery');
    await expect(gallery.locator('p[role="status"]')).toContainText('49 images');
    await gallery.getByRole('button', { name: 'Next page', exact: true }).click();
    await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 3');
    await gallery.getByRole('button', { name: 'Open Review 47', exact: true }).click();
    await expect(gallery.getByRole('region', { name: 'Expanded collection image' }).getByRole('heading')).toBeFocused();
    fixture.collections.Hidden = [];
    const collections = JSON.stringify(fixture.collections), state = JSON.stringify(fixture.state);
    const writes = fixture.persistence.collections.length, events = fixture.events.length;
    const response = remote.waitForResponse(res => new URL(res.url()).pathname === '/api/admin/permanent-gallery'
      && new URL(res.url()).searchParams.get('page') === '3');
    await remote.keyboard.press('ArrowRight');
    const clamped = await (await response).json();
    assert.equal(clamped.page, 1); assert.equal(clamped.total, 0); assert.deepEqual(clamped.photos, []);
    await expect(gallery).toContainText('No permanent images yet');
    await expect(gallery.getByRole('region', { name: 'Expanded collection image' })).toContainText('not on this page');
    await expect(gallery.getByRole('region', { name: 'Expanded collection image' }).locator('img')).toHaveCount(0);
    await gallery.getByRole('button', { name: 'Back to Gallery', exact:true }).click();
    await expect(gallery.getByRole('heading', { name: 'Gallery results' })).toBeFocused();
    assert.equal(JSON.stringify(fixture.collections), collections);
    assert.equal(JSON.stringify(fixture.state), state);
    assert.equal(fixture.persistence.collections.length, writes);
    assert.deepEqual(fixture.events.slice(events), []);
    await remote.close();
  }],
  ['gallery explicit recovery unrates a chosen image after uncertain save', async ({ page, fixture }) => {
    const saved = { ...photo('recovery'), loved:true, rating:1, isBroken:true, title:'Saved recovery' };
    fixture.collections.Recovery = [saved];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    const remote = await page.context().newPage();
    const attempts = [];
    let releaseFirst, releaseThird;
    const firstResponse = new Promise(resolve => { releaseFirst = resolve; });
    const thirdResponse = new Promise(resolve => { releaseThird = resolve; });
    await remote.route('**/api/admin/photo-curation', async route => {
      if (route.request().method() === 'PATCH') {
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 1) {
          await firstResponse;
          const response = await route.fetch();
          assert.equal(response.status(),200);
          return route.fulfill({status:503,contentType:'application/json',body:'{}'});
        }
        if (attempts.length === 3) await thirdResponse;
      }
      await route.continue();
    });
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', {name:'Image Feeds', exact:true}).click();
    await remote.getByRole('button', {name:'Gallery', exact:true}).click();
    const gallery = remote.locator('.permanent-gallery');
    await gallery.getByRole('button', {name:'Open Saved recovery', exact:true}).click();
    const expanded = gallery.getByRole('region', {name:'Expanded collection image'});
    const recovery = expanded.getByRole('region', {name:'Playback recovery'});
    await recovery.getByRole('button', {name:'Review recovery'}).click();
    await expect(recovery).toContainText('Saved score: 1');
    assert.equal(attempts.length,0,'review is read-only');
    await recovery.getByLabel('Score when restoring').selectOption('unrated');
    await recovery.getByRole('button', {name:'Restore selected photo'}).click();
    await expect(recovery.getByRole('button', {name:'Saving…'})).toBeDisabled();
    await expanded.getByRole('button', {name:'Back to Gallery', exact:true}).click();
    await gallery.getByRole('button', {name:'Open Saved recovery', exact:true}).click();
    await expect(recovery.getByRole('button', {name:'Saving…'})).toBeDisabled();
    releaseFirst();
    await expect(recovery.getByRole('alert')).toContainText('may have completed');
    assert.equal(fixture.readPersisted().feeds.Recovery[0].rating,null);
    assert.equal(fixture.collections.Recovery[0].rating,null,'the response may be lost after runtime publication');
    await fixture.dispatchCommand({type:'mark-photo-broken',payload:{url:'unrelated-fixture-photo'}});
    await expanded.getByRole('button', {name:'Back to Gallery', exact:true}).click();
    await remote.getByRole('button', {name:'Direct Control', exact:true}).click();
    await remote.getByRole('button', {name:'Image Feeds', exact:true}).click();
    await remote.getByRole('button', {name:'Gallery', exact:true}).click();
    await gallery.getByRole('button', {name:'Open Saved recovery', exact:true}).click();
    await expect(recovery.getByRole('alert')).toContainText('may have completed');
    await recovery.getByRole('button', {name:'Retry identical save'}).click();
    await expect.poll(() => attempts.length).toBe(2);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.deepEqual(attempts[0].patch,{isBroken:false,rating:null});
    assert.equal(fixture.collections.Recovery[0].rating,null);
    assert.equal(fixture.collections.Recovery[0].isBroken,false);
    assert.equal(fixture.readPersisted().feeds.Recovery[0].loved,true);
    await fixture.dispatchCommand({type:'mark-photo-broken',payload:{url:saved.url}});
    await expanded.getByRole('button', {name:'Back to Gallery', exact:true}).click();
    await remote.getByRole('button', {name:'Direct Control', exact:true}).click();
    await remote.getByRole('button', {name:'Image Feeds', exact:true}).click();
    await remote.getByRole('button', {name:'Gallery', exact:true}).click();
    await gallery.getByRole('button', {name:'Open Saved recovery', exact:true}).click();
    await recovery.getByRole('button', {name:'Review latest'}).click();
    await recovery.getByRole('button', {name:'Restore selected photo'}).click();
    await expanded.getByRole('button', {name:'Back to Gallery', exact:true}).click();
    await remote.getByRole('button', {name:'Direct Control', exact:true}).click();
    await remote.getByRole('button', {name:'Image Feeds', exact:true}).click();
    await remote.getByRole('button', {name:'Gallery', exact:true}).click();
    await gallery.getByRole('button', {name:'Open Saved recovery', exact:true}).click();
    releaseThird();
    await expect.poll(()=>fixture.collections.Recovery[0].isBroken).toBe(false);
    await expect(expanded).not.toContainText('Marked broken');
    await remote.close();
  }],
  ['gallery recovery keeps an uncertain-save conflict visible after the broken flag clears', async ({page,fixture}) => {
    const saved={...photo('conflicted-recovery'),loved:true,rating:1,isBroken:true,title:'Conflicted recovery'};
    fixture.collections.Recovery=[saved,{...photo('other-recovery'),loved:true,rating:1,isBroken:true,title:'Other recovery'}];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    const remote=await page.context().newPage();
    let attempts=0, failReview=false;
    await remote.route('**/api/admin/photo-curation**',async route=>{
      if(route.request().method()!=='PATCH') {
        if(failReview) {
          const mode=failReview;failReview=false;
          if(mode==='uneditable') {
            const response=await route.fetch(), value=await response.json();
            return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...value,editable:false,reason:'Fixture owner unavailable.'})});
          }
          return route.fulfill({status:503,body:'unavailable'});
        }
        return route.continue();
      }
      attempts += 1;
      if(attempts===1) {
        const response=await route.fetch(); assert.equal(response.status(),200);
        return route.fulfill({status:503,contentType:'application/json',body:'{}'});
      }
      return route.fulfill({status:409,contentType:'application/json',body:'{}'});
    });
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
    await remote.getByRole('button',{name:'Gallery',exact:true}).click();
    const gallery=remote.locator('.permanent-gallery');
    await gallery.getByRole('button',{name:'Open Conflicted recovery'}).click();
    let expanded=gallery.getByRole('region',{name:'Expanded collection image'});
    let recovery=expanded.getByRole('region',{name:'Playback recovery'});
    await recovery.getByRole('button',{name:'Review recovery'}).click();
    await recovery.getByLabel('Score when restoring').selectOption('unrated');
    await recovery.getByRole('button',{name:'Restore selected photo'}).click();
    await expect(recovery.getByRole('alert')).toContainText('may have completed');
    assert.equal(fixture.readPersisted().feeds.Recovery[0].rating,null);
    await expanded.getByRole('button',{name:'Back to Gallery',exact:true}).click();
    await gallery.getByRole('button',{name:'Open Conflicted recovery'}).click();
    expanded=gallery.getByRole('region',{name:'Expanded collection image'});
    recovery=expanded.getByRole('region',{name:'Playback recovery'});
    await recovery.getByRole('button',{name:'Retry identical save'}).click();
    await expect(recovery.getByRole('alert')).toContainText('may already have completed');
    failReview=true;
    await recovery.getByRole('button',{name:'Review latest'}).click();
    await expect(recovery.getByRole('alert')).toContainText('latest review is unavailable');
    await expect(recovery.getByRole('alert')).toContainText('may already have completed');
    failReview='uneditable';
    await recovery.getByRole('button',{name:'Review latest'}).click();
    await expect(recovery.getByText('Fixture owner unavailable.')).toBeVisible();
    await expect(recovery.getByText(/may already have completed/)).toBeVisible();
    await expanded.getByRole('button',{name:'Back to Gallery',exact:true}).click();
    await gallery.getByRole('button',{name:'Open Other recovery'}).click();
    const other=gallery.getByRole('region',{name:'Expanded collection image'}).getByRole('region',{name:'Playback recovery'});
    await expect(other.getByRole('button',{name:'Review recovery'})).toBeDisabled();
    await gallery.getByRole('region',{name:'Expanded collection image'}).getByRole('button',{name:'Back to Gallery',exact:true}).click();
    await gallery.getByRole('button',{name:'Open Conflicted recovery'}).click();
    await recovery.getByRole('button',{name:'Review latest'}).click();
    await expect(recovery).toContainText('Saved score: unrated');
    assert.equal(fixture.readPersisted().feeds.Recovery[0].rating,null);
    await remote.close();
  }],
  ['gallery explicit recovery lets the user discard an unreachable uncertain retry', async ({page,fixture}) => {
    const saved={...photo('removed-recovery'),loved:true,rating:1,isBroken:true,title:'Removed recovery'};
    fixture.collections.Recovery=[saved];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    const remote=await page.context().newPage();
    await remote.route('**/api/admin/photo-curation',async route=>{
      if(route.request().method()==='PATCH') return route.fulfill({status:503,contentType:'application/json',body:'{}'});
      return route.continue();
    });
    await remote.goto(fixture.url+'/?mode=remote');
    await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
    await remote.getByRole('button',{name:'Gallery',exact:true}).click();
    const gallery=remote.locator('.permanent-gallery');
    await gallery.getByRole('button',{name:'Open Removed recovery'}).click();
    const expanded=gallery.getByRole('region',{name:'Expanded collection image'});
    const recovery=expanded.getByRole('region',{name:'Playback recovery'});
    await recovery.getByRole('button',{name:'Review recovery'}).click();
    await recovery.getByRole('button',{name:'Restore selected photo'}).click();
    await expect(recovery.getByRole('alert')).toContainText('may have completed');
    await expanded.getByRole('button',{name:'Back to Gallery',exact:true}).click();
    fixture.collections.Recovery=[];
    fixture.writePersistedFixture({...fixture.readPersisted(),feeds:fixture.collections});
    await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
    await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
    await remote.getByRole('button',{name:'Gallery',exact:true}).click();
    const resolve=gallery.getByText('Resolve an unconfirmed photo recovery');
    await resolve.click();
    await expect(gallery).toContainText('does not undo anything');
    await gallery.getByRole('button',{name:'Discard unconfirmed retry details'}).click();
    await expect(resolve).toHaveCount(0);
    await remote.close();
  }],
  ['permanent gallery pages a large hidden collection on narrow keyboard UI without mutations', async ({ page, fixture }) => {
    fixture.collections.Hidden = Array.from({ length: 1501 }, (_, index) => ({
      ...photo(index === 1 ? 'broken' : `gallery-${index}`), loved: true,
      rating: index === 1 ? 1 : null, isBroken: index === 1, title: `Saved ${index}`
    }));
    fixture.collections.Duplicate = [fixture.collections.Hidden[0], { ...photo('temporary'), loved: false }];
    const remote = await page.context().newPage();
    await remote.setViewportSize({ width: 320, height: 720 });
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    const before = JSON.stringify(fixture.collections), active = fixture.state.activePhoto.url;
    const writes = fixture.persistence.collections.length, events = fixture.events.length;
    await remote.getByRole('button', { name: 'Gallery', exact: true }).click();
    const gallery = remote.locator('.permanent-gallery');
    await expect(gallery.locator('p[role="status"]')).toContainText('1501 images');
    await expect(gallery.locator('.permanent-gallery-grid > li')).toHaveCount(24);
    await expect(gallery).toContainText('Marked broken');
    const first = gallery.getByRole('button', { name: 'Open Saved 0', exact: true });
    await first.focus(); await remote.keyboard.press('Enter');
    const expanded = gallery.getByRole('region', { name: 'Expanded collection image' });
    await expect(expanded.getByRole('heading')).toBeFocused();
    await remote.keyboard.press('ArrowRight');
    await expect(expanded.locator('.gallery-media').getByRole('status')).toContainText('Image unavailable');
    await expect(expanded).toContainText('Banned rating');
    await remote.keyboard.press('ArrowLeft'); await remote.keyboard.press('Escape');
    await expect(first).toBeFocused();
    await gallery.getByRole('button', { name: 'Next page', exact: true }).click();
    await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 63');
    await expect(gallery.getByRole('heading', { name: 'Gallery results' })).toBeFocused();
    await expect(gallery.getByRole('button', { name: 'Open Saved 24', exact: true })).toBeVisible();
    await gallery.getByRole('button', { name: 'Previous page', exact: true }).click();
    await expect(gallery.locator('p[role="status"]')).toContainText('Page 1 of 63');
    await gallery.getByRole('button', { name: 'Open Saved 23', exact: true }).click();
    await remote.keyboard.press('ArrowRight');
    await expect(expanded.getByRole('heading')).toContainText('Saved 24');
    await remote.keyboard.press('ArrowLeft');
    await expect(expanded.getByRole('heading')).toContainText('Saved 23');
    await remote.keyboard.press('Escape');
    await expect(gallery.getByRole('button', { name: 'Open Saved 23', exact: true })).toBeFocused();
    for (const width of [320, 375, 1280]) {
      await remote.setViewportSize({ width, height: 720 });
      assert.ok(await remote.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No horizontal overflow');
      const bounds = await first.boundingBox(); assert.ok(bounds.height >= 44);
      await remote.screenshot({ path: path.join(captureDirectory, `permanent-gallery-${width}.png`) });
    }
    assert.equal(JSON.stringify(fixture.collections), before); assert.equal(fixture.state.activePhoto.url, active);
    assert.equal(fixture.persistence.collections.length, writes);
    assert.equal(fixture.events.slice(events).filter(row => ['mark-photo-broken', 'next-photo', 'patch-state'].includes(row.event)).length, 0);
    await remote.close();
  }],
  ['gallery errors, malformed data, retry, empty and stale completion are local', async ({ page, fixture }) => {
    fixture.collections.Hidden = Array.from({ length: 30 }, (_, index) => ({ ...photo(`saved-${index}`), loved: true }));
    const remote = await page.context().newPage();
    await remote.goto(fixture.url + '/?mode=remote');
    await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    let mode = 'error', delayed;
    await remote.route('**/api/admin/permanent-gallery?*', async route => {
      if (mode === 'error') return route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } });
      if (mode === 'malformed') return route.fulfill({ json: {} });
      if (mode === 'delay') { delayed = route; return; }
      return route.continue();
    });
    const toggle = remote.getByRole('button', { name: 'Gallery', exact: true });
    await toggle.click(); const gallery = remote.locator('.permanent-gallery');
    await expect(gallery.getByRole('alert')).toContainText('could not be loaded');
    mode = 'malformed'; await gallery.getByRole('button', { name: 'Retry collection' }).click();
    await expect(gallery.getByRole('alert')).toContainText('Invalid permanent');
    mode = 'ready'; await gallery.getByRole('button', { name: 'Retry collection' }).click();
    await expect(gallery.locator('p[role="status"]')).toContainText('30 images');
    mode = 'delay'; await gallery.getByRole('button', { name: 'Next page', exact: true }).click();
    await expect(gallery.locator('p[role="status"]').filter({hasText:'Loading gallery'})).toContainText('Loading');
    await expect.poll(() => Boolean(delayed)).toBe(true);
    await toggle.click(); mode = 'ready'; await toggle.click();
    await expect(gallery.locator('p[role="status"]')).toContainText('Page 1 of 2');
    await delayed.fulfill({ json: { page: 2, pageSize: 24, pages: 2, total: 30,
      photos: Array.from({ length: 6 }, (_, index) => ({ url: `/fixtures/stale-${index}.svg`, title: 'STALE', pool: 'Hidden', exclusions: [] })) } }).catch(() => {});
    await expect(gallery).not.toContainText('STALE');
    fixture.collections.Hidden = []; await toggle.click(); await toggle.click();
    await expect(gallery).toContainText('No permanent images yet');
    await remote.close();
  }]
];

const headerGeometry = () => {
  const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
  const brand=rect(document.querySelector('.remote-brand')||document.querySelector('.remote-header'));
  const control=rect([...document.querySelectorAll('button')].find(el=>el.textContent.includes('Switch to TV View')));
  const container=rect(document.querySelector('.remote-header'));
  const button=[...document.querySelectorAll('button')].find(el=>el.textContent.includes('Switch to TV View'));
  return {viewport:innerWidth,scroll:document.documentElement.scrollWidth,brand,control,container,
    text:[...document.querySelectorAll('.remote-header h1,.remote-status span')].map(el=>({...rect(el),scroll:el.scrollWidth,client:el.clientWidth})),
    hit:button.contains(document.elementFromPoint(control.x+control.width/2,control.y+control.height/2)),
    overlap:Math.min(brand.right,control.right)-Math.max(brand.x,control.x)>1&&Math.min(brand.bottom,control.bottom)-Math.max(brand.y,control.y)>1};
};
async function runHeaderCase(browser) {
  await withFixture(browser,async({page,fixture})=>{
    await page.goto(fixture.url+'/?mode=remote');
    await expect(page.getByRole('heading',{name:'LUMINA LINK'})).toBeVisible();
    const measurements=[];
    const check=async(label,width,height=900)=>{
      await page.setViewportSize({width,height});
      const g=await page.evaluate(headerGeometry);measurements.push({label,...g});
      await page.screenshot({path:path.join(captureDirectory,`header-${label}-${width}.png`)});
      if(process.env.LUMINA_HEADER_BASELINE!=='1'){
        assert.equal(g.overlap,false,`brand/switch collision ${label} ${width}`);
        assert(g.scroll<=width+1,`horizontal overflow ${label}`);
        for(const b of [g.brand,g.control])assert(b.x>=-1&&b.right<=width+1&&b.y>=0,`header edges ${label}`);
        assert(g.control.width>=44&&g.control.height>=44,'mode target >=44px');
        assert(g.brand.x>=g.container.x-1&&g.brand.right<=g.container.right+1&&g.control.x>=g.container.x-1&&g.control.right<=g.container.right+1,'actual containing width');
        assert(g.text.every(t=>t.x>=g.container.x-1&&t.right<=g.container.right+1&&t.scroll<=t.client+1),'header text is not clipped');
        assert(g.hit,'mode switch receives pointer hit');
      }
    };
    for(const width of [320,375,1280])await check('default',width);
    fs.writeFileSync(path.join(captureDirectory,'header-default.json'),JSON.stringify(measurements,null,2));
    if(process.env.LUMINA_HEADER_BASELINE==='1')return;
    await page.getByRole('button',{name:'System',exact:true}).click();
    const weight=page.getByRole('combobox',{name:'Unrated playback weight',exact:true});
    await weight.selectOption('4');await weight.focus();
    await check('draft',320);await expect(weight).toHaveValue('4');await expect(weight).toBeFocused();
    await expect(page.getByRole('button',{name:'Save weight',exact:true})).toBeEnabled();
    await page.evaluate(()=>window.__socket.disconnect());
    await expect(page.locator('.remote-status')).toContainText('SEARCHING');
    await check('disconnected',375);await expect(weight).toHaveValue('4');
    // Stress presentation only, not a new connection status or persisted setting.
    await page.locator('.remote-status span').evaluate(el=>{el.textContent='SEARCHING FOR A VERY LONG TELEVISION CLIENT STATUS WITH UNBROKENLABEL'.repeat(2);});
    await check('long-status',320);
    await page.locator('.remote-header').evaluate(el=>{el.style.maxWidth='288px';});
    await check('narrow-container',1280);
    await page.locator('.remote-header').evaluate(el=>{el.style.maxWidth='';});
    await page.evaluate(()=>{document.documentElement.style.fontSize='200%';});
    await check('text-200',320);
    await page.evaluate(()=>{document.documentElement.style.fontSize='';window.__socket.connect();});
    await expect(page.locator('.remote-status')).toContainText('CONNECTED');
    const switcher=page.getByRole('button',{name:'Switch to TV View',exact:false});
    await switcher.focus();await page.keyboard.press('Enter');
    await expect(page.locator('.lumina-tv-container')).toBeVisible();
    const back=page.getByRole('button',{name:'Switch to Remote',exact:false});
    await expect(back).toBeVisible();await expect(back).toBeFocused();const box=await back.boundingBox();assert(box.height>=44);
    await back.focus();await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{name:'LUMINA LINK'})).toBeVisible();
    await expect(page.getByRole('button',{name:'Switch to TV View',exact:false})).toBeFocused();
    await page.getByRole('button',{name:'Image Feeds',exact:true}).focus();await page.keyboard.press('Enter');
    await expect(page.getByRole('button',{name:'Gallery',exact:true})).toBeVisible();
    for(const theme of ['Zen Retreat','Cosmic Night','Art Museum','Cyberpunk Rain']){
      fixture.state.theme=theme;fixture.broadcastStateSync();
      await expect.poll(()=>page.locator('.lumina-app').evaluate(el=>getComputedStyle(el).getPropertyValue('--accent-color'))).toBe({'Zen Retreat':'#10b981','Cosmic Night':'#6366f1','Art Museum':'#e7e5e4','Cyberpunk Rain':'#ec4899'}[theme]);
    }
    assert.equal(fixture.count('patch-state'),0,'header reflow/modes never save the draft or settings');
    fs.writeFileSync(path.join(captureDirectory,'header-qualified.json'),JSON.stringify(measurements,null,2));
  });
  console.log('PASS: responsive header geometry, status/draft reflow and keyboard modes');
}

async function galleryExperienceFixture(browser, run) {
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Library=Array.from({length:49},(_,i)=>({...photo(`browse-${i}`,i%3===0?'portrait':'landscape'),
      loved:true,title:i%7===0?'A long saved-image title with meaningful attribution and an unbrokenword'.repeat(3):`Browse ${i}`,
      author:i%2===0?'Fixture artist':'',rating:i===2?1:null,isBroken:i===2}));
    const remote=await page.context().newPage();
    await remote.route('**/fixtures/browse-*.svg',route=>{
      const i=Number(new URL(route.request().url()).pathname.match(/browse-(\d+)/)[1]);
      if(i===2)return route.fulfill({status:404,body:''});
      return route.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="${i%3===0?960:360}"><rect width="640" height="960" fill="${i%2?'#596b7b':'#70595d'}"/><text x="20" y="70" fill="white" font-size="40">Image ${i}</text></svg>`});
    });
    await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
    await remote.getByRole('button',{name:'Gallery',exact:true}).click();
    const gallery=remote.locator('.permanent-gallery');await expect(gallery.locator('.permanent-gallery-grid > li')).toHaveCount(24);
    const before=JSON.stringify(fixture.collections),writes=fixture.persistence.collections.length,active=fixture.state.activePhoto.url;
    await run({remote,gallery,fixture});
    assert.deepEqual(fixture.collections,JSON.parse(before));assert.equal(fixture.persistence.collections.length,writes);assert.equal(fixture.state.activePhoto.url,active);
    await remote.close();
  });
}
async function runGalleryPrototypes(browser){
  await galleryExperienceFixture(browser,async({remote,gallery})=>{
    await gallery.locator('img').evaluateAll(imgs=>imgs.forEach(img=>{img.loading='eager';}));
    await expect.poll(()=>gallery.locator('img').evaluateAll(imgs=>imgs.every(img=>img.complete))).toBe(true);
    const rows=[];
    for(const layout of ['regular','justified']){
      const style=await remote.addStyleTag({content:`.permanent-gallery-grid {${layout==='regular'?'display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,160px),1fr));':'display:flex;flex-wrap:wrap;'}gap:16px;}.permanent-gallery-grid .gallery-media{aspect-ratio:${layout==='regular'?'4 / 3':'auto'};display:block;}.permanent-gallery-grid img{position:static;height:auto;aspect-ratio:${layout==='regular'?'4 / 3':'auto'};object-fit:contain;}.permanent-gallery-grid button span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}`});
      if(layout==='justified')await gallery.locator('.permanent-gallery-grid > li').evaluateAll(items=>items.forEach(item=>{const img=item.querySelector('img'),ratio=img?.naturalWidth/img?.naturalHeight||4/3;item.style.flex=`${ratio} 1 ${150*ratio}px`;}));
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:900});await gallery.scrollIntoViewIfNeeded();
        const geometry=await gallery.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,gridHeight:el.querySelector('ul').getBoundingClientRect().height,items:el.querySelectorAll('li').length}));
        rows.push({layout,viewport:width,...geometry});await remote.screenshot({path:path.join(captureDirectory,`prototype-${layout}-${width}.png`)});
      }
      await style.evaluate(el=>el.remove());await gallery.locator('li').evaluateAll(items=>items.forEach(item=>item.removeAttribute('style')));
    }
    fs.writeFileSync(path.join(captureDirectory,'gallery-prototypes.json'),JSON.stringify(rows,null,2));
  });console.log('PASS: built regular and justified gallery prototypes compared');
}

// Measure component edges, not document-bottom scroll or stylesheet literals.
async function openGalleryOptions(gallery) {
  const options=gallery.locator('.gallery-options');
  if(!await options.evaluate(el=>el.open))await options.locator(':scope > summary').press('Enter');
}
async function openGalleryFilters(gallery) {
  const filters=gallery.locator('.gallery-filters');
  if(!await filters.evaluate(el=>el.open))await filters.locator(':scope > summary').press('Enter');
}

const galleryUxGeometry = el => {
  const rect=e=>{const b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height,bottom:b.bottom};};
  const first=el.querySelector('.permanent-gallery-grid .gallery-media'),box=rect(el),f=rect(first);
  const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&[...el.querySelectorAll('details:not([open])')].every(d=>!d.contains(e)||d.querySelector(':scope > summary')?.contains(e));
  return {width:innerWidth,height:innerHeight,gallery:box,firstImage:f,firstImageOffset:f.y-box.y,
    visibleImages:[...el.querySelectorAll('.permanent-gallery-grid .gallery-media')].filter(e=>{const r=rect(e);return r.y<innerHeight&&r.bottom>0;}).length,
    fullyVisibleImages:[...el.querySelectorAll('.permanent-gallery-grid .gallery-media')].filter(e=>{const r=rect(e);return r.y>=0&&r.bottom<=innerHeight;}).length,
    controlsBeforeImages:[...el.querySelectorAll('button,select,input,summary')].filter(e=>!e.closest('.permanent-gallery-grid,.permanent-gallery-dialog')&&visible(e)&&rect(e).y<f.y).length};
};

async function runGalleryUx(browser) {
  const old=process.env.LUMINA_GALLERY_UX_OLD==='1',measurements=[];
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Other=[{...photo('ux-0'),title:'Other duplicate',loved:false},{...photo('other-view'),title:'Another library image',loved:false}];
    const original=structuredClone(fixture.collections),remote=await page.context().newPage(),reads=[],writes=[];
    remote.on('request',r=>{const u=new URL(r.url());if(u.pathname==='/api/admin/permanent-gallery')reads.push(u.search);if(!['GET','HEAD'].includes(r.method())&&!u.pathname.startsWith('/socket.io/'))writes.push(r.method()+' '+u.pathname);});
    try {
      await remote.setViewportSize({width:320,height:850});await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const toggle=remote.getByRole('button',{name:old?'Permanent Collection Gallery':'Gallery',exact:true});
      await expect(toggle).toBeVisible();const entry=await toggle.boundingBox();assert(entry.y<500&&entry.height>=44,'Gallery entry is visible without browsing another panel');
      await toggle.focus();await remote.keyboard.press('Enter');
      const gallery=remote.locator('.permanent-gallery'),grid=gallery.locator('.permanent-gallery-grid');
      await expect(grid.locator(':scope > li')).toHaveCount(24);await remote.clock.runFor(32);
      if(!old)await expect(gallery.getByLabel('Library',{exact:true})).toHaveValue('permanent');
      const baseline=process.env.LUMINA_GALLERY_UX_BASELINE?JSON.parse(fs.readFileSync(process.env.LUMINA_GALLERY_UX_BASELINE)):null;
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:850});await gallery.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
        const geometry=await gallery.evaluate(galleryUxGeometry);measurements.push(geometry);
        fs.writeFileSync(path.join(captureDirectory,'gallery-ux-measurements.json'),JSON.stringify(measurements,null,2));
        await remote.screenshot({path:path.join(captureDirectory,'gallery-ux-'+width+'.png')});
        assert(geometry.firstImageOffset<=520,'photos start within first screen, independent of entry wording '+JSON.stringify(geometry));
        assert(geometry.visibleImages>=2,'at least two thumbnails visible on first screen');assert(geometry.fullyVisibleImages>=1,'at least one complete thumbnail is above fold');assert(geometry.controlsBeforeImages<=10,'no default wall of secondary controls');
        if(baseline){const prior=baseline.find(m=>m.width===width);assert(prior.firstImageOffset-geometry.firstImageOffset>=(width<500?500:150),'actual first-image improvement');assert(geometry.controlsBeforeImages<prior.controlsBeforeImages,'fewer default pre-image controls');}
        assert(await gallery.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'whole Gallery has no horizontal overflow');
        for(const target of await gallery.locator('.gallery-query-primary button,.gallery-query-primary input,.gallery-query-primary select,.gallery-toolbar > details > summary,.gallery-selection-toolbar button').all()){
          if(!await target.isVisible())continue;const b=await target.boundingBox();assert(b.width>=44&&b.height>=44,'full keyboard/touch target');
        }
      }
      await remote.setViewportSize({width:320,height:850});
      const scope=gallery.getByLabel('Library',{exact:true}),query=gallery.getByRole('searchbox',{name:'Search images',exact:true});
      const filters=gallery.locator('.gallery-filters'),options=gallery.locator('.gallery-options');
      await expect(filters).not.toHaveAttribute('open','');await expect(options).not.toHaveAttribute('open','');await expect(gallery.getByLabel('Sort images')).not.toBeVisible();
      await openGalleryFilters(gallery);
      const yearDraft=filters.getByLabel('Google creation year (UTC)',{exact:true});
      const readsBeforeYearDraft=reads.length;
      await yearDraft.fill('2024');
      await filters.locator(':scope > summary').press('Enter');
      await expect(filters).not.toHaveAttribute('open','');
      const activeQuery=gallery.locator('[aria-label="Applied gallery query"]');
      await expect(activeQuery).toContainText('Year draft not applied.');
      await expect(gallery.getByRole('button',{name:'Reset search and filters',exact:true})).toBeVisible();
      assert.equal(reads.length,readsBeforeYearDraft,'an unapplied year draft does not query the gallery');
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();
      await expect(activeQuery).toHaveCount(0);
      await openGalleryFilters(gallery);await expect(yearDraft).toHaveValue('');
      await filters.locator(':scope > summary').press('Enter');
      console.log('CONTROL: collapsed unapplied year draft remains visible and can be reset');
      await scope.selectOption('local:Fixture');await expect(gallery.locator('p[role="status"]')).toContainText('80 images');
      const beforeTyping=reads.length;await query.fill('Gallery photo 007');await remote.clock.runFor(50);assert.equal(reads.length,beforeTyping,'typing does not launch a query');
      await query.press('Enter');await expect(grid.locator(':scope > li')).toHaveCount(1);await expect(gallery.locator('[aria-label="Applied gallery query"]')).toContainText('Search: Gallery photo 007');
      await expect(filters).not.toHaveAttribute('open','');await expect(gallery.getByRole('button',{name:'Reset search and filters',exact:true})).toBeVisible();
      const checkbox=gallery.getByRole('checkbox',{name:'Select Gallery photo 007',exact:true}),open=gallery.getByRole('button',{name:'Open Gallery photo 007',exact:true});
      const historyBefore=await remote.evaluate(()=>({state:JSON.stringify(history.state),length:history.length}));
      await checkbox.focus();await remote.keyboard.press('Space');await expect(checkbox).toBeChecked();await expect(gallery.getByRole('dialog')).toHaveCount(0);
      assert.deepEqual(await remote.evaluate(()=>({state:JSON.stringify(history.state),length:history.length})),historyBefore,'select is not open/history');
      await open.scrollIntoViewIfNeeded();await open.focus();const beforeInspector=await remote.evaluate(()=>scrollY);await open.press('Enter');const dialog=gallery.getByRole('dialog',{name:'Collection image inspector'});
      await expect(dialog.getByRole('heading')).toBeFocused();await expect(dialog.getByRole('region',{name:'Expanded collection image'})).toContainText('Gallery photo 007');
      await remote.screenshot({path:path.join(captureDirectory,'gallery-ux-inspector-320.png')});
      await remote.keyboard.press('Escape');await expect.poll(()=>remote.evaluate(()=>Boolean(history.state?.luminaGalleryInspector))).toBe(false);await remote.clock.runFor(32);await expect(open).toBeFocused();assert(Math.abs(await remote.evaluate(()=>scrollY)-beforeInspector)<=2,'inspector restores exact Gallery scroll');
      await expect(scope).toHaveValue('local:Fixture');await expect(query).toHaveValue('Gallery photo 007');await expect(checkbox).toBeChecked();
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();await expect(grid.locator(':scope > li')).toHaveCount(24);
      const anchor=gallery.getByRole('button',{name:'Open Gallery photo 019',exact:true});
      await anchor.scrollIntoViewIfNeeded();await anchor.focus();const anchorScroll=await remote.evaluate(()=>scrollY);await anchor.press('Enter');
      const imageHeading=dialog.getByRole('heading');await expect(imageHeading).toContainText('Gallery photo 019');
      for(const selector of ['.gallery-image-facts > summary','.photo-curation-disclosure > summary[aria-controls]','.photo-comment-disclosure > summary']){
        await dialog.locator(selector).focus();await remote.keyboard.press('ArrowRight');await remote.keyboard.press('ArrowLeft');
        await expect(imageHeading).toContainText('Gallery photo 019');
      }
      await imageHeading.focus();await remote.keyboard.press('ArrowRight');await expect(imageHeading).toContainText('Gallery photo 020');
      await imageHeading.focus();await remote.keyboard.press('ArrowLeft');await expect(imageHeading).toContainText('Gallery photo 019');
      await dialog.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      await expect.poll(()=>remote.evaluate(()=>Boolean(history.state?.luminaGalleryInspector))).toBe(false);await remote.clock.runFor(32);
      await expect(anchor).toBeFocused();assert(Math.abs(await remote.evaluate(()=>scrollY)-anchorScroll)<=2,'Back button restores the opened card anchor');
      await filters.locator(':scope > summary').press('Enter');await openGalleryFilters(gallery);await gallery.getByLabel('Sort images').selectOption('title-desc');await filters.getByLabel('Saved score',{exact:true}).selectOption('10');
      await filters.locator(':scope > summary').press('Enter');await expect(gallery.locator('[aria-label="Applied gallery query"]')).toContainText('Sort: Title Z–A');await expect(gallery.locator('[aria-label="Applied gallery query"]')).toContainText('Score: 10');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 4');
      const second=grid.getByRole('checkbox').first();await second.check();const counts=gallery.locator('[aria-label="Temporary selection counts"]');await expect(counts).toContainText('2 selected');
      const beforeReview=reads.length,review=gallery.getByRole('button',{name:'Review selection',exact:true});await review.focus();await remote.keyboard.press('Enter');
      const selected=gallery.getByRole('list',{name:'Selected observations',exact:true});await expect(selected.locator('li')).toHaveCount(2);await expect(selected).toContainText('Gallery photo 007');assert.equal(await selected.locator('img').count(),0,'review never loads original images');assert.equal(reads.length,beforeReview,'review has no network effect');
      await remote.screenshot({path:path.join(captureDirectory,'gallery-ux-review-320.png')});
      await gallery.getByRole('button',{name:'Remove selection 1',exact:true}).press('Enter');await expect(gallery.getByRole('heading',{name:'Selected images',exact:true})).toBeFocused();await expect(counts).toContainText('1 selected');
      await gallery.getByRole('button',{name:'Clear selection',exact:true}).click();await expect(counts).toContainText('0 selected');await expect(selected.locator('li')).toHaveCount(0);assert.equal(reads.length,beforeReview);
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();await expect(review).toBeFocused();await expect(selected).toHaveCount(0);await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 4');
      // Preserve selection/context while old results are deliberately inert after a failed read.
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();await expect(grid.locator(':scope > li')).toHaveCount(24);await grid.getByRole('checkbox').first().check();
      await options.locator(':scope > summary').press('Enter');let held,hold=true;
      await remote.route('**/api/admin/permanent-gallery?*',route=>hold?(held=route):route.continue());
      await openGalleryOptions(gallery);await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();await expect.poll(()=>Boolean(held)).toBe(true);await expect(grid.getByRole('checkbox').first()).toBeDisabled();await expect(counts).toContainText('Current page unavailable');
      await held.fulfill({status:503,body:'Fixture read failure'});await expect(gallery.getByRole('alert')).toContainText('could not be loaded');await expect(gallery.locator('p').filter({hasText:/Previous results/})).toHaveCount(1);hold=false;
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();await expect(grid.getByRole('checkbox').first()).toBeEnabled();await expect(counts).toContainText('1 selected');await remote.unroute('**/api/admin/permanent-gallery?*');
      await scope.selectOption('google-cache');await expect(gallery).toContainText('Google cache availability unknown');await expect(counts).toContainText('Current page unavailable');
      await scope.selectOption('local:Other');await expect(gallery.locator('p[role="status"]')).toContainText('2 images');await expect(grid.getByRole('checkbox',{name:'Select Other duplicate',exact:true})).toBeChecked();
      await toggle.click();await toggle.click();await expect(counts).toContainText('0 selected');await expect(gallery.getByRole('list',{name:'Selected observations',exact:true})).toHaveCount(0);
      assert(reads.length<=20,'bounded reads, no disclosure/selection query loops '+reads.length);assert.deepEqual(writes,[]);assert.deepEqual(fixture.collections,original);assert.equal(fixture.persistence.collections.length,0);
      fs.writeFileSync(path.join(captureDirectory,'gallery-ux-behavior.json'),JSON.stringify({librarySearchAndVisibleAppliedReset:true,firstScreen:measurements,inspectorContextScrollAndFocus:true,disclosureArrowsKeepImageAndHeadingArrowsBrowse:true,selectionSeparateFromOpen:true,reviewClearAcrossPagesAndQueries:true,noReviewOriginalFetch:true,failedReadAndUnknownHonest:true,apiReads:reads.length,mutations:writes.length,fixturePersistenceCalls:0},null,2));
    } finally {await remote.close();}
  },Array.from({length:80},(_,i)=>({...photo('ux-'+i),title:'Gallery photo '+String(i).padStart(3,'0'),loved:true})));
  console.log('PASS: image-first Gallery compact defaults, explicit library/search/filter reset, inspector return and selection review/clear keyboard journey');
}

async function runGalleryMatchingSelection(browser) {
  const photos=Array.from({length:48},(_,i)=>({...photo('matches-'+i),title:'Match image '+String(i).padStart(3,'0'),loved:true}));
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(),writes=[];
    remote.on('request',r=>{if(!['GET','HEAD'].includes(r.method())&&!new URL(r.url()).pathname.startsWith('/socket.io/'))writes.push(r.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      await expect(grid.locator('li')).toHaveCount(24);await grid.getByRole('checkbox',{name:'Select Match image 000',exact:true}).check();
      await gallery.getByText('More options',{exact:true}).click();await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      const preview=gallery.getByRole('region',{name:'Matching image preview'});await expect(preview).toContainText('48 observed matches');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await preview.getByRole('button',{name:'Add previewed matches to selection'}).click();
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('48 selected');await expect(preview).toHaveCount(0);
      await remote.route('**/api/admin/permanent-gallery-selection?*',async route=>{const response=await route.fetch(),body=await response.json();delete body.capability;await route.fulfill({response,json:body});});
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();await expect(gallery.getByRole('alert')).toContainText('Complete selection preview is unavailable');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('48 selected');await remote.unroute('**/api/admin/permanent-gallery-selection?*');
      let held;await remote.route('**/api/admin/permanent-gallery-selection?*',route=>{held=route;});
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();await expect.poll(()=>Boolean(held)).toBe(true);
      await gallery.getByLabel('Library').selectOption('local:Fixture');await expect(gallery.locator('p[role="status"]')).toContainText('48 matching');
      await held.fulfill({status:200,contentType:'application/json',body:'{}'}).catch(()=>{});await remote.unroute('**/api/admin/permanent-gallery-selection?*');
      await expect(preview).toHaveCount(0);await expect(gallery.getByLabel('Temporary selection counts')).toContainText('48 selected');assert.deepEqual(writes,[]);
    } finally {await remote.close();}
  },photos);
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage();try{await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');await expect(gallery.getByRole('list',{name:'Gallery thumbnails'}).locator('li')).toHaveCount(24);
      await gallery.getByText('More options',{exact:true}).click();await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      await expect(gallery.getByRole('alert')).toContainText('narrow the query');await expect(gallery.getByLabel('Temporary selection counts')).toContainText('0 selected');
    }finally{await remote.close();}
  },Array.from({length:201},(_,i)=>({...photo('overflow-'+i),loved:true})));
  console.log('PASS: bounded matching preview, explicit confirmation, old server, stale response and overflow');
}

async function runMultiLocalAppend(browser) {
  const longTitle='Long-local-photo-'+('x'.repeat(120));
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Other=[fixture.collections.Fixture.splice(1,1)[0]];
    fixture.collections.Fixture.push(photo('d'),{...photo('e'),title:longTitle},photo('f'));
    fixture.writePersistedFixture({feeds:fixture.collections});
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:800});await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByLabel('Feed name').fill('Local batch target');
      await creator.getByRole('button',{name:'Prepare local photo and preview',exact:true}).click();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Local batch target saved with playback disabled');
      const feed=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Local batch target');
      assert.equal(feed.playback_enabled,0);
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();
      await gallery.getByLabel('Library').selectOption('local:Other');
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await creator.getByText('Saved manual feeds').click();
      const review=creator.getByRole('button',{name:'Review adding selection to Local batch target',exact:true});
      await expect(review).toBeEnabled();
      const beforeReview=JSON.stringify(fixture.readPersisted());
      await review.click();
      await expect(creator).toContainText('2 selected local photos');
      await expect(creator).toContainText('one at a time');
      assert.equal(JSON.stringify(fixture.readPersisted()),beforeReview,'review does not assign references');
      await creator.getByRole('button',{name:'Add reviewed photos',exact:true}).click();
      await expect(creator).toContainText('1 added, 1 already in this feed');
      const results=creator.getByRole('list',{name:'Local batch results'});
      await expect(results.locator('li')).toHaveCount(2);
      await expect(results.locator('li').nth(0)).toContainText('1. a ·');
      await expect(results.locator('li').nth(0)).toContainText('Already in feed');
      await expect(results.locator('li').nth(1)).toContainText('2. b ·');
      await expect(results.locator('li').nth(1)).toContainText('Added');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,2);
      await gallery.getByRole('button',{name:'Clear selection',exact:true}).click();
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select c',exact:true}).check();
      await gallery.getByRole('checkbox',{name:'Select d',exact:true}).check();
      await gallery.getByRole('checkbox',{name:`Select ${longTitle}`,exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await review.click();
      let adds=0;
      const loseSecond=async route=>{adds++;if(adds===2){await route.fetch();await route.fulfill({status:503,body:'lost acknowledgement'});}else await route.continue();};
      await remote.route('**/api/admin/manual-feeds/*/members',loseSecond);
      await creator.getByRole('button',{name:'Add reviewed photos',exact:true}).click();
      await expect(creator).toContainText('1 confirmed added');
      await expect(creator).toContainText('may have been added');
      await expect(results.locator('li')).toHaveCount(3);
      await expect(results.locator('li').nth(0)).toContainText('1. c ·');
      await expect(results.locator('li').nth(0)).toContainText('Added');
      await expect(results.locator('li').nth(1)).toContainText('2. d ·');
      await expect(results.locator('li').nth(1)).toContainText('Unconfirmed');
      await expect(results.locator('li').nth(2)).toContainText(`3. ${longTitle} ·`);
      await expect(results.locator('li').nth(2)).toContainText('Not attempted');
      const assertReflow=async label=>{
        const geometry=await results.evaluate(el=>({right:el.getBoundingClientRect().right,viewport:innerWidth,scroll:el.scrollWidth,client:el.clientWidth}));
        assert(geometry.right <= geometry.viewport + 1 && geometry.scroll <= geometry.client + 1,`${label}: batch report must reflow ${JSON.stringify(geometry)}`);
      };
      // Simulate enlarged text; native browser text-only zoom is checked separately.
      const originalFont=await results.locator('li').first().evaluate(el=>parseFloat(getComputedStyle(el).fontSize));
      await remote.evaluate(()=>{
        window.__fixtureFonts=[...document.querySelectorAll('*')].map(el=>({el,px:parseFloat(getComputedStyle(el).fontSize),value:el.style.getPropertyValue('font-size'),priority:el.style.getPropertyPriority('font-size')}));
        for (const {el,px} of window.__fixtureFonts) if (Number.isFinite(px)) el.style.setProperty('font-size',`${px*2}px`,'important');
      });
      assert.equal(await results.locator('li').first().evaluate(el=>parseFloat(getComputedStyle(el).fontSize)),originalFont*2);
      await assertReflow('200% panel text');
      const offscreenControls=await creator.locator('button, summary, input, select, li').evaluateAll(elements=>elements.filter(el=>{
        const r=el.getBoundingClientRect(); return r.width && r.height && (r.right > innerWidth + 1 || r.left < 0);
      }).length);
      assert.equal(offscreenControls,0,'enlarged-text controls fit the viewport');
      await remote.evaluate(()=>{for (const {el,value,priority} of window.__fixtureFonts) value ? el.style.setProperty('font-size',value,priority) : el.style.removeProperty('font-size'); delete window.__fixtureFonts;});
      await assertReflow('320px');
      await remote.setViewportSize({width:375,height:800});
      await assertReflow('375px');
      await remote.setViewportSize({width:1280,height:800});
      await assertReflow('1280px');
      await remote.setViewportSize({width:320,height:800});
      assert.equal(await results.locator('img').count(),0,'report never loads photo bytes');
      assert.doesNotMatch(await results.textContent(),/\/fixtures\//,'report never exposes photo URLs');
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title===longTitle).localReferenceId,undefined);
      assert.equal(adds,2,'no automatic replay after uncertain acknowledgement');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,4,'the unconfirmed second addition actually committed');
      await remote.unroute('**/api/admin/manual-feeds/*/members',loseSecond);
      await gallery.getByRole('button',{name:'Clear selection',exact:true}).click();
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();
      await gallery.getByRole('checkbox',{name:`Select ${longTitle}`,exact:true}).check();
      await gallery.getByRole('checkbox',{name:'Select f',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await review.click();
      let held,preparations=0;
      const hold=async route=>{preparations++;held=route;};
      await remote.route('**/prepare-local-selection',hold);
      await creator.getByRole('button',{name:'Add reviewed photos',exact:true}).click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      await gallery.getByRole('button',{name:'Remove selection 2',exact:true}).click();
      await held.continue().catch(()=>{});
      await expect(creator).toContainText('0 confirmed added');
      await expect(results.locator('li').nth(0)).toContainText('Not added');
      await expect(results.locator('li').nth(0)).toContainText('reference may have been saved');
      await expect(results.locator('li').nth(1)).toContainText('Not attempted');
      assert.equal(preparations,1,'selection change stops further preparation');
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='f').localReferenceId,undefined);
      await remote.unroute('**/prepare-local-selection',hold);
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();
      await gallery.getByRole('checkbox',{name:'Select f',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await review.click(); held=null;preparations=0;
      await remote.route('**/prepare-local-selection',hold);
      await creator.getByRole('button',{name:'Add reviewed photos',exact:true}).click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();
      await held.continue().catch(()=>{});await new Promise(resolve=>setTimeout(resolve,1200));
      assert.equal(preparations,1,'leaving review stops further preparation');
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='f').localReferenceId,undefined);
      await remote.unroute('**/prepare-local-selection',hold);
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await expect(creator).toContainText('0 confirmed added');
      await expect(results.locator('li')).toHaveCount(2);
      await expect(results.locator('li').nth(0)).toContainText('Not added');
      await review.click();held=null;preparations=0;
      await remote.route('**/prepare-local-selection',hold);
      await creator.getByRole('button',{name:'Add reviewed photos',exact:true}).click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await held.continue().catch(()=>{});await new Promise(resolve=>setTimeout(resolve,1200));
      assert.equal(preparations,1,'closing Gallery stops further preparation');
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='f').localReferenceId,undefined);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,4);
      await remote.unroute('**/prepare-local-selection',hold);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true});
  console.log('PASS: local batch addition skips existing, stops on stale/close, reports uncertain commit without replay');
}

async function runMultiLocalCreate(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.collections.Other=[fixture.collections.Fixture.splice(1,1)[0]];
    fixture.writePersistedFixture({feeds:fixture.collections});
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:800});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByLabel('Library').selectOption('local:Other');
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByLabel('Feed name').fill('Multi local fixture');
      const prepare=creator.getByRole('button',{name:'Prepare local photos and preview',exact:true});
      await expect(prepare).toBeEnabled();
      await expect(creator).toContainText('references may already have been saved');
      let calls=0;
      const failSecond=async route=>{calls++;if(calls===2)await route.fulfill({status:503,body:'fixture failure'});else await route.continue();};
      await remote.route('**/prepare-local-selection',failSecond);
      await prepare.click();
      await expect(creator.getByRole('alert')).toContainText('references may already have been saved');
      assert.equal(calls,2);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Multi local fixture').n,0);
      const first=fixture.readPersisted().feeds.Fixture.find(row=>row.title==='a').localReferenceId;
      assert.match(first,/^[0-9a-f-]{36}$/);
      assert.equal(fixture.readPersisted().feeds.Other[0].localReferenceId,undefined);
      await remote.unroute('**/prepare-local-selection',failSecond);
      await prepare.click();
      await expect(creator.getByRole('status')).toContainText('2 selected');
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Multi local fixture saved with playback disabled');
      const feed=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Multi local fixture');
      assert.equal(feed.playback_enabled,0);
      const second=fixture.readPersisted().feeds.Other[0].localReferenceId;
      const rows=fixture.manualDb.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id);
      assert.deepEqual(rows.map(row=>[row.source,row.source_id]),[['local',first],['local',second]]);
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='a').localReferenceId,first,'retry reuses earlier saved reference');
      await gallery.getByRole('button',{name:'Clear selection',exact:true}).click();
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByRole('checkbox',{name:'Select c',exact:true}).check();
      await creator.getByLabel('Feed name').fill('Changed selection fixture');
      let held,seen=0;
      const hold=async route=>{seen++;held=route;};
      await remote.route('**/prepare-local-selection',hold);
      await prepare.click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      await gallery.getByRole('button',{name:'Remove selection 2',exact:true}).click();
      await held.continue();
      await expect(creator.getByRole('alert')).toContainText('Selection changed');
      assert.equal(seen,1,'changed selection stops subsequent reference preparation');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Changed selection fixture').n,0);
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='c').localReferenceId,undefined);
      await remote.unroute('**/prepare-local-selection',hold);
      await gallery.getByRole('checkbox',{name:'Select c',exact:true}).check();
      await creator.getByLabel('Feed name').fill('Back selection fixture');
      held=null; seen=0;
      await remote.route('**/prepare-local-selection',hold);
      await prepare.click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      const inFlight=held;
      await gallery.getByRole('button',{name:'Back to photos',exact:true}).click();
      await inFlight.continue().catch(()=>{});
      await new Promise(resolve=>setTimeout(resolve,1200));
      assert.equal(seen,1,'leaving review stops subsequent reference preparation');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Back selection fixture').n,0);
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='c').localReferenceId,undefined);
      await remote.unroute('**/prepare-local-selection',hold);
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await creator.getByLabel('Feed name').fill('Closed selection fixture');
      held=null; seen=0;
      await remote.route('**/prepare-local-selection',hold);
      await prepare.click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await held.continue().catch(()=>{});
      await new Promise(resolve=>setTimeout(resolve,500));
      assert.equal(seen,1,'closing Gallery stops subsequent reference preparation');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Closed selection fixture').n,0);
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='c').localReferenceId,undefined);
      await remote.unroute('**/prepare-local-selection',hold);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true});
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:800});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await expect(gallery.locator('.permanent-gallery-grid > li')).toHaveCount(21);
      await openGalleryOptions(gallery);
      await gallery.getByRole('button',{name:'Add current page to selection',exact:true}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await expect(creator).toContainText('up to 20 photos from local pools');
      await expect(creator.getByRole('button',{name:'Preview manual feed',exact:true})).toBeDisabled();
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds').get().n,0);
      assert(fixture.readPersisted().feeds.Fixture.every(row=>row.localReferenceId===undefined));
    } finally {await remote.close();}
  },Array.from({length:21},(_,i)=>photo(`limit-${i}`)),{manualFeeds:true});
  console.log('PASS: multi-local creation, partial retry, selection/close stop and 20-photo bound');
}

async function runLocalManualFeed(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.state.searchKeywords.Fixture=['fixture'];
    fixture.collections.Other=[fixture.collections.Fixture.splice(1,1)[0]];
    fixture.writePersistedFixture({feeds:fixture.collections});
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:800});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const googleLifecycle=remote.locator('.pool-lifecycle-card').filter({hasText:'Google Photos'});
      await googleLifecycle.locator('summary').click();
      await expect(googleLifecycle).toContainText('A retained entry may still be hidden');
      await expect(googleLifecycle).toContainText('Older backends or a rollback may not provide this protection');
      await googleLifecycle.locator('summary').click();
      const localLifecycle=remote.locator('.pool-lifecycle-card').filter({hasText:'Fixture'});
      await localLifecycle.locator('summary').click();
      await expect(localLifecycle).toContainText('keep local rows referenced by manual feeds from automatic cleanup');
      await expect(localLifecycle).toContainText('unsafe source or reference checks can stop a crawl');
      await localLifecycle.locator('summary').click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await expect(creator).toContainText('keep existing local-pool and Google-cache entries from normal age and size cleanup');
      await expect(creator).toContainText('Missing entries and scores are not recovered');
      await expect(creator).toContainText('Google cache cleanup does not delete the original Google photo');
      await expect(creator).toContainText('Neither protection prevents explicit removal or unavailable sources. If references or the local source cannot be checked safely, a crawl may stop; review saved feeds before retrying. After a rollback, refresh this page: an older backend may use earlier cleanup rules even if this page remains open.');
      await expect(creator).toContainText('After the last reference is removed, a later cleanup may remove them');
      await expect(creator).toContainText('may add a persistent reference');
      await creator.getByLabel('Feed name').fill('Local fixture feed');
      await creator.getByRole('button',{name:'Prepare local photo and preview'}).click();
      await expect(creator.getByRole('status')).toContainText('1 selected');
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Local fixture feed saved with playback disabled');
      const feed=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Local fixture feed');
      assert.equal(feed.playback_enabled,0);
      const member=fixture.manualDb.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id=?').get(feed.id);
      assert.equal(member.source,'local');assert.match(member.source_id,/^[0-9a-f-]{36}$/);
      await creator.getByText('Saved manual feeds').click();
      await gallery.getByLabel('Library').selectOption('local:Other');
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      let heldAddControl, addPreparations=0;
      await remote.route('**/api/admin/manual-feeds/*/playback',route=>{heldAddControl=route;});
      await remote.route('**/api/admin/manual-feeds/prepare-local-selection',route=>{addPreparations++;void route.continue();});
      await creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true}).click();
      await expect.poll(()=>Boolean(heldAddControl)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await heldAddControl.continue();await remote.unroute('**/api/admin/manual-feeds/*/playback');
      await expect(creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true})).toBeEnabled();
      assert.equal(addPreparations,0,'leaving during an earlier read must not prepare the local photo');
      assert.equal(fixture.readPersisted().feeds.Other[0].localReferenceId,undefined);
      await remote.unroute('**/api/admin/manual-feeds/prepare-local-selection');
      await creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('1 new');
      await creator.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(creator).toContainText('Added 1 photo reference');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,2);
      const beforeUndo=JSON.stringify(fixture.readPersisted());
      const oldRating=fixture.collections.Other[0].rating;
      fixture.collections.Other[0].rating=oldRating === 7 ? 6 : 7;
      await creator.getByRole('button',{name:'Undo last addition in Local fixture feed'}).click();
      await expect(creator).toContainText('Undo not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,2);
      fixture.collections.Other[0].rating=oldRating;
      await creator.getByRole('button',{name:'Review removing selection from Local fixture feed',exact:true}).click();
      await creator.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(creator).toContainText('Removed 1 photo reference');
      await creator.getByRole('button',{name:'Undo last removal in Local fixture feed'}).click();
      await expect(creator).toContainText('Feed removal undone in its original order');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,2);
      assert.equal(JSON.stringify(fixture.readPersisted()),beforeUndo,'restoring a reference does not alter source data');
      await creator.getByRole('button',{name:'Review removing selection from Local fixture feed',exact:true}).click();
      await creator.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(creator).toContainText('Removed 1 photo reference');
      fixture.collections.Other[0].rating=oldRating === 7 ? 6 : 7;
      await creator.getByRole('button',{name:'Undo last removal in Local fixture feed'}).click();
      await expect(creator).toContainText('Undo not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,1);
      fixture.collections.Other[0].rating=oldRating;
      await creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true}).click();
      await creator.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(creator).toContainText('Added 1 photo reference');
      await creator.getByRole('button',{name:'Undo last addition in Local fixture feed'}).click();
      await expect(creator).toContainText('Feed addition undone');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source_id),[member.source_id]);
      assert.equal(JSON.stringify(fixture.readPersisted()),beforeUndo,'undo never deletes a prepared local reference');
      await creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true}).click();
      await creator.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(creator).toContainText('Added 1 photo reference');
      const savedBeforeRemoval=JSON.stringify(fixture.readPersisted());
      const originalMembers=fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source_id);
      await creator.getByRole('button',{name:'Duplicate Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('2 references in saved order');
      await creator.getByLabel('Feed name').fill('Stale local duplicate');
      const endpoint=fixture.url+'/api/admin/manual-feeds/'+feed.id;
      const headers={Origin:new URL(fixture.url).origin};
      const initialControl=await (await remote.request.get(endpoint+'/playback')).json();
      const rename=await remote.request.patch(endpoint,{headers,data:{name:'Fixture renamed',expectedRevision:initialControl.revision}});
      assert.equal(rename.status(),200);
      const restore=await remote.request.patch(endpoint,{headers,data:{name:'Local fixture feed',expectedRevision:(await rename.json()).revision}});
      assert.equal(restore.status(),200);
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Feed list changed. Cancel this copy and duplicate the feed again.');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Stale local duplicate').n,0);
      await creator.getByRole('button',{name:'Cancel duplicate'}).click();
      await creator.getByRole('button',{name:'Duplicate Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('2 references in saved order');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Local fixture feed copy saved with playback disabled');
      const duplicate=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Local fixture feed copy');
      assert.equal(duplicate.playback_enabled,0);
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(duplicate.id).map(row=>row.source_id),originalMembers);
      assert.equal(JSON.stringify(fixture.readPersisted()),savedBeforeRemoval,'duplication never changes photo data');
      await gallery.getByLabel('Library').selectOption('manual:'+feed.id);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await creator.getByRole('button',{name:'Review ordering selection in Local fixture feed',exact:true}).click();
      await creator.getByLabel('Move to position').fill('1');
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect(creator).toContainText('Moved the selected reference to position 1');
      const ordered=fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id);
      assert.notEqual(ordered[0].source_id,member.source_id);
      assert.equal(ordered[1].source_id,member.source_id);
      assert.equal(JSON.stringify(fixture.readPersisted()),savedBeforeRemoval,'reordering must not edit source metadata');
      await creator.getByRole('button',{name:'Review removing selection from Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('1 in this feed');
      await creator.getByRole('button',{name:'Remove from this feed',exact:true}).click();
      await expect(creator).toContainText('Removed 1 photo reference');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,1);
      assert.equal(JSON.stringify(fixture.readPersisted()),savedBeforeRemoval,'removing a member never changes source metadata');
      await creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('Could not review this selection');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,1);
      assert.equal(JSON.stringify(fixture.readPersisted()),savedBeforeRemoval,'stale saved-scope selection must not assign a reference');
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('local:Other');
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await creator.getByRole('button',{name:'Review adding selection to Local fixture feed',exact:true}).click();
      await creator.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(creator).toContainText('Added 1 photo reference');
      fixture.collections.Other=[];
      fixture.writePersistedFixture({feeds:fixture.collections});
      const sourceAfterMissing=JSON.stringify(fixture.readPersisted());
      await creator.getByRole('button',{name:'Review missing references for Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('Local reference');
      await creator.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      await creator.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect(creator).toContainText('Removed 1 missing reference');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,1);
      assert.equal(JSON.stringify(fixture.readPersisted()),sourceAfterMissing,'missing-reference recovery must not edit source data');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select c',exact:true}).check();
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await creator.getByRole('button',{name:'Review removing selection from Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('must already have a saved reference');
      assert.equal(JSON.stringify(fixture.readPersisted()),sourceAfterMissing,'reviewing an unprepared photo must not assign an ID');
      await creator.getByRole('button',{name:'Review ordering selection in Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('must already have a saved reference');
      assert.equal(JSON.stringify(fixture.readPersisted()),sourceAfterMissing,'reorder review must not assign an ID');
      await creator.getByRole('button',{name:'Enable playback for Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('Playback enabled');
      await creator.getByRole('button',{name:'Play only Local fixture feed',exact:true}).click();
      await expect(creator).toContainText('Selected for this session.');
      assert.equal(fixture.state.currentCategory,'manual:'+feed.id);
      await gallery.getByLabel('Library').selectOption('manual:'+feed.id);
      await expect(gallery.getByRole('checkbox',{name:'Select a',exact:true})).toBeVisible();
      await expect(gallery.getByRole('checkbox',{name:'Select b',exact:true})).toHaveCount(0);
      const response=await remote.request.get(fixture.url+'/api/admin/permanent-gallery?scope='+encodeURIComponent('manual:'+feed.id));
      const result=await response.json();assert.deepEqual(result.photos.map(row=>row.pool),['Fixture']);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      const sourceBeforeCopy=JSON.stringify(fixture.readPersisted());
      await creator.getByLabel('Feed name').fill('Scoped local copy');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status').filter({hasText:'Scoped local copy: 1 selected'})).toBeVisible();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Scoped local copy saved with playback disabled');
      const copy=fixture.manualDb.prepare('SELECT id FROM manual_feeds WHERE name=?').get('Scoped local copy');
      assert.equal(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(copy.id).source_id,member.source_id);
      assert.equal(JSON.stringify(fixture.readPersisted()),sourceBeforeCopy,'scoped creation reuses the existing photo reference');
      await expect(gallery.getByLabel('Library').locator('option[value="manual:'+copy.id+'"]')).toHaveCount(1);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('manual:'+copy.id);
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await creator.getByLabel('Feed name').fill('Stale scoped copy');
      let deletedDuringPreview=false;
      await remote.route('**/api/admin/manual-feeds/preview',async route=>{
        const control=await remote.request.get(fixture.url+'/api/admin/manual-feeds/'+copy.id+'/playback');
        assert.equal(control.status(),200);
        const removed=await remote.request.delete(fixture.url+'/api/admin/manual-feeds/'+copy.id,
          {headers:{Origin:new URL(fixture.url).origin},data:{expectedRevision:(await control.json()).revision}});
        assert.equal(removed.status(),200);
        deletedDuringPreview=true;
        await route.continue();
      });
      try {
        await creator.getByRole('button',{name:'Preview manual feed'}).click();
        await expect(creator.getByText('Preview unavailable. Check the name and photo references, then retry.',{exact:true})).toBeVisible();
      } finally { await remote.unroute('**/api/admin/manual-feeds/preview'); }
      assert.equal(deletedDuringPreview,true,'source deletion occurred between resolution and preview');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Stale scoped copy').n,0);
      assert.equal(JSON.stringify(fixture.readPersisted()),sourceBeforeCopy,'stale scoped preview never changes source metadata');
    } finally { await remote.close(); }
  }, landscapePhotos(), {manualFeeds:true});
  await withFixture(browser,async ({page,fixture})=>{
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:800});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByLabel('Feed name').fill('Mixed journey');
      await creator.getByRole('button',{name:'Prepare local photo and preview'}).click();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Mixed journey saved with playback disabled');
      const feed=fixture.manualDb.prepare('SELECT id FROM manual_feeds WHERE name=?').get('Mixed journey');
      await creator.getByText('Saved manual feeds').click();
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('google-cache');
      await gallery.getByRole('checkbox',{name:'Select Mixed Google',exact:true}).check();
      await creator.getByRole('button',{name:'Review adding selection to Mixed journey',exact:true}).click();
      await expect(creator).toContainText('References with the same URL appear once in Gallery and playback.');
      await creator.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(creator).toContainText('Added 1 photo reference');
      const members=fixture.manualDb.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id);
      assert.deepEqual(members.map(row=>row.source),['local','google']);
      const response=await remote.request.get(fixture.url+'/api/admin/permanent-gallery?scope='+encodeURIComponent('manual:'+feed.id));
      assert.equal(response.status(),200);
      assert.deepEqual((await response.json()).photos.map(row=>row.pool),['Fixture','Google Photos']);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('manual:'+feed.id);
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true}).click();
      await expect(creator).toContainText('Selected photo: position 1 of 2.');
      await creator.getByLabel('Move to position').fill('2');
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect(creator).toContainText('Moved the selected reference to position 2');
      await creator.getByRole('button',{name:'Undo last photo move in Mixed journey'}).click();
      await expect(creator).toContainText('Previous photo order restored');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source),['local','google']);
      await creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true}).click();
      await creator.getByLabel('Move to position').fill('2');
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect(creator).toContainText('Moved the selected reference to position 2');
      const previousRating=fixture.collections.Fixture[0].rating;
      fixture.collections.Fixture[0].rating=previousRating === 7 ? 6 : 7;
      await creator.getByRole('button',{name:'Undo last photo move in Mixed journey'}).click();
      await expect(creator).toContainText('Undo not confirmed');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source),['google','local']);
      fixture.collections.Fixture[0].rating=previousRating;
      await creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true}).click();
      await creator.getByLabel('Move to position').fill('1');
      let heldMove;
      await remote.route('**/api/admin/manual-feeds/*/members/move',route=>{heldMove=route;});
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect.poll(()=>Boolean(heldMove)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const moveSettled=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${feed.id}/members/move`)
        && response.request().method()==='POST');
      const moveRefresh=remote.waitForResponse(response=>response.url().endsWith('/api/admin/manual-feeds')
        && response.request().method()==='GET');
      await heldMove.continue();await moveSettled;await moveRefresh;
      await remote.unroute('**/api/admin/manual-feeds/*/members/move');
      await expect(creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true})).toBeEnabled();
      await expect(creator).not.toContainText('Moved the selected reference to position 1');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source),['local','google']);
      await expect(creator.getByRole('button',{name:'Undo last photo move in Mixed journey'})).toHaveCount(0);
      await creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true}).click();
      await creator.getByLabel('Move to position').fill('2');
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect(creator).toContainText('Moved the selected reference to position 2');
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await expect(creator.getByRole('button',{name:'Undo last photo move in Mixed journey'})).toHaveCount(0);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByRole('checkbox',{name:'Select Mixed Google',exact:true}).check();
      await creator.getByLabel('Feed name').fill('Stale mixed scoped copy');
      let changedDuringPreview=false;
      await remote.route('**/api/admin/manual-feeds/preview',async route=>{
        const endpoint=fixture.url+'/api/admin/manual-feeds/'+feed.id, headers={Origin:new URL(fixture.url).origin};
        const control=await (await remote.request.get(endpoint+'/playback')).json();
        const renamed=await remote.request.patch(endpoint,{headers,data:{name:'Mixed temporarily renamed',expectedRevision:control.revision}});
        assert.equal(renamed.status(),200);
        assert.equal((await remote.request.patch(endpoint,{headers,data:{name:'Mixed journey',expectedRevision:(await renamed.json()).revision}})).status(),200);
        changedDuringPreview=true; await route.continue();
      });
      try {
        await creator.getByRole('button',{name:'Preview manual feed'}).click();
        await expect(creator.getByText('Preview unavailable. Check the name and photo references, then retry.',{exact:true})).toBeVisible();
      } finally {await remote.unroute('**/api/admin/manual-feeds/preview');}
      assert.equal(changedDuringPreview,true);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE name=?').get('Stale mixed scoped copy').n,0);
      await creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true}).click();
      await expect(creator).toContainText('Selected photo: position 1 of 2.');
      await creator.getByLabel('Move to position').fill('2');
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect(creator).toContainText('Moved the selected reference to position 2');
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('google-cache');
      await gallery.getByRole('checkbox',{name:'Select Mixed Google',exact:true}).check();
      await creator.getByRole('button',{name:'Check references for Mixed journey',exact:true}).click();
      await expect(creator).toContainText('2 of 2 references resolved');
      await expect(creator).not.toContainText('This local feed is not supported for playback');
      await creator.getByRole('button',{name:'Enable playback for Mixed journey',exact:true}).click();
      await expect(creator).toContainText('Playback enabled');
      await creator.getByRole('button',{name:'Play only Mixed journey',exact:true}).click();
      await expect(creator).toContainText('Selected for this session.');
      assert.equal(fixture.state.currentCategory,'manual:'+feed.id);
      await creator.getByRole('button',{name:'Review ordering selection in Mixed journey',exact:true}).click();
      await creator.getByLabel('Move to position').fill('1');
      await creator.getByRole('button',{name:'Save photo order'}).click();
      await expect(creator).toContainText('Moved the selected reference to position 1');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source),['google','local']);
      await creator.getByRole('button',{name:'Duplicate Mixed journey',exact:true}).click();
      const endpoint=fixture.url+'/api/admin/manual-feeds/'+feed.id, headers={Origin:new URL(fixture.url).origin};
      const control=await (await remote.request.get(endpoint+'/playback')).json();
      const renamed=await remote.request.patch(endpoint,{headers,data:{name:'Mixed renamed',expectedRevision:control.revision}});
      assert.equal(renamed.status(),200);
      assert.equal((await remote.request.patch(endpoint,{headers,data:{name:'Mixed journey',expectedRevision:(await renamed.json()).revision}})).status(),200);
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Feed list changed. Cancel this copy and duplicate the feed again.');
      await creator.getByRole('button',{name:'Cancel duplicate'}).click();
      await creator.getByRole('button',{name:'Duplicate Mixed journey',exact:true}).click();
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Mixed journey copy saved with playback disabled');
      const copy=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Mixed journey copy');
      assert.equal(copy.playback_enabled,0);
      assert.deepEqual(fixture.manualDb.prepare('SELECT source FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(copy.id).map(row=>row.source),['google','local']);
      await creator.getByRole('button',{name:'Review removing selection from Mixed journey',exact:true}).click();
      await creator.getByRole('button',{name:'Remove from this feed',exact:true}).click();
      await expect(creator).toContainText('Removed 1 photo reference');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(feed.id).map(row=>row.source),['local']);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:[{id:'mixed-google',url:'/api/google-photos/media/mixed-google?w=2560',title:'Mixed Google',loved:true}]});
  for (const lost of [false,true]) await withFixture(browser,async ({page,fixture})=>{
    const remote=await page.context().newPage(); await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByLabel('Feed name').fill('Replacement fixture');
      await creator.getByRole('button',{name:'Prepare local photo and preview'}).click();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Replacement fixture saved with playback disabled');
      const feed=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Replacement fixture');
      const original=fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(feed.id).source_id;
      fixture.collections.Fixture=fixture.collections.Fixture.filter(row=>row.title!=='a');
      fixture.writePersistedFixture({feeds:fixture.collections});
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('permanent');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await creator.getByText('Saved manual feeds').click();
      await creator.getByRole('button',{name:'Review missing references for Replacement fixture'}).click();
      await expect(creator).toContainText('does not prove the photos are the same');
      if (!lost) {
        let heldControl, prepareCalls=0;
        await remote.route('**/api/admin/manual-feeds/*/playback',route=>{heldControl=route;});
        await remote.route('**/api/admin/manual-feeds/prepare-local-selection',route=>{prepareCalls++;void route.continue();});
        await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Replacement fixture'}).click();
        await expect.poll(()=>Boolean(heldControl)).toBe(true);
        await gallery.getByRole('button',{name:'Back to photos'}).click();
        await gallery.getByRole('button',{name:'Review selection'}).click();
        await heldControl.continue();await remote.unroute('**/api/admin/manual-feeds/*/playback');
        await expect(creator.getByRole('button',{name:'Review replacement of missing reference 1 in Replacement fixture'})).toBeEnabled();
        assert.equal(prepareCalls,0,'leaving during the read must not start preparation');
        await expect(creator.getByRole('status').filter({hasText:'Selection changed. Review the replacement again.'})).toBeVisible();
        assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='b').localReferenceId,undefined);
        await remote.unroute('**/api/admin/manual-feeds/prepare-local-selection');
        let heldPreparation;
        await remote.route('**/api/admin/manual-feeds/prepare-local-selection',route=>{heldPreparation=route;});
        await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Replacement fixture'}).click();
        await expect.poll(()=>Boolean(heldPreparation)).toBe(true);
        await gallery.getByRole('button',{name:'Back to photos'}).click();
        await gallery.getByRole('button',{name:'Review selection'}).click();
        await heldPreparation.continue();await remote.unroute('**/api/admin/manual-feeds/prepare-local-selection');
        await expect(creator).toContainText('a photo reference may already have been saved');
        await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toHaveCount(0);
      }
      await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Replacement fixture'}).click();
      await expect(creator).toContainText('Replace missing position 1 with b?');
      if (!lost) {
        await gallery.getByRole('button',{name:'Remove selection 1'}).click();
        await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toBeDisabled();
        await expect(creator.getByRole('alert')).toContainText('Selection changed');
        await gallery.getByRole('button',{name:'Back to photos'}).click();
        await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
        await gallery.getByRole('button',{name:'Review selection'}).click();
        await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Replacement fixture'}).click();
        await expect(creator).toContainText('Replace missing position 1 with b?');
      }
      const before=fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(feed.id).source_id;
      assert.equal(before,original);
      if(lost) fixture.manualControl.failCommit=true;
      await creator.getByRole('button',{name:'Replace reviewed reference'}).click();
      await expect(creator).toContainText(lost ? 'Replacement not confirmed. It may have succeeded' : 'Replaced the missing reference at position 1');
      const after=fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(feed.id).source_id;
      assert.notEqual(after,original);
      assert.equal(fixture.manualDb.prepare('SELECT playback_enabled FROM manual_feeds WHERE id=?').get(feed.id).playback_enabled,0);
      assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.title==='b').localReferenceId,after);
      await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toHaveCount(0);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true});
  await withFixture(browser,async ({page,fixture})=>{
    const remote=await page.context().newPage(); await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByLabel('Feed name').fill('Two missing fixture');
      await creator.getByRole('button',{name:'Prepare local photo and preview'}).click();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator).toContainText('Two missing fixture saved with playback disabled');
      const feed=fixture.manualDb.prepare('SELECT id FROM manual_feeds WHERE name=?').get('Two missing fixture');
      const second=require('node:crypto').randomUUID();
      fixture.manualDb.prepare('INSERT INTO manual_feed_members (feed_id,ordinal,source,source_id) VALUES (?,1,?,?)').run(feed.id,'local',second);
      fixture.collections.Fixture=fixture.collections.Fixture.filter(row=>row.title!=='a');
      fixture.writePersistedFixture({feeds:fixture.collections});
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByLabel('Library').selectOption('permanent');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('checkbox',{name:'Select b',exact:true}).check();
      await creator.getByText('Saved manual feeds').click();
      await creator.getByRole('button',{name:'Review missing references for Two missing fixture'}).click();
      await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Two missing fixture'}).click();
      await expect(creator).toContainText('Replace missing position 1 with b?');
      await remote.route('**/api/admin/manual-feeds/prepare-local-selection',route=>route.fulfill({status:503,json:{error:'fixture'}}));
      try {
        await creator.getByRole('button',{name:'Review replacement of missing reference 2 in Two missing fixture'}).click();
        await expect(creator).toContainText('Replacement review not confirmed');
        await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toHaveCount(0);
        assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(feed.id).n,2);
      } finally {await remote.unroute('**/api/admin/manual-feeds/prepare-local-selection');}
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true});
  console.log('PASS: local manual feed create, add, reorder, remove, missing-reference recovery, mixed addition and Gallery');
}

async function runGoogleMissingReplacement(browser) {
  for (const lost of [false,true]) {
    const rows=[
      {id:'old-google',url:'/api/google-photos/media/old-google?w=2560',title:'Old Google',loved:true},
      {id:'new-google',url:'/api/google-photos/media/new-google?w=2560',title:'New Google',loved:true}
    ];
    await withFixture(browser,async ({page,fixture})=>{
      const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
      try {
        await remote.goto(fixture.url+'/?mode=remote');
        await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
        await remote.getByRole('button',{name:'Gallery',exact:true}).click();
        const gallery=remote.locator('.permanent-gallery');
        await gallery.getByLabel('Library').selectOption('google-cache');
        await gallery.getByRole('checkbox',{name:'Select Old Google',exact:true}).check();
        await gallery.getByRole('button',{name:'Review selection'}).click();
        const creator=gallery.getByRole('region',{name:'Create manual feed'});
        await creator.getByLabel('Feed name').fill('Google replacement fixture');
        await creator.getByRole('button',{name:'Preview manual feed'}).click();
        await creator.getByRole('button',{name:'Save manual feed'}).click();
        await expect(creator).toContainText('Google replacement fixture saved with playback disabled');
        const feed=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('Google replacement fixture');
        rows.splice(0,1);
        await gallery.getByRole('button',{name:'Remove selection 1'}).click();
        await gallery.getByLabel('Library').selectOption('permanent');
        await gallery.getByLabel('Library').selectOption('google-cache');
        await gallery.getByRole('checkbox',{name:'Select New Google',exact:true}).check();
        await creator.getByText('Saved manual feeds').click();
        await creator.getByRole('button',{name:'Review missing references for Google replacement fixture'}).click();
        await expect(creator).toContainText('does not prove the photos are the same');
        if (!lost) {
          let held;
          await remote.route('**/api/admin/manual-feeds/resolve-google-selection',route=>{held=route;});
          await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Google replacement fixture'}).click();
          await expect.poll(()=>Boolean(held)).toBe(true);
          await gallery.getByRole('button',{name:'Remove selection 1'}).click();
          await held.continue();await remote.unroute('**/api/admin/manual-feeds/resolve-google-selection');
          await expect(creator.getByRole('status').filter({hasText:'Selection changed. Review the replacement again.'})).toBeVisible();
          await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toHaveCount(0);
          await gallery.getByRole('checkbox',{name:'Select New Google',exact:true}).check();
        }
        await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Google replacement fixture'}).click();
        await expect(creator).toContainText('Replace missing position 1 with New Google?');
        if(lost) fixture.manualControl.failCommit=true;
        await creator.getByRole('button',{name:'Replace reviewed reference'}).click();
        await expect(creator).toContainText(lost ? 'Replacement not confirmed. It may have succeeded' : 'Replaced the missing reference at position 1');
        assert.equal(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(feed.id).source_id,'new-google');
        assert.equal(fixture.manualDb.prepare('SELECT playback_enabled FROM manual_feeds WHERE id=?').get(feed.id).playback_enabled,0);
        assert.deepEqual(rows.map(row=>row.id),['new-google']);
        await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toHaveCount(0);
      } finally {await remote.close();}
    },landscapePhotos(),{manualFeeds:true,googlePhotos:rows});
  }
  console.log('PASS: explicit Google missing-reference replacement and uncertain save');
}

async function runGoogleReplacementSourceGuards(browser) {
  for (const scenario of ['local-first','google-first','source-unavailable','source-reclassified']) {
    const {randomUUID}=require('node:crypto'),localId=randomUUID(),sourceId=randomUUID(),targetId=randomUUID();
    const url='/api/google-photos/media/shared-google?w=2560';
    const rows=[{id:'shared-google',url,title:'Google fixture',loved:true}];
    await withFixture(browser,async ({page,fixture})=>{
      const local=fixture.collections.Fixture[0];local.localReferenceId=localId;
      local.url=scenario==='source-unavailable'?'/fixtures/local-different.svg':url;local.title='Local fixture';
      const insert=fixture.manualDb.prepare('INSERT INTO manual_feeds (id,name,name_key,request_id,request_hash,playback_enabled) VALUES (?,?,?,?,?,0)');
      insert.run(sourceId,'Source fixture','source fixture',randomUUID(),'synthetic-source');
      insert.run(targetId,'Target fixture','target fixture',randomUUID(),'synthetic-target');
      const add=fixture.manualDb.prepare('INSERT INTO manual_feed_members (feed_id,ordinal,source,source_id) VALUES (?,?,?,?)');
      const members=scenario==='google-first' ? [['google','shared-google'],['local',localId]] : [['local',localId],['google','shared-google']];
      members.forEach(([source,id],index)=>add.run(sourceId,index,source,id));
      add.run(targetId,0,'google','missing-google');
      const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
      try {
        await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
        await remote.getByRole('button',{name:'Gallery',exact:true}).click();
        const gallery=remote.locator('.permanent-gallery');await gallery.getByLabel('Library').selectOption('manual:'+sourceId);
        const selected=['local-first','source-reclassified'].includes(scenario)?'Local fixture':'Google fixture';
        await gallery.getByRole('checkbox',{name:'Select '+selected,exact:true}).check();
        await gallery.getByRole('button',{name:'Review selection'}).click();
        const creator=gallery.getByRole('region',{name:'Create manual feed'});
        await expect(creator).toContainText('keep existing local-pool and Google-cache entries from normal age and size cleanup');
        await expect(creator).toContainText('Missing entries and scores are not recovered');
        await creator.getByText('Saved manual feeds').click();
        await creator.getByRole('button',{name:'Review missing references for Target fixture'}).click();
        if(scenario==='source-unavailable') fixture.collections.Fixture.splice(0,1);
        if(scenario==='source-reclassified') {
          fixture.collections.Fixture.splice(0,1);
          fixture.manualDb.prepare('DELETE FROM manual_feed_members WHERE feed_id=? AND source=?').run(sourceId,'local');
        }
        await expect(creator.getByRole('button',{name:'Review replacement of missing reference 1 in Target fixture'})).toBeDisabled();
        await expect(creator).toContainText('Manual-feed selections cannot be used as Google replacements');
        await expect(creator).toContainText('remove the existing selection, then select it again in the Google cache');
        await expect(creator.getByRole('button',{name:'Replace reviewed reference'})).toHaveCount(0);
        assert.equal(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(targetId).source_id,'missing-google');
        if (scenario==='local-first') {
          await gallery.getByLabel('Library').selectOption('google-cache');
          const cacheSelection=gallery.getByRole('checkbox',{name:'Select Google fixture',exact:true});
          await expect(cacheSelection).toBeChecked();
          await expect(cacheSelection).toHaveAccessibleDescription(/Selected from .*Source fixture.*same URL.*uncheck.*select again/i);
          await cacheSelection.uncheck();
          await cacheSelection.check();
          await expect(cacheSelection).not.toHaveAccessibleDescription(/same URL/i);
          await creator.getByRole('button',{name:'Review replacement of missing reference 1 in Target fixture'}).click();
          await expect(creator).toContainText('Replace missing position 1 with Google fixture?');
          await creator.getByRole('button',{name:'Replace reviewed reference'}).click();
          await expect(creator).toContainText('Replaced the missing reference at position 1');
          assert.equal(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(targetId).source_id,'shared-google');
        }
      } finally {await remote.close();}
    },landscapePhotos(),{manualFeeds:true,googlePhotos:rows});
  }
  console.log('PASS: mixed-source duplicate URLs and unavailable source fail closed');
}

async function runMissingGoogleCleanup(browser) {
  const recoveryRows = [
    {id:'recovery-a',url:'/api/google-photos/media/recovery-a?w=2560',title:'Recovery A',loved:true},
    {id:'recovery-b',url:'/api/google-photos/media/recovery-b?w=2560',title:'Recovery B',loved:true}
  ];
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      const id=await remote.evaluate(async()=>{
        const payload={requestId:crypto.randomUUID(),name:'Recovery set',members:[{source:'google',id:'recovery-a'},{source:'google',id:'recovery-b'}]};
        const options=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        const preview=await fetch('/api/admin/manual-feeds/preview',options(payload));
        if(!preview.ok)throw new Error('Fixture preview failed');
        const response=await fetch('/api/admin/manual-feeds',options({...payload,expected:(await preview.json()).revision}));
        if(!response.ok)throw new Error('Could not create recovery feed');return (await response.json()).id;
      });
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByText('Saved manual feeds').click();
      const feed=creator.getByRole('listitem').filter({hasText:'Recovery set'});
      const feedRead=new RegExp('/api/admin/manual-feeds/'+id+'$');
      await remote.route(feedRead,async route=>{
        const response=await route.fetch(),body=await response.json();
        body.members[0].status='ambiguous';body.members[1].status='unavailable';
        body.visibleCount=null;body.exclusionReasons=null;
        await route.fulfill({response,json:body});
      });
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await expect(feed.getByRole('status')).toContainText('No missing references');
      await expect(feed.getByRole('button',{name:'Remove selected missing references'})).toHaveCount(0);
      await remote.unroute(feedRead);
      const missingRow=recoveryRows.pop();
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await expect(feed).toContainText('Position 2 · Google ID: recovery-b');
      await expect(feed).toContainText('can be temporary');
      await feed.getByRole('button',{name:'Cancel missing reference review'}).click();
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await expect(feed.getByRole('button',{name:'Remove selected missing references'})).toBeDisabled();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      recoveryRows.push(missingRow);
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect(feed.getByRole('status')).toContainText('References changed or became unavailable');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      recoveryRows.pop();
      // Navigation during the preflight read must prevent a later removal.
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      const removePath=new RegExp('/api/admin/manual-feeds/'+id+'/members/remove$');
      let heldRead, unexpectedRemoval=0;
      await remote.route(feedRead,route=>{heldRead=route;});
      await remote.route(removePath,route=>{unexpectedRemoval++;return route.abort();});
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect.poll(()=>Boolean(heldRead)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await heldRead.continue();
      await remote.unroute(feedRead);
      await expect(feed.getByRole('status')).toContainText('Missing-reference review changed; no removal was sent');
      assert.equal(unexpectedRemoval,0);
      await remote.unroute(removePath);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      // Changing and restoring the same selection is still newer user intent.
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      heldRead=undefined; unexpectedRemoval=0;
      await remote.route(feedRead,route=>{heldRead=route;});
      await remote.route(removePath,route=>{unexpectedRemoval++;return route.abort();});
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect.poll(()=>Boolean(heldRead)).toBe(true);
      const galleryCheckbox=gallery.locator('.permanent-gallery-grid input[type=checkbox]').first();
      await galleryCheckbox.check(); await galleryCheckbox.uncheck();
      await heldRead.continue();
      await remote.unroute(feedRead);
      await expect(feed.getByRole('status')).toContainText('Missing-reference review changed; no removal was sent');
      assert.equal(unexpectedRemoval,0);
      await remote.unroute(removePath);

      // A failed in-flight removal must clear only its own stale review.
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      let heldSelectionChange;
      await remote.route(removePath,route=>{heldSelectionChange=route;});
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect.poll(()=>Boolean(heldSelectionChange)).toBe(true);
      await galleryCheckbox.check(); await galleryCheckbox.uncheck();
      await heldSelectionChange.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'unconfirmed'})});
      await remote.unroute(removePath);
      await expect(feed.getByRole('status')).toContainText('An earlier missing-reference removal was not confirmed and may have succeeded');
      await expect(feed.getByRole('button',{name:'Remove selected missing references'})).toHaveCount(0);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);

      // Closing Gallery unmounts its owner; an unfinished preflight must not write.
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      heldRead=undefined; unexpectedRemoval=0;
      await remote.route(feedRead,route=>{heldRead=route;});
      await remote.route(removePath,route=>{unexpectedRemoval++;return route.abort();});
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect.poll(()=>Boolean(heldRead)).toBe(true);
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const readSettled=remote.waitForResponse(response=>feedRead.test(response.url()) && response.request().method()==='GET');
      await heldRead.continue(); await readSettled;
      await remote.waitForTimeout(350);
      await remote.unroute(feedRead); await remote.unroute(removePath);
      assert.equal(unexpectedRemoval,0);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await creator.getByText('Saved manual feeds').click();

      // The source can recover after the browser check but before the write.
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      let cleanupBody;
      await remote.route(removePath,async route=>{
        cleanupBody=route.request().postDataJSON();
        recoveryRows.push(missingRow);
        await route.continue();
      });
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect(feed.getByRole('status')).toContainText('Removal not confirmed');
      assert.equal(cleanupBody?.missingOnly,true,'Google missing cleanup must request commit-time revalidation');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      await remote.unroute(removePath);
      recoveryRows.pop();
      await feed.getByRole('button',{name:'Review missing references for Recovery set'}).click();
      await feed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      const conflict=await remote.evaluate(async id=>{
        const control=await (await fetch(`/api/admin/manual-feeds/${id}/playback`)).json();
        return (await fetch(`/api/admin/manual-feeds/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({name:'Recovery renamed',expectedRevision:control.revision})})).status;
      },id);
      assert.equal(conflict,200);
      await feed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect(feed.getByRole('status')).toContainText('Removal not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      const renamed=creator.getByRole('listitem').filter({hasText:'Recovery renamed'});
      recoveryRows.pop();
      await renamed.getByRole('button',{name:'Review missing references for Recovery renamed'}).click();
      await renamed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      let heldMissing;
      await remote.route(removePath,route=>{heldMissing=route;});
      await renamed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect.poll(()=>Boolean(heldMissing)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await heldMissing.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'unconfirmed'})});
      await remote.unroute(removePath);
      await expect(renamed.getByRole('status')).toContainText('An earlier missing-reference removal was not confirmed and may have succeeded');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(id).n,2);
      await renamed.getByRole('button',{name:'Review missing references for Recovery renamed'}).click();
      await renamed.getByRole('checkbox',{name:'Select missing reference 1'}).check();
      await renamed.getByRole('checkbox',{name:'Select missing reference 2'}).check();
      await expect(renamed.getByRole('button',{name:'Remove selected missing references'})).toBeDisabled();
      await renamed.getByRole('checkbox',{name:'Select missing reference 1'}).uncheck();
      await expect(renamed.getByRole('button',{name:'Remove selected missing references'})).toBeEnabled();
      // The unselected reference is still missing; only the selected one may be removed.
      await renamed.getByRole('button',{name:'Remove selected missing references'}).click();
      await expect(renamed.getByRole('status')).toContainText('Removed 1 missing reference');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(id).map(row=>row.source_id),['recovery-a']);
      assert.equal(fixture.state.currentCategory,'Fixture');
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:recoveryRows});

}

async function runGalleryManualFeeds(browser) {
  const rows=[
    {id:'pilot-one',url:'/api/google-photos/media/pilot-one?w=2560&h=1440',title:'Pilot Google',loved:true},
    {id:'pilot-two',url:'/api/google-photos/media/pilot-two?w=2560&h=1440',title:'Pilot Google 2',loved:true},
    {id:'pilot-three',url:'/api/google-photos/media/pilot-three?w=2560&h=1440',title:'Pilot Google 3',loved:true}
  ];
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
    let cacheChecks=0;
    remote.on('request',request=>{const pathname=new URL(request.url()).pathname;
      if(pathname.startsWith('/api/admin/manual-feeds/') && pathname.endsWith('/cache')) cacheChecks++;});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      let failCatalogue = true;
      await remote.route('**/api/admin/manual-feeds',route => {
        if (route.request().method() === 'GET' && failCatalogue) {
          failCatalogue = false;
          return route.fulfill({status:503,body:''});
        }
        return route.continue();
      });
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      const grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      await grid.getByRole('checkbox',{name:'Select a',exact:true}).check();
      await gallery.getByLabel('Library').selectOption('google-cache');
      await expect(grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true})).toBeVisible();
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await expect(creator.getByRole('alert')).toContainText('Manual feeds unavailable');
      await remote.unroute('**/api/admin/manual-feeds');
      let oldRetry;
      await remote.route('**/api/admin/manual-feeds', route => {
        if (!oldRetry) { oldRetry = route; return; }
        return route.continue();
      });
      await creator.getByRole('button',{name:'Retry manual feeds'}).click();
      await expect.poll(() => Boolean(oldRetry)).toBe(true);
      await creator.getByRole('button',{name:'Retry manual feeds'}).click();
      await expect(creator.getByLabel('Feed name')).toBeVisible();
      await oldRetry.fulfill({status:404,body:''});
      await remote.waitForTimeout(250); // Let the obsolete response reach React.
      await expect(creator.getByLabel('Feed name')).toBeVisible();
      await remote.unroute('**/api/admin/manual-feeds');
      await expect(creator).toBeVisible();
      const disabled = await remote.context().newPage();
      try {
        await disabled.route('**/api/admin/manual-feeds', route => route.fulfill({status:404,body:''}));
        await disabled.goto(fixture.url+'/?mode=remote');
        await disabled.getByRole('button',{name:'Image Feeds',exact:true}).click();
        const unavailable = disabled.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/manual-feeds');
        await disabled.getByRole('button',{name:'Gallery',exact:true}).click();
        assert.equal((await unavailable).status(), 404);
        await expect(disabled.getByRole('region',{name:'Create manual feed'})).toHaveCount(0);
      } finally { await disabled.close(); }
      await expect(creator.getByRole('button',{name:'Preview manual feed'})).toBeDisabled();
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await creator.getByLabel('Feed name').fill('Pilot set');
      await creator.getByLabel('Feed name').press('Tab');
      await expect(creator.getByRole('button',{name:'Preview manual feed'})).toBeFocused();
      let held;
      await remote.route('**/api/admin/manual-feeds/resolve-google-selection',route=>{held=route;});
      await creator.getByRole('button',{name:'Preview manual feed'}).click();await expect.poll(()=>Boolean(held)).toBe(true);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await held.continue();await remote.unroute('**/api/admin/manual-feeds/resolve-google-selection');
      await expect(creator.getByRole('alert')).toContainText('Selection changed');
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status')).toContainText('1 selected');
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await expect(creator.getByRole('button',{name:'Save manual feed'})).toBeDisabled();
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await expect(creator.getByRole('button',{name:'Save manual feed'})).toBeDisabled();
      await creator.getByRole('button',{name:'Discard preview'}).click();
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status')).toContainText('1 selected');
      fixture.manualControl.failCommit=true;
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Save not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds').get().n,1);
      await creator.getByText('Saved manual feeds').click();
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(creator).toContainText('Pilot set · 1 references · playback disabled');
      await remote.route('**/api/admin/manual-feeds', route => route.fulfill({status:404,body:''}));
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(creator.getByText('Feed list could not be refreshed; the previous list may be stale.')).toBeVisible();
      await expect(creator).toContainText('Pilot set · 1 references · playback disabled');
      await remote.unroute('**/api/admin/manual-feeds');
      const manualId=fixture.manualDb.prepare('SELECT id FROM manual_feeds WHERE name=?').get('Pilot set').id;
      const scoped=await remote.context().newPage();
      try {
        await scoped.setViewportSize({width:320,height:800});
        await scoped.goto(fixture.url+'/?mode=remote');
        await scoped.getByRole('button',{name:'Image Feeds',exact:true}).click();
        await scoped.getByRole('button',{name:'Gallery',exact:true}).click();
        const scopedGallery=scoped.locator('.permanent-gallery');
        await scopedGallery.getByLabel('Library').selectOption('manual:'+manualId);
        const scopedGrid=scopedGallery.getByRole('list',{name:'Gallery thumbnails'});
        await expect(scopedGrid.getByRole('checkbox',{name:'Select Pilot Google',exact:true})).toBeVisible();
        await scopedGrid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
        await scopedGallery.getByRole('button',{name:'Review selection'}).click();
        const scopedCreator=scopedGallery.getByRole('region',{name:'Create manual feed'});
        const confirmScopedMember=scope=>scope.getByRole('checkbox',{name:'Use the current saved-feed member or members, even if different from the earlier selection'}).check();
        await scopedCreator.getByLabel('Feed name').fill('From scoped set');
        await scopedCreator.getByRole('button',{name:'Preview manual feed'}).click();
        await expect(scopedCreator.getByRole('status')).toContainText('1 selected');
        await confirmScopedMember(scopedCreator);
        let heldAfterSave;
        await scoped.route('**/api/admin/manual-feeds',route=>{
          if(route.request().method()==='GET')heldAfterSave=route;else void route.continue();
        });
        await scopedCreator.getByRole('button',{name:'Save manual feed'}).click();
        await expect(scopedCreator.getByText('From scoped set saved with playback disabled.')).toBeVisible();
        await expect.poll(()=>Boolean(heldAfterSave)).toBe(true);
        const scopedCopy=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').get('From scoped set');
        assert.equal(scopedCopy.playback_enabled,0);
        assert.equal(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(scopedCopy.id).source_id,'pilot-one');
        await scopedCreator.getByLabel('Feed name').fill('Next preview');
        await scopedCreator.getByRole('button',{name:'Preview manual feed'}).click();
        await expect(scopedCreator.getByRole('status')).toContainText('1 selected',{timeout:5000});
        await scopedCreator.getByRole('button',{name:'Discard preview'}).click();
        await heldAfterSave.continue();await scoped.unroute('**/api/admin/manual-feeds');
        const libraries=scopedGallery.getByLabel('Library');
        await expect(libraries.locator('option[value="manual:'+scopedCopy.id+'"]')).toHaveCount(1,{timeout:5000});
        assert.equal(await libraries.inputValue(),'manual:'+manualId);
        await scopedCreator.getByText('Saved manual feeds').click();
        let heldCatalog;
        await scoped.route('**/api/admin/manual-feeds',route=>{
          if(route.request().method()==='GET')heldCatalog=route;else void route.continue();
        });
        await scopedCreator.getByRole('button',{name:'Refresh saved feeds'}).click();
        await expect.poll(()=>Boolean(heldCatalog)).toBe(true);
        await scopedGallery.getByRole('button',{name:'Back to photos'}).click();
        await scopedGrid.getByRole('button',{name:'Open Pilot Google',exact:true}).click();
        const scopedInspector=scopedGallery.getByRole('dialog',{name:'Collection image inspector'});
        await expect(scopedInspector.getByRole('heading')).toContainText('Pilot Google');
        const galleryReads=[],recordGallery=request=>{if(new URL(request.url()).pathname==='/api/admin/permanent-gallery')galleryReads.push(request.url());};
        scoped.on('request',recordGallery);
        const catalogSettled=scoped.waitForResponse(response=>new URL(response.url()).pathname==='/api/admin/manual-feeds'
          && response.request().method()==='GET');
        await heldCatalog.continue();const catalogResponse=await catalogSettled;await catalogResponse.finished();
        await scoped.unroute('**/api/admin/manual-feeds');
        await scoped.clock.runFor(32);
        scoped.off('request',recordGallery);
        assert.equal(galleryReads.length,0,'a delayed catalog refresh must not replace the newer open inspector');
        await expect(scopedGallery.locator('.permanent-gallery-browser')).toHaveAttribute('aria-busy','false');
        await expect(scopedInspector.getByRole('heading')).toContainText('Pilot Google');
        await scopedInspector.getByRole('button',{name:'Back to Gallery'}).click();
        await scopedGallery.getByRole('button',{name:'Review selection'}).click();
        const targetId=await scoped.evaluate(async()=>{
          const payload={requestId:crypto.randomUUID(),name:'Scoped target',members:[{source:'google',id:'pilot-two'}]};
          const options=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
          const preview=await fetch('/api/admin/manual-feeds/preview',options(payload));
          if(!preview.ok)throw new Error('Fixture preview failed');
          const response=await fetch('/api/admin/manual-feeds',options({...payload,expected:(await preview.json()).revision}));
          if(!response.ok)throw new Error('Could not create synthetic target');
          return (await response.json()).id;
        });
        const sourceBefore=structuredClone(rows);
        await scopedCreator.getByRole('button',{name:'Refresh saved feeds'}).click();
        const target=scopedCreator.getByRole('listitem').filter({hasText:'Scoped target'});
        await target.getByRole('button',{name:'Review adding selection to Scoped target'}).click();
        await confirmScopedMember(target);
        await expect(target).toContainText('1 new · 0 already in this feed');
        await target.getByRole('button',{name:'Add reviewed photos'}).click();
        await expect(target.getByRole('status')).toContainText('Added 1 photo reference');
        assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal')
          .all(targetId).map(row=>row.source_id),['pilot-two','pilot-one']);
        await target.getByRole('button',{name:'Undo last addition in Scoped target'}).click();
        await expect(target.getByRole('status')).toContainText('Feed addition undone');
        assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal')
          .all(targetId).map(row=>row.source_id),['pilot-two']);
        await target.getByRole('button',{name:'Review adding selection to Scoped target'}).click();
        await confirmScopedMember(target);
        let heldAddition;
        await scoped.route('**/api/admin/manual-feeds/*/members',route=>{heldAddition=route;});
        await target.getByRole('button',{name:'Add reviewed photos'}).click();
        await expect.poll(()=>Boolean(heldAddition)).toBe(true);
        await scopedGallery.getByRole('button',{name:'Back to photos'}).click();
        await scopedGallery.getByRole('button',{name:'Review selection'}).click();
        const additionSettled=scoped.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members`)
          && response.request().method()==='POST');
        const additionRefresh=scoped.waitForResponse(response=>response.url().endsWith('/api/admin/manual-feeds')
          && response.request().method()==='GET');
        await heldAddition.continue();await additionSettled;await additionRefresh;
        await scoped.unroute('**/api/admin/manual-feeds/*/members');
        await expect(target.getByRole('button',{name:'Review removing selection from Scoped target'})).toBeEnabled();
        await expect(target).not.toContainText('Added 1 photo reference');
        assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal')
          .all(targetId).map(row=>row.source_id),['pilot-two','pilot-one']);
        await expect(target.getByRole('button',{name:'Undo last addition in Scoped target'})).toHaveCount(0);
        await target.getByRole('button',{name:'Review removing selection from Scoped target'}).click();
        await confirmScopedMember(target);
        await target.getByRole('button',{name:'Remove from this feed'}).click();
        await expect(target.getByRole('status')).toContainText('Removed 1 photo reference');
        await target.getByRole('button',{name:'Review adding selection to Scoped target'}).click();
        await confirmScopedMember(target);
        await target.getByRole('button',{name:'Add reviewed photos'}).click();
        await expect(target.getByRole('status')).toContainText('Added 1 photo reference');
        fixture.manualControl.failCommit=true;
        await target.getByRole('button',{name:'Undo last addition in Scoped target'}).click();
        await expect(target.getByRole('status')).toContainText('Undo not confirmed');
        await expect(target.getByRole('status')).toContainText('name, order and members');
        assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal')
          .all(targetId).map(row=>row.source_id),['pilot-two']);
        await expect(target.getByRole('button',{name:'Undo last addition in Scoped target'})).toHaveCount(0);
        await target.getByRole('button',{name:'Review adding selection to Scoped target'}).click();
        await confirmScopedMember(target);
        await target.getByRole('button',{name:'Add reviewed photos'}).click();
        await expect(target.getByRole('status')).toContainText('Added 1 photo reference');
        const addToggle=fixture.manualDb.prepare('UPDATE manual_feeds SET playback_enabled = 1 - playback_enabled WHERE id = ?');
        addToggle.run(targetId);addToggle.run(targetId);
        await target.getByRole('button',{name:'Undo last addition in Scoped target'}).click();
        await expect(target.getByRole('status')).toContainText('Undo not confirmed');
        assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal')
          .all(targetId).map(row=>row.source_id),['pilot-two','pilot-one']);
        await target.getByRole('button',{name:'Review removing selection from Scoped target'}).click();
        await confirmScopedMember(target);
        await target.getByRole('button',{name:'Remove from this feed'}).click();
        await expect(target.getByRole('status')).toContainText('Removed 1 photo reference');
        assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal')
          .all(targetId).map(row=>row.source_id),['pilot-two']);
        assert.deepEqual(rows,sourceBefore);
        await target.getByText('Delete saved feed').click();
        await target.getByRole('button',{name:'Review deletion of Scoped target'}).click();
        await target.getByRole('button',{name:'Confirm deletion of Scoped target'}).click();
        await expect(target).toHaveCount(0);
        let scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'From scoped set'});
        await scopedFeed.getByRole('button',{name:'Rename From scoped set'}).click();
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        await expect(scopedFeed.getByRole('button',{name:'Undo last rename in From scoped set'})).toHaveCount(0);
        await scopedFeed.getByRole('button',{name:'Rename From scoped set'}).click();
        await scopedFeed.getByLabel('New name for From scoped set').fill('Scoped copy renamed');
        let heldRenameCatalog;
        await scoped.route('**/api/admin/manual-feeds',route=>{
          if(route.request().method()==='GET') heldRenameCatalog=route; else void route.continue();
        });
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        await expect.poll(()=>Boolean(heldRenameCatalog)).toBe(true);
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped copy renamed'});
        await expect(scopedFeed.getByRole('button',{name:'Rename Scoped copy renamed'})).toBeEnabled({timeout:5000});
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        await heldRenameCatalog.continue(); await scoped.unroute('**/api/admin/manual-feeds');
        await expect(libraries.locator('option[value="manual:'+scopedCopy.id+'"]')).toContainText('Scoped copy renamed');
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped copy renamed'});
        await scopedFeed.getByRole('button',{name:'Undo last rename in Scoped copy renamed'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'From scoped set'});
        await expect(scopedFeed.getByRole('status')).toContainText('Previous feed name restored');
        assert.equal(fixture.manualDb.prepare('SELECT name FROM manual_feeds WHERE id=?').get(scopedCopy.id).name,'From scoped set');
        await scopedFeed.getByRole('button',{name:'Rename From scoped set'}).click();
        await scopedFeed.getByLabel('New name for From scoped set').fill('Scoped copy renamed');
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped copy renamed'});
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        const toggle=fixture.manualDb.prepare('UPDATE manual_feeds SET playback_enabled = 1 - playback_enabled WHERE id = ?');
        toggle.run(scopedCopy.id);toggle.run(scopedCopy.id);
        await scopedFeed.getByRole('button',{name:'Undo last rename in Scoped copy renamed'}).click();
        await expect(scopedFeed.getByRole('status')).toContainText('Undo not confirmed');
        assert.equal(fixture.manualDb.prepare('SELECT name FROM manual_feeds WHERE id=?').get(scopedCopy.id).name,'Scoped copy renamed');
        await expect(scopedFeed.getByRole('button',{name:'Undo last rename in Scoped copy renamed'})).toHaveCount(0);
        await scopedFeed.getByRole('button',{name:'Rename Scoped copy renamed'}).click();
        await scopedFeed.getByLabel('New name for Scoped copy renamed').fill('From scoped set');
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'From scoped set'});
        await scopedFeed.getByRole('button',{name:'Rename From scoped set'}).click();
        await scopedFeed.getByLabel('New name for From scoped set').fill('Scoped copy renamed');
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped copy renamed'});
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        fixture.manualControl.failCommit=true;
        await scopedFeed.getByRole('button',{name:'Undo last rename in Scoped copy renamed'}).click();
        await expect(scopedFeed.getByRole('status')).toContainText('Undo not confirmed');
        assert.equal(fixture.manualDb.prepare('SELECT name FROM manual_feeds WHERE id=?').get(scopedCopy.id).name,'From scoped set');
        await expect(scopedFeed.getByRole('button',{name:'Undo last rename in Scoped copy renamed'})).toHaveCount(0);
        await scopedCreator.getByRole('button',{name:'Refresh saved feeds'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'From scoped set'});
        await scopedFeed.getByRole('button',{name:'Rename From scoped set'}).click();
        await scopedFeed.getByLabel('New name for From scoped set').fill('Scoped copy renamed');
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped copy renamed'});
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        await scopedFeed.getByRole('button',{name:'Rename Scoped copy renamed'}).click();
        await scopedFeed.getByLabel('New name for Scoped copy renamed').fill('Scoped late rename');
        let heldRename;
        await scoped.route('**/api/admin/manual-feeds/'+scopedCopy.id,route=>{
          if(route.request().method()==='PATCH') heldRename=route; else void route.continue();
        });
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        await expect.poll(()=>Boolean(heldRename)).toBe(true);
        await scopedGallery.getByRole('button',{name:'Back to photos'}).click();
        await scopedGallery.getByRole('button',{name:'Review selection'}).click();
        await heldRename.continue(); await scoped.unroute('**/api/admin/manual-feeds/'+scopedCopy.id);
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped late rename'});
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        await expect(scopedFeed.getByRole('button',{name:'Undo last rename in Scoped late rename'})).toHaveCount(0);
        await scopedFeed.getByRole('button',{name:'Rename Scoped late rename'}).click();
        await scopedFeed.getByLabel('New name for Scoped late rename').fill('Scoped copy renamed');
        await scopedFeed.getByRole('button',{name:'Save name'}).click();
        scopedFeed=scopedCreator.getByRole('listitem').filter({hasText:'Scoped copy renamed'});
        await expect(scopedFeed.getByRole('status')).toContainText('Feed renamed');
        await scopedFeed.getByText('Delete saved feed').click();
        await scopedFeed.getByRole('button',{name:'Review deletion of Scoped copy renamed'}).click();
        await scopedFeed.getByRole('button',{name:'Confirm deletion of Scoped copy renamed'}).click();
        await expect(scopedFeed).toHaveCount(0);
        await expect(libraries.locator('option[value="manual:'+scopedCopy.id+'"]')).toHaveCount(0);
        assert.equal(await libraries.inputValue(),'manual:'+manualId);
        assert.equal(fixture.manualDb.prepare('SELECT playback_enabled FROM manual_feeds WHERE id=?').get(manualId).playback_enabled,0);
        assert.equal(fixture.state.currentCategory,'Fixture');
      } finally { await scoped.close(); }
      let feed=creator.getByRole('listitem').filter({hasText:'Pilot set'});
      await feed.getByRole('button',{name:'Rename Pilot set'}).click();
      await feed.getByLabel('New name for Pilot set').fill('Renamed set');
      fixture.manualControl.failCommit=true;
      await feed.getByRole('button',{name:'Save name'}).click();
      await expect(feed.getByRole('status')).toContainText('Rename not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT name FROM manual_feeds').get().name,'Renamed set');
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      feed=creator.getByRole('listitem').filter({hasText:'Renamed set'});
      await feed.getByRole('button',{name:'Cancel rename'}).click();
      await feed.getByRole('button',{name:'Enable playback for Renamed set'}).click();
      await expect(feed.getByRole('button',{name:'Disable playback for Renamed set'})).toBeVisible();
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await expect(creator.getByRole('alert')).toContainText('Save not confirmed');
      await creator.getByRole('button',{name:'Retry exact save'}).click();
      await expect(creator.getByText('Renamed set saved with playback enabled.')).toBeVisible();
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds').get().n,1);

      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await grid.getByRole('checkbox',{name:'Select Pilot Google 2',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      let heldAppend;
      await remote.route('**/api/admin/manual-feeds/resolve-google-selection',route=>{heldAppend=route;});
      await feed.getByRole('button',{name:'Review adding selection to Renamed set'}).click();
      await expect.poll(()=>Boolean(heldAppend)).toBe(true);
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await heldAppend.continue();await remote.unroute('**/api/admin/manual-feeds/resolve-google-selection');
      await expect(feed.getByRole('status')).toContainText('Selection changed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members').get().n,1);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review adding selection to Renamed set'}).click();
      await expect(feed).toContainText('1 new · 1 already in this feed');
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await expect(feed.getByRole('button',{name:'Add reviewed photos'})).toBeDisabled();
      await expect(feed.getByRole('alert')).toContainText('Selection changed');
      await feed.getByRole('button',{name:'Cancel add'}).click();
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google 2',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review adding selection to Renamed set'}).click();
      await expect(feed).toContainText('1 new · 1 already in this feed');
      fixture.manualControl.failCommit=true;
      await feed.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(feed.getByRole('status')).toContainText('Add not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members').get().n,2);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed).toContainText('2 references');
      await feed.getByRole('button',{name:'Review adding selection to Renamed set'}).click();
      await expect(feed).toContainText('0 new · 2 already in this feed');
      await expect(feed.getByRole('button',{name:'Add reviewed photos'})).toBeDisabled();
      await feed.getByRole('button',{name:'Cancel add'}).click();
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google 3',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review adding selection to Renamed set'}).click();
      await expect(feed).toContainText('1 new · 2 already in this feed');
      await feed.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(feed.getByRole('status')).toContainText('Added 1 photo reference');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members').get().n,3);
      await expect(feed.getByRole('button',{name:'Review ordering selection in Renamed set'})).toBeDisabled();
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).uncheck();
      await grid.getByRole('checkbox',{name:'Select Pilot Google 2',exact:true}).uncheck();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review ordering selection in Renamed set'}).click();
      await expect(feed).toContainText('Selected photo: position 3 of 3');
      await expect(feed).toContainText('smart playback remains weighted');
      await expect(feed.getByRole('button',{name:'Save photo order'})).toBeDisabled();
      await feed.getByLabel('Move to position').fill('4');
      await expect(feed.getByRole('button',{name:'Save photo order'})).toBeDisabled();
      await feed.getByLabel('Move to position').fill('1');
      await gallery.getByRole('button',{name:'Remove selection 1'}).click();
      await expect(feed.getByRole('button',{name:'Save photo order'})).toBeDisabled();
      await expect(feed.getByRole('alert')).toContainText('Selection changed');
      await feed.getByRole('button',{name:'Cancel order'}).click();
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google 3',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review ordering selection in Renamed set'}).click();
      await feed.getByLabel('Move to position').fill('1');
      if (process.env.LUMINA_TEST_ARTIFACTS) await creator.screenshot({path:path.join(process.env.LUMINA_TEST_ARTIFACTS,'manual-feed-order-review.png')});
      fixture.manualControl.failCommit=true;
      await feed.getByRole('button',{name:'Save photo order'}).click();
      await expect(feed.getByRole('status')).toContainText('Move not confirmed');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members ORDER BY ordinal').all().map(row=>row.source_id),['pilot-three','pilot-one','pilot-two']);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await feed.getByRole('button',{name:'Review ordering selection in Renamed set'}).click();
      await expect(feed).toContainText('Selected photo: position 1 of 3');
      await feed.getByLabel('Move to position').fill('2');
      await feed.getByRole('button',{name:'Save photo order'}).click();
      await expect(feed.getByRole('status')).toContainText('Moved the selected reference to position 2');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members ORDER BY ordinal').all().map(row=>row.source_id),['pilot-one','pilot-three','pilot-two']);
      await feed.getByRole('button',{name:'Undo last photo move in Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Previous photo order restored');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members ORDER BY ordinal').all().map(row=>row.source_id),['pilot-three','pilot-one','pilot-two']);
      await feed.getByRole('button',{name:'Review ordering selection in Renamed set'}).click();
      await feed.getByLabel('Move to position').fill('2');
      await feed.getByRole('button',{name:'Save photo order'}).click();
      await expect(feed.getByRole('status')).toContainText('Moved the selected reference to position 2');
      const toggle=fixture.manualDb.prepare('UPDATE manual_feeds SET playback_enabled = 1 - playback_enabled WHERE id = ?');
      toggle.run(manualId); toggle.run(manualId);
      await feed.getByRole('button',{name:'Undo last photo move in Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Undo not confirmed');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members ORDER BY ordinal').all().map(row=>row.source_id),['pilot-one','pilot-three','pilot-two']);
      await expect(feed.getByRole('button',{name:'Undo last photo move in Renamed set'})).toHaveCount(0);
      await feed.getByRole('button',{name:'Review ordering selection in Renamed set'}).click();
      await feed.getByLabel('Move to position').fill('1');
      await feed.getByRole('button',{name:'Save photo order'}).click();
      await expect(feed.getByRole('status')).toContainText('Moved the selected reference to position 1');
      fixture.manualControl.failCommit=true;
      await feed.getByRole('button',{name:'Undo last photo move in Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Undo not confirmed');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members ORDER BY ordinal').all().map(row=>row.source_id),['pilot-one','pilot-three','pilot-two']);
      await expect(feed.getByRole('button',{name:'Undo last photo move in Renamed set'})).toHaveCount(0);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await grid.getByRole('checkbox',{name:'Select Pilot Google 2',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const beforeReferenceCheck=fixture.manualDb.prepare('SELECT feed_id,ordinal,source,source_id FROM manual_feed_members ORDER BY feed_id,ordinal').all();
      const beforeReferencePlayback=structuredClone({category:fixture.state.currentCategory,photo:fixture.state.activePhoto});
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('3 of 3 references resolved');
      assert.deepEqual(fixture.manualDb.prepare('SELECT feed_id,ordinal,source,source_id FROM manual_feed_members ORDER BY feed_id,ordinal').all(),beforeReferenceCheck,'reference check leaves membership untouched');
      assert.deepEqual({category:fixture.state.currentCategory,photo:fixture.state.activePhoto},beforeReferencePlayback,'reference check leaves playback untouched');
      assert.equal(cacheChecks,0,'Gallery and reference review do not inspect cache files');
      await expect(feed.getByRole('status')).toContainText('Missing: 0 · ambiguous: 0 · source unavailable: 0');
      await expect(feed.getByRole('status')).toContainText('3 of 3 currently visible in this feed alone');
      await expect(feed.getByRole('status')).toContainText('does not verify photo files');
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      fixture.manualControl.cache={'pilot-one':'nonempty','pilot-two':'missing','pilot-three':'unavailable'};
      const beforeCacheCategory=fixture.state.currentCategory;
      await feed.getByRole('button',{name:'Check local cache for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('1 of 3 references have nonempty local cache files');
      await expect(feed.getByRole('status')).toContainText('Missing or empty: 1 · check unavailable: 1');
      await expect(feed.getByRole('status')).toContainText('does not validate image content');
      assert.equal(cacheChecks,1,'cache inspection is explicitly requested once');
      assert.equal(fixture.state.currentCategory,beforeCacheCategory,'cache check never selects playback');
      await remote.route('**/api/admin/manual-feeds/*/cache',route=>route.fulfill({json:{capability:'manual-feed-cache-v1',id:'bad',total:3,nonempty:99,missing:0,unavailable:0}}));
      await feed.getByRole('button',{name:'Check local cache for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Local cache status unavailable');
      await remote.unroute('**/api/admin/manual-feeds/*/cache');
      rows[0].rating=1;
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('2 of 3 currently visible in this feed alone');
      await expect(feed.getByRole('status')).toContainText('Excluded: 1 rated 1');
      rows[1].isBroken=true;const oldTitle=rows[2].title;rows[2].title='Blocked fixture';fixture.state.excludedKeywords=['Blocked'];
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('0 of 3 currently visible');
      await expect(feed.getByRole('status')).toContainText('1 rated 1');
      await expect(feed.getByRole('status')).toContainText('1 marked broken');
      await expect(feed.getByRole('status')).toContainText('1 excluded keyword');
      assert.equal(await feed.evaluate(element=>element.scrollWidth<=element.clientWidth),true,'reason summary fits narrow feed');
      assert.equal(fixture.state.currentCategory,'Fixture');rows[0].rating=undefined;
      delete rows[1].isBroken;rows[2].title=oldTitle;fixture.state.excludedKeywords=[];
      const savedRow=rows.pop();
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('2 of 3 references resolved. Missing: 1');
      const issueSummary=feed.getByText('Unresolved reference positions',{exact:true});
      await issueSummary.focus();await remote.keyboard.press('Enter');
      let issues=feed.getByRole('list',{name:'Unresolved reference positions'});
      await expect(issues).toContainText('Position 2 · Google · missing');
      await expect(issues).not.toContainText('pilot-three');
      assert.equal(await issues.locator('img,a').count(),0,'reference summary does not expose URLs or fetch images');
      await expect(feed).toContainText('Positions are one-based saved-feed order from the last check');
      await expect(feed).toContainText('Ambiguous means multiple source matches');
      await expect(feed).toContainText('not that the provider is disconnected');
      assert.equal(fixture.state.currentCategory,'Fixture');
      const reorder=ids=>{
        fixture.manualDb.prepare('UPDATE manual_feed_members SET ordinal=ordinal+10 WHERE feed_id=?').run(manualId);
        for(const [index,id] of ids.entries())fixture.manualDb.prepare('UPDATE manual_feed_members SET ordinal=? WHERE feed_id=? AND source_id=?').run(index,manualId,id);
      };
      reorder(['pilot-three','pilot-one','pilot-two']);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      await expect(feed.getByRole('status')).toContainText('check references again');
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await feed.getByText('Unresolved reference positions',{exact:true}).click();
      await expect(feed.getByRole('list',{name:'Unresolved reference positions'})).toContainText('Position 1 · Google · missing');
      reorder(['pilot-one','pilot-three','pilot-two']);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      rows.push(savedRow, {...savedRow});
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('2 of 3 references resolved. Missing: 0 · ambiguous: 1');
      await feed.getByText('Unresolved reference positions',{exact:true}).click();
      issues=feed.getByRole('list',{name:'Unresolved reference positions'});
      await expect(issues).toContainText('Position 2 · Google · ambiguous');
      rows.pop(); rows.pop();
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('references are unavailable');
      assert.equal(fixture.state.currentCategory,'Fixture');
      rows.push(savedRow);
      const savedFeedRead=/\/api\/admin\/manual-feeds\/[a-f0-9-]+$/;
      await remote.route(savedFeedRead,async route=>{
        const response=await route.fetch(),body=await response.json();
        body.members[0].reference={source:'local',id:'synthetic-local'};body.visibleCount=null;body.exclusionReasons=null;
        await route.fulfill({response,json:body});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Reference status unavailable');
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Selection not confirmed');
      assert.equal(fixture.state.currentCategory,'Fixture'); assert.equal(fixture.count('change-category'),0);
      await remote.unroute(savedFeedRead);
      await remote.route(savedFeedRead,async route=>{
        const response=await route.fetch(),body=await response.json();
        body.members[0]={reference:body.members[0].reference,status:'unavailable'};
        body.members[1]={reference:{source:'local',id:'00000000-0000-4000-8000-000000000001'},status:'ambiguous'};
        body.visibleCount=null;body.exclusionReasons=null;
        await route.fulfill({response,json:body});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('source unavailable: 1');
      await feed.getByText('Unresolved reference positions',{exact:true}).click();
      issues=feed.getByRole('list',{name:'Unresolved reference positions'});
      await expect(issues).toContainText('Position 1 · Google · source unavailable');
      await expect(issues).toContainText('Position 2 · Local · ambiguous');
      await expect(issues).not.toContainText('00000000-0000-4000-8000-000000000001');
      assert.equal(await feed.evaluate(element=>element.scrollWidth<=element.clientWidth),true,'reference positions fit narrow feed');
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      await expect(feed.getByRole('status')).toContainText('references are unavailable');
      assert.equal(fixture.state.currentCategory,'Fixture'); assert.equal(fixture.count('change-category'),0);
      await remote.unroute(savedFeedRead);
      await remote.route(savedFeedRead,async route=>{
        const response=await route.fetch(),body=await response.json();body.members[0].reference=null;
        await route.fulfill({response,json:body});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Reference status unavailable');
      await remote.unroute(savedFeedRead);
      await remote.route(savedFeedRead,async route=>{
        const response=await route.fetch(),body=await response.json();body.exclusionReasons={rating:1};
        await route.fulfill({response,json:body});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Reference status unavailable');
      await remote.unroute(savedFeedRead);
      await remote.route(savedFeedRead,async route=>{
        const response=await route.fetch(),body=await response.json();
        body.members=Array.from({length:200},(_,i)=>({reference:{source:'google',id:`private-synthetic-${i}`},status:'missing'}));
        body.visibleCount=null;body.exclusionReasons=null;await route.fulfill({response,json:body});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await feed.getByText('Unresolved reference positions',{exact:true}).click();
      issues=feed.getByRole('list',{name:'Unresolved reference positions'});
      await expect(issues.locator('li')).toHaveCount(200);
      await expect(issues).toContainText('Position 200 · Google · missing');
      await expect(issues).not.toContainText('private-synthetic-');
      await remote.unroute(savedFeedRead);
      let releaseReferenceRead;
      await remote.route(savedFeedRead,async route=>{
        if (releaseReferenceRead) return route.continue();
        const response=await route.fetch(),body=await response.json();
        body.members[0]={reference:body.members[0].reference,status:'unavailable'};
        body.visibleCount=null;body.exclusionReasons=null;
        releaseReferenceRead=()=>route.fulfill({response,json:body}).catch(()=>{});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect.poll(()=>Boolean(releaseReferenceRead)).toBe(true);
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await expect(feed.getByRole('status')).toContainText('Reference check cleared. Check references again.');
      await expect(feed.getByRole('button',{name:'Check references for Renamed set'})).toBeEnabled();
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('3 of 3 references resolved');
      await releaseReferenceRead();
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      await expect(feed.getByRole('status')).toContainText('3 of 3 references resolved');
      await remote.unroute(savedFeedRead);
      let releasePreRefresh;
      await remote.route(savedFeedRead,async route=>{
        if (releasePreRefresh) return route.continue();
        const response=await route.fetch(),body=await response.json();
        body.members[0]={reference:body.members[0].reference,status:'unavailable'};
        body.visibleCount=null;body.exclusionReasons=null;
        releasePreRefresh=()=>route.fulfill({response,json:body}).catch(()=>{});
      });
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect.poll(()=>Boolean(releasePreRefresh)).toBe(true);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed.getByRole('status')).toContainText('Feed list refresh requested; check references again.');
      await expect(feed.getByRole('button',{name:'Check references for Renamed set'})).toBeEnabled();
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('3 of 3 references resolved');
      await releasePreRefresh();
      await expect(feed.getByRole('status')).toContainText('3 of 3 references resolved');
      await expect(feed.getByText('Unresolved reference positions',{exact:true})).toHaveCount(0);
      await remote.unroute(savedFeedRead);
      rows.pop();reorder(['pilot-three','pilot-one','pilot-two']);
      let releaseCatalog,releaseDuringRefresh;
      await remote.route('**/api/admin/manual-feeds',async route=>{
        const response=await route.fetch();releaseCatalog=()=>route.fulfill({response}).catch(()=>{});
      });
      await remote.route(savedFeedRead,async route=>{
        if(releaseDuringRefresh)return route.continue();
        const response=await route.fetch();releaseDuringRefresh=()=>route.fulfill({response}).catch(()=>{});
      });
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect.poll(()=>Boolean(releaseCatalog)).toBe(true);
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect.poll(()=>Boolean(releaseDuringRefresh)).toBe(true);
      reorder(['pilot-one','pilot-three','pilot-two']);
      await releaseCatalog();
      await expect(feed.getByRole('status')).toContainText('Feed list refresh requested; check references again.');
      await expect(feed.getByRole('button',{name:'Check references for Renamed set'})).toBeEnabled();
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('2 of 3 references resolved. Missing: 1');
      await feed.getByText('Unresolved reference positions',{exact:true}).click();
      await expect(feed.getByRole('list',{name:'Unresolved reference positions'})).toContainText('Position 2 · Google · missing');
      await releaseDuringRefresh();
      await expect(feed.getByRole('list',{name:'Unresolved reference positions'})).toContainText('Position 2 · Google · missing');
      await remote.unroute(savedFeedRead);await remote.unroute('**/api/admin/manual-feeds');rows.push(savedRow);
      // Start a new check in a later browser task after catalog JSON, before a deferred React effect.
      await remote.evaluate(()=>{
        const original=window.fetch;window.__catalogProbe={started:false,disabled:null};
        const handler=event=>{
          if(event.data!=='lumina-fixture-after-catalog')return;
          const button=document.querySelector('[aria-label="Check references for Renamed set"]');
          window.__catalogProbe={started:true,disabled:button?.disabled};button?.click();
        };
        window.__catalogProbeHandler=handler;window.addEventListener('message',handler);
        window.fetch=async(...args)=>{
          const response=await original(...args),url=new URL(typeof args[0]==='string'?args[0]:args[0].url,location.href);
          if(url.pathname==='/api/admin/manual-feeds'){
            window.fetch=original;const json=response.json.bind(response);
            response.json=async()=>{const data=await json();window.postMessage('lumina-fixture-after-catalog','*');return data;};
          }
          return response;
        };
      });
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect.poll(()=>remote.evaluate(()=>window.__catalogProbe.started)).toBe(true);
      assert.equal(await remote.evaluate(()=>window.__catalogProbe.disabled),false,'new check may start after catalog settlement');
      await expect(feed.getByRole('status')).toContainText('3 of 3 references resolved');
      await remote.evaluate(()=>{window.removeEventListener('message',window.__catalogProbeHandler);delete window.__catalogProbeHandler;delete window.__catalogProbe;});
      let releaseTimedRead;
      await remote.evaluate(()=>{window.__originalReferenceTimeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>{
        if(ms===10000){queueMicrotask(()=>fn(...args));return 0;}return window.__originalReferenceTimeout(fn,ms,...args);
      };});
      await remote.route(savedFeedRead,route=>{releaseTimedRead=()=>route.abort().catch(()=>{});});
      await feed.getByRole('button',{name:'Check references for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Reference status unavailable. Check the source and try again.');
      await expect(feed.getByRole('button',{name:'Check references for Renamed set'})).toBeEnabled();
      await remote.evaluate(()=>{window.setTimeout=window.__originalReferenceTimeout;delete window.__originalReferenceTimeout;});
      if(releaseTimedRead)await releaseTimedRead();await remote.unroute(savedFeedRead);
      let observedSelection;
      await remote.route('**/api/state/categories',async route=>{
        observedSelection=route.request().postDataJSON().expectedCategories;
        fixture.state.currentCategory='Google Photos';
        await route.continue();
      });
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Selection changed elsewhere. Reload this page and review');
      assert.deepEqual(observedSelection,['Fixture']);assert.equal(fixture.state.currentCategory,'Google Photos');
      assert.equal(fixture.count('change-category'),0);
      await remote.unroute('**/api/state/categories');fixture.state.currentCategory='Fixture';
      await remote.route('**/api/state/categories',route=>route.fulfill({status:404,contentType:'application/json',body:'{}'}));
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Selection not confirmed');
      assert.equal(fixture.state.currentCategory,'Fixture');assert.equal(fixture.count('change-category'),0);
      await remote.unroute('**/api/state/categories');
      fixture.manualControl.failCategorySave=true;
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Selection not confirmed');
      await expect(feed.getByRole('button',{name:'Stop using Renamed set'})).toBeVisible();
      await expect.poll(()=>rows.some(row=>row.url===fixture.state.activePhoto?.url)).toBe(true);
      await feed.getByRole('button',{name:'Stop using Renamed set'}).click();
      await expect.poll(()=>fixture.state.currentCategory).toBe('Google Photos');
      await feed.getByRole('button',{name:'Play only Renamed set'}).click();
      await expect(feed.getByRole('button',{name:'Stop using Renamed set'})).toBeVisible();
      await feed.getByText('Delete saved feed').click();
      await feed.getByRole('button',{name:'Review deletion of Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Stop using this feed');
      await expect.poll(()=>rows.some(row=>row.url===fixture.state.activePhoto?.url)).toBe(true);

      await feed.getByRole('button',{name:'Review removing selection from Renamed set'}).click();
      await expect(feed).toContainText('3 in this feed · 0 not in this feed');
      await expect(feed.getByRole('alert')).toContainText('Keep at least one photo');
      await expect(feed.getByRole('button',{name:'Remove from this feed'})).toBeDisabled();
      await feed.getByRole('button',{name:'Cancel remove'}).click();
      const active=rows.find(row=>row.url===fixture.state.activePhoto?.url), sourceBefore=structuredClone(rows);
      assert.ok(active);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      for(const row of rows.filter(row=>row.id!==active.id))
        await grid.getByRole('checkbox',{name:`Select ${row.title}`,exact:true}).uncheck();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review removing selection from Renamed set'}).click();
      await expect(feed).toContainText('1 in this feed · 0 not in this feed');
      await expect(feed).toContainText('original photos, ratings and comments stay unchanged');
      if (process.env.LUMINA_TEST_ARTIFACTS) await creator.screenshot({path:path.join(process.env.LUMINA_TEST_ARTIFACTS,'manual-feed-remove-review.png')});
      fixture.manualControl.failCommit=true;
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Remove not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members').get().n,2);
      await expect.poll(()=>rows.some(row=>row.id!==active.id && row.url===fixture.state.activePhoto?.url)).toBe(true);
      assert.equal(fixture.state.currentCategory.startsWith('manual:'),true);
      assert.deepEqual(rows,sourceBefore);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed).toContainText('2 references');
      await feed.getByRole('button',{name:'Review removing selection from Renamed set'}).click();
      await expect(feed).toContainText('0 in this feed · 1 not in this feed');
      await expect(feed.getByRole('button',{name:'Remove from this feed'})).toBeDisabled();
      await feed.getByRole('button',{name:'Cancel remove'}).click();
      const next=rows.find(row=>row.id!==active.id);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await grid.getByRole('checkbox',{name:`Select ${active.title}`,exact:true}).uncheck();
      await grid.getByRole('checkbox',{name:`Select ${next.title}`,exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await feed.getByRole('button',{name:'Review removing selection from Renamed set'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 1 photo reference from this feed');
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members').get().n,1);
      assert.deepEqual(rows,sourceBefore);
      const survivorId=fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members').get().source_id;
      rows.splice(rows.findIndex(row=>row.id===survivorId),1);
      fixture.manualControl.failPlaybackCommit=true;
      await feed.getByRole('button',{name:'Disable playback for Renamed set'}).click();
      await expect(feed.getByRole('status')).toContainText('Change not confirmed');
      assert.equal(fixture.manualDb.prepare('SELECT playback_enabled n FROM manual_feeds').get().n,0);
      await expect.poll(()=>fixture.state.activePhoto).toBe(null);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed.getByRole('button',{name:'Enable playback for Renamed set'})).toBeVisible();
      await feed.getByRole('button',{name:'Stop using Renamed set'}).click();
      await expect.poll(()=>fixture.state.currentCategory).toBe('Google Photos');
      await remote.addStyleTag({content:'html { font-size: 200% !important; }'});
      assert.equal(await remote.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:rows});
  const duplicateRows = [
    {id:'copy-a',url:'/api/google-photos/media/copy-a?w=2560&h=1440',title:'Copy A',loved:true,rating:4},
    {id:'copy-b',url:'/api/google-photos/media/copy-b?w=2560&h=1440',title:'Copy B',loved:true,rating:2},
    {id:'copy-c',url:'/api/google-photos/media/copy-c?w=2560&h=1440',title:'Copy C',loved:true,rating:5}
  ];
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(); await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      const original=await remote.evaluate(async members=>{
        const payload={requestId:crypto.randomUUID(),name:'Original set',members};
        const options=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        const preview=await fetch('/api/admin/manual-feeds/preview',options(payload));
        if(!preview.ok)throw new Error('Fixture preview failed');
        const response=await fetch('/api/admin/manual-feeds',options({...payload,expected:(await preview.json()).revision}));
        if(!response.ok)throw new Error('Fixture creation failed');return response.json();
      },duplicateRows.map(({id})=>({source:'google',id})));
      const sourceBefore=structuredClone(duplicateRows);
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByText('Saved manual feeds').click();
      const feed=creator.getByRole('listitem').filter({hasText:'Original set'});
      const removed=duplicateRows.pop();
      await feed.getByRole('button',{name:'Duplicate Original set'}).click();
      await expect(creator.getByRole('alert')).toContainText('references must be available');
      duplicateRows.push(removed);
      await feed.getByRole('button',{name:'Duplicate Original set'}).click();
      await expect(creator).toContainText('Snapshot of Original set: 3 references in saved order');
      await expect(creator).toContainText('Later membership or order changes to the original feed will not update this copy');
      await expect(creator).toContainText('Photos and ratings remain shared');
      await expect(creator.getByLabel('Feed name')).toHaveValue('Original set copy');
      await creator.getByLabel('Feed name').fill('Original set');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('already has that name');
      await creator.getByLabel('Feed name').fill('Personal duplicate');
      duplicateRows.pop();
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Preview unavailable');
      duplicateRows.push(removed);
      if (process.env.LUMINA_TEST_ARTIFACTS) await creator.screenshot({path:path.join(process.env.LUMINA_TEST_ARTIFACTS,'manual-feed-duplicate-review.png')});
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status')).toContainText('3 references in snapshot');
      duplicateRows.pop();
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Photo references changed');
      duplicateRows.push(removed);
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status')).toContainText('3 references in snapshot');
      await remote.evaluate(async members=>{
        const payload={requestId:crypto.randomUUID(),name:'Personal duplicate',members};
        const options=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        const preview=await fetch('/api/admin/manual-feeds/preview',options(payload));
        if(!preview.ok)throw new Error('Fixture preview failed');
        const response=await fetch('/api/admin/manual-feeds',options({...payload,expected:(await preview.json()).revision}));
        if(!response.ok)throw new Error('Competing fixture creation failed');
      },duplicateRows.map(({id})=>({source:'google',id})));
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('feed list changed');
      await creator.getByLabel('Feed name').fill('Final copy');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status')).toContainText('3 references in snapshot');
      assert.deepEqual(duplicateRows,sourceBefore);
      const change=fixture.manualDb.prepare('UPDATE manual_feed_members SET ordinal=? WHERE feed_id=? AND ordinal=?');
      change.run(99,original.id,0);change.run(0,original.id,1);change.run(1,original.id,99);
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('feed list changed');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await expect(creator.getByRole('status')).toContainText('3 references in snapshot');
      fixture.manualControl.failCommit=true;
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Save not confirmed');
      await remote.route('**/api/admin/manual-feeds',route=>route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({code:'name-conflict'})}));
      await creator.getByRole('button',{name:'Retry exact save'}).click();
      await expect(creator.getByRole('alert')).toContainText('Save not confirmed');
      await expect(creator.getByRole('button',{name:'Retry exact save'})).toBeEnabled();
      await remote.unroute('**/api/admin/manual-feeds');
      await creator.getByRole('button',{name:'Retry exact save'}).click();
      await expect(creator.getByText('Final copy saved with playback disabled.')).toBeVisible();
      const copies=fixture.manualDb.prepare('SELECT id,playback_enabled FROM manual_feeds WHERE name=?').all('Final copy');
      assert.equal(copies.length,1);assert.equal(copies[0].playback_enabled,0);
      const ordered=id=>fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(id).map(row=>row.source_id);
      assert.deepEqual(ordered(copies[0].id),['copy-a','copy-b','copy-c']);
      assert.deepEqual(ordered(original.id),['copy-b','copy-a','copy-c']);
      assert.deepEqual(duplicateRows,sourceBefore);
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      const copy=creator.getByRole('listitem').filter({hasText:'Final copy'});
      await copy.getByText('Delete saved feed').click();
      await expect(copy).toContainText('not the original photos, ratings or comments');
      await copy.getByRole('button',{name:'Review deletion of Final copy'}).click();
      await expect(copy.getByRole('button',{name:'Confirm deletion of Final copy'})).toBeVisible();
      const deletionPath = `**/api/admin/manual-feeds/${copies[0].id}`;
      await remote.route(deletionPath, route => route.request().method() === 'DELETE'
        ? route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({code:'feed-in-use'})}) : route.continue());
      await copy.getByRole('button',{name:'Confirm deletion of Final copy'}).click();
      await expect(copy).toContainText('Choose a different restart category');
      await remote.unroute(deletionPath);
      await copy.getByRole('button',{name:'Review deletion of Final copy'}).click();
      await expect(copy.getByRole('button',{name:'Confirm deletion of Final copy'})).toBeVisible();
      fixture.manualControl.failCommit=true;
      await copy.getByRole('button',{name:'Confirm deletion of Final copy'}).click();
      await expect(copy).toHaveCount(0);
      assert.equal(fixture.manualDb.prepare('SELECT count(*) n FROM manual_feeds WHERE id=?').get(copies[0].id).n,0);
      assert.deepEqual(ordered(original.id),['copy-b','copy-a','copy-c']);
      assert.deepEqual(duplicateRows,sourceBefore);
      await remote.addStyleTag({content:'html { font-size: 200% !important; }'});
      assert.equal(await remote.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:duplicateRows});

  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('google-cache');
      await gallery.getByRole('list',{name:'Gallery thumbnails'}).getByRole('checkbox',{name:'Select Pilot Google',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByLabel('Feed name').fill('Capacity fixture');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await remote.route('**/api/admin/manual-feeds',route=>route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({code:'feed-limit'})}));
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('limit of 200 saved feeds');
      await remote.unroute('**/api/admin/manual-feeds');
      await creator.getByRole('button',{name:'Preview manual feed'}).click();
      await remote.route('**/api/admin/manual-feeds',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'unconfirmed'})}));
      await creator.getByRole('button',{name:'Save manual feed'}).click();
      await expect(creator.getByRole('alert')).toContainText('Save not confirmed');
      await remote.unroute('**/api/admin/manual-feeds');
      await remote.route('**/api/admin/manual-feeds',route=>route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({code:'feed-limit'})}));
      await creator.getByRole('button',{name:'Retry exact save'}).click();
      await expect(creator.getByRole('alert')).toContainText('Save not confirmed');
      await expect(creator.getByRole('button',{name:'Retry exact save'})).toBeEnabled();
      await remote.unroute('**/api/admin/manual-feeds');
      await remote.route('**/api/admin/manual-feeds',route=>route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({code:'preview-conflict'})}));
      await creator.getByRole('button',{name:'Retry exact save'}).click();
      await expect(creator.getByText('The preview is now stale.',{exact:false})).toBeVisible();
      await expect(creator.getByText('The preview is now stale.',{exact:false})).toContainText('cannot prove');
      await creator.getByRole('button',{name:'Discard retry and review again'}).click();
      await expect(creator.getByRole('alert')).toContainText('Previous save remains unconfirmed');
      await remote.unroute('**/api/admin/manual-feeds');
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:rows});

  await runMissingGoogleCleanup(browser);

  const batchRows = [
    {id:'pilot-one',url:'/api/google-photos/media/pilot-one?w=2560&h=1440',title:'Pilot Google',loved:true},
    {id:'pilot-two',url:'/api/google-photos/media/pilot-two?w=2560&h=1440',title:'Pilot Google 2',loved:true},
    {id:'pilot-three',url:'/api/google-photos/media/pilot-three?w=2560&h=1440',title:'Pilot Google 3',loved:true},
    ...Array.from({length:23},(_,i)=>({id:`extra-${i}`,url:`/api/google-photos/media/extra-${i}?w=2560&h=1440`,
      title:`Extra ${String(i).padStart(2,'0')}`,loved:true}))
  ];
  await withFixture(browser,async ({page,fixture})=>{
    const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      const targetId=await remote.evaluate(async()=>{
        const payload={requestId:crypto.randomUUID(),name:'Undo batch fixture',members:[{source:'google',id:'pilot-one'}]};
        const options=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        const preview=await fetch('/api/admin/manual-feeds/preview',options(payload));
        if(!preview.ok)throw new Error('fixture preview failed');
        const saved=await fetch('/api/admin/manual-feeds',options({...payload,expected:(await preview.json()).revision}));
        if(!saved.ok)throw new Error('fixture save failed');return (await saved.json()).id;
      });
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('google-cache');
      await gallery.getByRole('checkbox',{name:'Select Pilot Google 2',exact:true}).check();
      await gallery.getByRole('checkbox',{name:'Select Pilot Google 3',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const creator=gallery.getByRole('region',{name:'Create manual feed'});
      await creator.getByText('Saved manual feeds').click();
      const feed=creator.getByRole('listitem').filter({hasText:'Undo batch fixture'});
      await feed.getByRole('button',{name:'Review adding selection to Undo batch fixture'}).click();
      await expect(feed).toContainText('2 new');
      await feed.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(feed.getByRole('status')).toContainText('Added 2 photo references');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one','pilot-two','pilot-three']);
      await feed.getByRole('button',{name:'Undo last addition in Undo batch fixture'}).click();
      await expect(feed.getByRole('status')).toContainText('Feed addition undone');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one']);
      await feed.getByRole('button',{name:'Review adding selection to Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(feed.getByRole('status')).toContainText('Added 2 photo references');
      let heldRemoval;
      await remote.route('**/api/admin/manual-feeds/*/members/remove',route=>{heldRemoval=route;});
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect.poll(()=>Boolean(heldRemoval)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const removalSettled=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members/remove`)
        && response.request().method()==='POST');
      const removalRefresh=remote.waitForResponse(response=>response.url().endsWith('/api/admin/manual-feeds')
        && response.request().method()==='GET');
      await heldRemoval.continue(); await removalSettled; await removalRefresh;
      await remote.unroute('**/api/admin/manual-feeds/*/members/remove');
      await expect(feed.getByRole('button',{name:'Review adding selection to Undo batch fixture'})).toBeEnabled();
      await expect(feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'})).toHaveCount(0);
      await expect(feed).not.toContainText('Removed 2 photo references');
      await expect(feed.getByRole('status')).toContainText('An earlier feed change finished');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one']);
      await feed.getByRole('button',{name:'Review adding selection to Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(feed.getByRole('status')).toContainText('Added 2 photo references');
      let uncertainRemoval;
      await remote.route('**/api/admin/manual-feeds/*/members/remove',route=>{uncertainRemoval=route;});
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect.poll(()=>Boolean(uncertainRemoval)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      let heldNextPage;
      await remote.route('**/api/admin/permanent-gallery?*',route=>{
        if (new URL(route.request().url()).searchParams.get('page')==='2') heldNextPage=route;
        else void route.continue();
      });
      await gallery.getByRole('button',{name:'Open Extra 20',exact:true}).click();
      const inspector=gallery.getByRole('dialog',{name:'Collection image inspector'});
      await inspector.getByRole('button',{name:'Next image',exact:true}).click();
      await expect.poll(()=>Boolean(heldNextPage)).toBe(true);
      const uncertainRemovalResult=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members/remove`)
        && response.request().method()==='POST');
      await uncertainRemoval.fetch();
      await uncertainRemoval.fulfill({status:503,contentType:'application/json',body:'{}'});
      assert.equal((await uncertainRemovalResult).status(),503);
      const hiddenFeed=gallery.locator('.gallery-manual-feed li').filter({hasText:'Undo batch fixture'});
      await expect(hiddenFeed.locator('[role="status"]')).toContainText('An earlier feed change was not confirmed and may have succeeded');
      await heldNextPage.continue();
      await expect(inspector.getByRole('heading')).toContainText('Extra 21');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await remote.unroute('**/api/admin/manual-feeds/*/members/remove');
      await inspector.getByRole('button',{name:'Back to Gallery'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      await expect(feed.getByRole('status')).toContainText('saved-feed list may be out of date');
      await expect(feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'})).toHaveCount(0);
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one']);
      await expect(feed).toContainText('3 references');
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed).toContainText('1 references');
      await feed.getByRole('button',{name:'Review adding selection to Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Add reviewed photos'}).click();
      await expect(feed.getByRole('status')).toContainText('Added 2 photo references');
      const sourceBefore=structuredClone(batchRows);
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one']);
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect(feed.getByRole('status')).toContainText('Feed removal undone in its original order');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one','pilot-two','pilot-three']);
      assert.deepEqual(batchRows,sourceBefore);
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      let heldRestore;
      await remote.route('**/api/admin/manual-feeds/*/members/restore',route=>{heldRestore=route;});
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect.poll(()=>Boolean(heldRestore)).toBe(true);
      // Review stays open while the user starts a newer inspector transition.
      let heldPreviousPage;
      await remote.route('**/api/admin/permanent-gallery?*',route=>{
        if (new URL(route.request().url()).searchParams.get('page')==='1') heldPreviousPage=route;
        else void route.continue();
      });
      await gallery.getByRole('button',{name:'Open Extra 21',exact:true}).click();
      const laterInspector=gallery.getByRole('dialog',{name:'Collection image inspector'});
      await laterInspector.getByRole('button',{name:'Previous image',exact:true}).click();
      await expect.poll(()=>Boolean(heldPreviousPage)).toBe(true);
      const restoreSettled=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members/restore`)
        && response.request().method()==='POST');
      const restoreRefresh=remote.waitForResponse(response=>response.url().endsWith('/api/admin/manual-feeds')
        && response.request().method()==='GET');
      await heldRestore.continue(); await restoreSettled; await restoreRefresh;
      await expect(hiddenFeed.locator('[role="status"]')).toContainText('Feed removal undone in its original order');
      await expect(hiddenFeed.locator('[role="status"]')).toContainText('Gallery may be out of date');
      await heldPreviousPage.continue();
      await expect(laterInspector.getByRole('heading')).toContainText('Extra 20');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await remote.unroute('**/api/admin/manual-feeds/*/members/restore');
      await laterInspector.getByRole('button',{name:'Back to Gallery'}).click();
      await expect.poll(()=>fixture.manualDb.prepare('SELECT count(*) n FROM manual_feed_members WHERE feed_id=?').get(targetId).n).toBe(3);
      await expect(feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'})).toBeEnabled();
      await expect(feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'})).toHaveCount(0);
      await expect(feed.getByRole('status')).toContainText('Gallery may be out of date');
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      let previewRestore;
      await remote.route('**/api/admin/manual-feeds/*/members/restore',route=>{previewRestore=route;});
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect.poll(()=>Boolean(previewRestore)).toBe(true);
      await gallery.getByText('More options',{exact:true}).click();
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      const matchingPreview=gallery.getByRole('region',{name:'Matching image preview'});
      await expect(matchingPreview).toContainText('26 observed matches');
      const previewRestoreSettled=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members/restore`)
        && response.request().method()==='POST');
      const previewRestoreRefresh=remote.waitForResponse(response=>response.url().endsWith('/api/admin/manual-feeds')
        && response.request().method()==='GET');
      await previewRestore.continue();await previewRestoreSettled;await previewRestoreRefresh;
      await remote.unroute('**/api/admin/manual-feeds/*/members/restore');
      await expect(feed.getByRole('status')).toContainText('Gallery may be out of date');
      await expect(matchingPreview).toContainText('26 observed matches');
      await matchingPreview.getByRole('button',{name:'Cancel preview'}).click();
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      let ratingRestore;
      await remote.route('**/api/admin/manual-feeds/*/members/restore',route=>{ratingRestore=route;});
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect.poll(()=>Boolean(ratingRestore)).toBe(true);
      const quickRate=gallery.getByRole('button',{name:/^Rate Extra 20/});
      await quickRate.click();await expect(quickRate).toHaveAttribute('aria-expanded','true');await quickRate.focus();
      const ratingRestoreSettled=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members/restore`)
        && response.request().method()==='POST');
      const ratingRestoreRefresh=remote.waitForResponse(response=>response.url().endsWith('/api/admin/manual-feeds')
        && response.request().method()==='GET');
      await ratingRestore.continue();await ratingRestoreSettled;await ratingRestoreRefresh;
      await remote.unroute('**/api/admin/manual-feeds/*/members/restore');
      await expect(feed.getByRole('status')).toContainText('Gallery may be out of date');
      await expect(quickRate).toHaveAttribute('aria-expanded','true');await expect(quickRate).toBeFocused();
      await quickRate.click();
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      let uncertainRestore;
      await remote.route('**/api/admin/manual-feeds/*/members/restore',route=>{uncertainRestore=route;});
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect.poll(()=>Boolean(uncertainRestore)).toBe(true);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const uncertainRestoreResult=remote.waitForResponse(response=>response.url().endsWith(`/api/admin/manual-feeds/${targetId}/members/restore`)
        && response.request().method()==='POST');
      await uncertainRestore.fetch();
      await uncertainRestore.fulfill({status:503,contentType:'application/json',body:'{}'});
      assert.equal((await uncertainRestoreResult).status(),503);
      await remote.unroute('**/api/admin/manual-feeds/*/members/restore');
      await expect(feed.getByRole('status')).toContainText('An earlier Undo was not confirmed and may have succeeded');
      await expect(feed.getByRole('status')).toContainText('saved-feed list may be out of date');
      await expect(feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'})).toHaveCount(0);
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one','pilot-two','pilot-three']);
      await expect(feed).toContainText('1 references');
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed).toContainText('3 references');
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      let restoreRequests=0;
      await remote.route('**/api/admin/manual-feeds/*/members/restore',async route=>{
        restoreRequests++; await route.fetch(); await route.fulfill({status:503,contentType:'application/json',body:'{}'});
      });
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect(feed.getByRole('status')).toContainText('Undo not confirmed');
      await expect(feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'})).toHaveCount(0);
      assert.equal(restoreRequests,1);
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one','pilot-two','pilot-three']);
      await remote.unroute('**/api/admin/manual-feeds/*/members/restore');
      await creator.getByRole('button',{name:'Refresh saved feeds'}).click();
      await expect(feed).toContainText('3 references');
      await feed.getByRole('button',{name:'Review removing selection from Undo batch fixture'}).click();
      await feed.getByRole('button',{name:'Remove from this feed'}).click();
      await expect(feed.getByRole('status')).toContainText('Removed 2 photo references');
      const path=fixture.url+'/api/admin/manual-feeds/'+targetId,headers={Origin:new URL(fixture.url).origin};
      const revision=(await (await remote.request.get(path+'/playback')).json()).revision;
      const changed=await remote.request.patch(path,{headers,data:{name:'Changed after removal',expectedRevision:revision}});
      assert.equal(changed.status(),200);
      await feed.getByRole('button',{name:'Undo last removal in Undo batch fixture'}).click();
      await expect(feed.getByRole('status')).toContainText('Undo not confirmed');
      assert.deepEqual(fixture.manualDb.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(targetId).map(row=>row.source_id),['pilot-one']);
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:batchRows});
  console.log('PASS: manual-feed add/remove/order and duplicate snapshot review, playback and uncertain commits');
}

async function runGalleryCommentPresence(browser) {
  const photos=Array.from({length:52},(_,i)=>({...photo('comment-filter-'+i),title:'Comment image '+String(i).padStart(3,'0'),loved:true,...(i===0?{queryKeyword:'Café forest PRIVATE CRAWL SENTINEL'}:{})}));
  await withFixture(browser,async({page,fixture})=>{
    for(let i=0;i<30;i++)fixture.commentStore.write(photos[i],i===0?'Café atelier PRIVATE SENTINEL':'PRIVATE SENTINEL','');
    const remote=await page.context().newPage(),writes=[];
    remote.on('request',request=>{const u=new URL(request.url());if(!['GET','HEAD'].includes(request.method())&&!u.pathname.startsWith('/socket.io/'))writes.push(request.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      await expect(grid.locator('li')).toHaveCount(24);await grid.getByRole('checkbox',{name:'Select Comment image 000',exact:true}).check();
      await gallery.getByText('Sort & filters',{exact:false}).click();const filter=gallery.getByLabel('Private comment presence',{exact:true});
      await filter.selectOption('present');await expect(gallery.locator('p[role="status"]')).toContainText('30 matching');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();await expect(grid.locator('li')).toHaveCount(6);
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      const response=await remote.request.get(fixture.url+'/api/admin/permanent-gallery?commentPresence=present');const text=await response.text();
      assert.equal(response.status(),200);assert(!text.includes('PRIVATE SENTINEL'));assert(!text.includes('url:/fixtures/'));
      await filter.selectOption('absent');await expect(gallery.locator('p[role="status"]')).toContainText('22 matching');
      await gallery.getByRole('button',{name:'Reset search and filters'}).click();await expect(filter).toHaveValue('any');
      await expect(grid.locator('li')).toHaveCount(24);await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{if(new URL(route.request().url()).searchParams.get('commentPresence')!=='present')return route.continue();
        const response=await route.fetch(),body=await response.json();delete body.commentPresence;await route.fulfill({response,json:body});});
      await filter.selectOption('present');await expect(gallery.getByRole('alert')).toContainText('Comment-presence filter is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');await gallery.getByRole('button',{name:'Retry collection'}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('30 matching');assert.deepEqual(writes,[]);
      const searches=[];
      remote.on('request',request=>{
        const url=new URL(request.url());
        if(url.pathname.includes('/api/admin/permanent-gallery')) searches.push({method:request.method(),url:request.url(),body:request.postData()});
      });
      await remote.setViewportSize({width:320,height:800});
      await gallery.getByLabel('Search private comments').check();
      await gallery.getByRole('searchbox',{name:'Search images'}).fill('cafe atelier');
      await gallery.getByRole('button',{name:'Search images'}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('1 matching');
      await expect(grid.getByRole('button',{name:'Open Comment image 000',exact:true})).toBeVisible();
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await gallery.getByText('More options',{exact:true}).click();
      const previewResponse=remote.waitForResponse(response=>new URL(response.url()).pathname==='/api/admin/permanent-gallery-selection' && response.request().method()==='POST');
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      const preview=await previewResponse;assert.equal(preview.status(),200);const body=await preview.text();
      assert(!body.includes('PRIVATE SENTINEL'));assert(!body.includes('url:/fixtures/'));
      await expect(gallery.getByRole('region',{name:'Matching image preview'})).toContainText('1 observed matches');
      assert(searches.some(request=>request.method==='POST' && JSON.parse(request.body).q==='cafe atelier'));
      assert(searches.every(request=>!request.url.includes('cafe') && !request.url.includes('atelier')));
      await gallery.getByLabel('Search private comments').uncheck();
      await expect(gallery.getByRole('searchbox',{name:'Search images'})).toHaveValue('');
      await expect(gallery.locator('p[role="status"]')).toContainText('30 matching');
      assert(searches.every(request=>!request.url.includes('cafe') && !request.url.includes('atelier')));
      await gallery.getByLabel('Search recorded crawl queries').check();
      await gallery.getByRole('searchbox',{name:'Search images'}).fill('cafe forest');
      await gallery.getByRole('button',{name:'Search images'}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('1 matching');
      await expect(grid.getByRole('button',{name:'Open Comment image 000',exact:true})).toBeVisible();
      await expect(gallery).toContainText('may be stale or unverified');
      const crawlResponse=remote.waitForResponse(response=>new URL(response.url()).pathname==='/api/admin/permanent-gallery-selection' && response.request().method()==='POST');
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      const crawlPreview=await crawlResponse;assert.equal(crawlPreview.status(),200);
      const crawlText=await crawlPreview.text();assert(!crawlText.includes('PRIVATE CRAWL SENTINEL'));assert(!crawlText.includes('queryKeyword'));
      await expect(gallery.getByRole('region',{name:'Matching image preview'})).toContainText('1 observed matches');
      assert(searches.some(request=>request.method==='POST' && JSON.parse(request.body).privateCrawlSearch===true && JSON.parse(request.body).q==='cafe forest'));
      assert(searches.every(request=>!request.url.includes('cafe') && !request.url.includes('forest')));
      await remote.route('**/api/admin/permanent-gallery',async route=>{
        if(route.request().method()!=='POST')return route.continue();
        const response=await route.fetch(),body=await response.json();delete body.privateCrawlSearch;await route.fulfill({response,json:body});
      });
      await gallery.getByRole('button',{name:'Search images'}).click();
      await expect(gallery.getByRole('alert')).toContainText('Private crawl-query search is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery');
      await gallery.getByRole('button',{name:'Retry collection'}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('1 matching');
      await gallery.getByLabel('Search private comments').check();
      await expect(gallery.getByLabel('Search recorded crawl queries')).not.toBeChecked();
      await expect(gallery.getByRole('searchbox',{name:'Search images'})).toHaveValue('');
    } finally {await remote.close();}
  },photos);
  console.log('PASS: private comment and crawl-query search, paging, selection and no URL query leakage');
}

async function runGalleryScoreRange(browser) {
  const scores=[1,4,7,9,null,'invalid'];
  const photos=Array.from({length:84},(_,i)=>({...photo('score-range-'+i),title:'Score image '+String(i).padStart(3,'0'),rating:scores[i%scores.length],loved:true}));
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(),writes=[];
    remote.on('request',request=>{const u=new URL(request.url());if(!['GET','HEAD'].includes(request.method())&&!u.pathname.startsWith('/socket.io/'))writes.push(request.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      await expect(grid.locator('li')).toHaveCount(24);
      await grid.getByRole('checkbox',{name:'Select Score image 000',exact:true}).check();
      await gallery.getByText('Sort & filters',{exact:false}).click();
      const min=gallery.getByLabel('Minimum saved score',{exact:true}),max=gallery.getByLabel('Maximum saved score',{exact:true});
      await min.selectOption('4');await max.selectOption('8');
      await expect(gallery.getByLabel('Applied gallery query')).toContainText('Minimum score: 4');
      await expect(gallery.locator('p[role="status"]')).toContainText('28 matching');
      await expect(min.locator('option[value="9"]')).toHaveAttribute('disabled','');await expect(max.locator('option[value="3"]')).toHaveAttribute('disabled','');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();await expect(grid.locator('li')).toHaveCount(4);
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      const invalid=await remote.request.get(fixture.url+'/api/admin/permanent-gallery?scoreMin=8&scoreMax=4');assert.equal(invalid.status(),400);
      await gallery.getByRole('button',{name:'Reset search and filters'}).click();await expect(grid.locator('li')).toHaveCount(24);
      await expect(min).toHaveValue('any');await expect(max).toHaveValue('any');await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        if(new URL(route.request().url()).searchParams.get('scoreMin')!=='4')return route.continue();
        const response=await route.fetch(),body=await response.json();delete body.scoreMin;
        await route.fulfill({response,json:body});
      });
      await min.selectOption('4');await expect(gallery.getByRole('alert')).toContainText('Saved-score range is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');await gallery.getByRole('button',{name:'Retry collection'}).click();
      await expect(grid.locator('li')).toHaveCount(24);
      await remote.setViewportSize({width:320,height:800});assert(await gallery.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
      assert.deepEqual(writes,[],'range filtering never writes');
    } finally {await remote.close();}
  },photos);
  console.log('PASS: saved-score range, paging, selection, old-server mismatch and no writes');
}

async function runGallerySourceEntry(browser) {
  const photos=[
    {...photo('entry-u1'),title:'Unsplash one',source:'unsplash',loved:true},
    {...photo('entry-u2'),title:'Unsplash two',source:'unsplash',loved:true},
    {...photo('entry-t'),title:'Tagged Tumblr',source:'tumblr_tagged',loved:true},
    {...photo('entry-m'),title:'Midjourney item',source:'midjourney_useapi',loved:true},
    {...photo('entry-l'),title:'Lexica item',source:'lexica',loved:true},
    {...photo('entry-w'),title:'Other provider',source:'wallhaven',loved:true}
  ];
  await withFixture(browser,async({page,fixture})=>{
    fixture.state.searchKeywords={Fixture:['fixture']};
    fixture.state.feedConfigs={Fixture:{unsplash:{enabled:true,keywords:['existing']}}};
    fixture.saveLegacy();
    const remote=await page.context().newPage(), writes=[];
    remote.on('request',request=>{const u=new URL(request.url());if(!['GET','HEAD'].includes(request.method())&&!u.pathname.startsWith('/socket.io/'))writes.push(request.method());});
    try {
      await remote.setViewportSize({width:320,height:900});
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      const unsplash=remote.locator('[data-source="unsplash"]');
      await unsplash.locator('.source-parameter-editor > summary').click();
      const draft=unsplash.getByRole('textbox',{name:'Add keywords for Unsplash Scenic',exact:true});
      await draft.fill('retained fixture draft');
      const browse=unsplash.getByRole('button',{name:'Browse stored images · Unsplash Scenic · Fixture',exact:true});
      const box=await browse.boundingBox();assert(box.width>=44 && box.height>=44);
      await browse.focus();await remote.keyboard.press('Enter');
      const gallery=remote.locator('.permanent-gallery'), grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      await expect(grid.locator('li')).toHaveCount(2);
      await expect(gallery.getByLabel('Library',{exact:true})).toHaveValue('local:Fixture');
      await expect(gallery.getByLabel('Applied gallery query')).toContainText('Unsplash');
      await expect(grid).not.toContainText('Other provider');
      await gallery.getByRole('button',{name:'Gallery',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      await expect(draft).toHaveValue('retained fixture draft');
      await remote.locator('[data-source="tumblrTags"]').getByRole('button',{name:'Browse stored images · Tumblr Tag Search · Fixture',exact:true}).click();
      await expect(grid.locator('li')).toHaveCount(1);await expect(grid).toContainText('Tagged Tumblr');
      await gallery.getByRole('button',{name:'Gallery',exact:true}).click();
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      await remote.locator('[data-source="midjourney"]').getByRole('button',{name:'Browse stored images · Midjourney & Lexica AI · Fixture',exact:true}).click();
      await expect(grid.locator('li')).toHaveCount(2);await expect(grid).toContainText('Midjourney item');await expect(grid).toContainText('Lexica item');
      await expect(grid).not.toContainText('Other provider');
      // A second source entry also works while Gallery is already open.
      await remote.getByRole('button',{name:'Focus Scenic Feed Source Manager',exact:true}).click();
      await remote.locator('[data-source="tumblrTags"]').getByRole('button',{name:'Browse stored images · Tumblr Tag Search · Fixture',exact:true}).click();
      await expect(grid.locator('li')).toHaveCount(1);await expect(grid).toContainText('Tagged Tumblr');
      assert.deepEqual(writes,[],'browsing never mutates');
      assert(await gallery.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
    } finally {await remote.close();}
  },photos);
  console.log('PASS: source cards open honest scoped observations, preserve draft and never write');
}

async function runGallerySourceFilter(browser) {
  const photos=[
    {...photo('source-a'),title:'Snow one',source:'UNSPLASH',loved:true},
    {...photo('source-b'),title:'Snow two',source:'unsplash',loved:true},
    {...photo('source-c'),title:'Wall image',source:'wallhaven',loved:true},
    {...photo('source-d'),title:'Other image',source:'private-odd-value',loved:true},
    {...photo('source-e'),title:'Unknown image',loved:true}
  ];
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(),writes=[];
    remote.on('request',request=>{const url=new URL(request.url());if(!['GET','HEAD'].includes(request.method())&&!url.pathname.startsWith('/socket.io/'))writes.push(request.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      await expect(grid.locator('li')).toHaveCount(5);await gallery.getByText('Sort & filters',{exact:false}).click();
      const source=gallery.getByLabel('Source field',{exact:true});
      await source.selectOption('unsplash');await expect(grid.locator('li')).toHaveCount(2);
      await expect(gallery.getByLabel('Applied gallery query')).toContainText('Unsplash');
      await source.selectOption('other');await expect(grid.locator('li')).toHaveCount(1);
      await expect(grid).toContainText('Other image');
      await source.selectOption('unknown');await expect(grid.locator('li')).toHaveCount(1);
      await expect(grid).toContainText('Unknown image');
      await gallery.getByRole('button',{name:'Reset search and filters'}).click();await expect(grid.locator('li')).toHaveCount(5);
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        if(new URL(route.request().url()).searchParams.get('source')!=='unsplash')return route.continue();
        const response=await route.fetch(), body=await response.json();delete body.source;
        await route.fulfill({response,json:body});
      });
      await source.selectOption('unsplash');await expect(gallery.getByRole('alert')).toContainText('Source-field filter is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection'}).click();await expect(grid.locator('li')).toHaveCount(2);
      await remote.setViewportSize({width:320,height:800});assert(await gallery.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
      assert.deepEqual(writes,[],'filtering never writes');
    } finally {await remote.close();}
  },photos);
  console.log('PASS: recorded source filter, honest old-server failure, reset and write-free gallery');
}

async function runGalleryDuplicateLabels(browser) {
  const photos=[
    {...photo('duplicate-a'),title:'Shared Vista',loved:true},
    {...photo('duplicate-b'),title:'SHARED VISTA',loved:true},
    {...photo('unique-c'),title:'Unique Vista',loved:true}
  ];
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(), writes=[];
    remote.on('request',request=>{const url=new URL(request.url());if(!['GET','HEAD'].includes(request.method())&&!url.pathname.startsWith('/socket.io/'))writes.push(request.method());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      const first=gallery.getByRole('checkbox',{name:'Select Shared Vista · item 1 on this page',exact:true});
      const second=gallery.getByRole('checkbox',{name:'Select SHARED VISTA · item 2 on this page',exact:true});
      const open=gallery.getByRole('button',{name:'Open SHARED VISTA · item 2 on this page',exact:true});
      await expect(first).toBeVisible();await expect(second).toBeVisible();
      await expect(gallery.getByRole('button',{name:/^Rate Shared Vista · item 1 on this page/})).toBeVisible();
      await expect(gallery.getByRole('button',{name:/^Rate SHARED VISTA · item 2 on this page/})).toBeVisible();
      await expect(gallery.getByRole('checkbox',{name:'Select Unique Vista',exact:true})).toBeVisible();
      await second.focus();await remote.keyboard.press('Space');await expect(second).toBeChecked();await expect(first).not.toBeChecked();
      await open.focus();await remote.keyboard.press('Enter');
      const dialog=remote.getByRole('dialog',{name:'Collection image inspector'});
      await expect(dialog.locator('img')).toHaveAttribute('src',photos[1].url);
      await remote.keyboard.press('Escape');await expect(open).toBeFocused();
      await remote.setViewportSize({width:320,height:800});
      assert(await gallery.evaluate(node=>node.scrollWidth<=node.clientWidth+1));assert.deepEqual(writes,[],'selection and inspection do not write');
    } finally {await remote.close();}
  },photos);
  console.log('PASS: duplicate-title controls identify and select the intended gallery row');
}

async function runGalleryThumbnails(browser) {
  await withFixture(browser, async ({page, fixture}) => {
    const suffix='?q=80&w=2560&auto=format&fit=crop';
    const original=name=>'https://images.unsplash.com/photo-fixture-'+name+suffix;
    const variant=name=>original(name).replace('w=2560','w=512');
    const signed=original('signed')+'&s=signature';
    const wallJpg='https://w.wallhaven.cc/full/ab/wallhaven-abcdef.jpg';
    const wallPng='https://w.wallhaven.cc/full/gh/wallhaven-gh1234.png';
    const wallJpgThumb='https://th.wallhaven.cc/lg/ab/abcdef.jpg';
    const wallPngThumb='https://th.wallhaven.cc/lg/gh/gh1234.jpg';
    fixture.collections.Fixture=[
      {...photo('fallback'),url:original('fallback'),loved:true,title:'Fallback'},
      {...photo('variant'),url:original('variant'),loved:true,title:'Variant'},
      {...photo('signed'),url:signed,loved:true,title:'Signed'},
      {...photo('wall-jpg'),url:wallJpg,loved:true,title:'Wall JPG'},
      {...photo('wall-png'),url:wallPng,loved:true,title:'Wall PNG'},
      {...photo('recover'),url:original('recover'),loved:true,title:'Recover'}
    ];
    const before=JSON.stringify(fixture.collections),writes=fixture.persistence.collections.length;
    const remote=await page.context().newPage(), requests=[];
    let recover=false;
    try {
      await remote.setViewportSize({width:320,height:850});
      await remote.route('https://images.unsplash.com/**',route=>{
        const url=route.request().url();requests.push(url);
        const fail=url===variant('fallback') || (!recover && [variant('recover'),original('recover')].includes(url));
        return fail ? route.fulfill({status:503,headers:{'cache-control':'no-store'},body:'unavailable'})
          : route.fulfill({status:200,contentType:'image/svg+xml',headers:{'cache-control':'no-store'},body:'<svg xmlns="http://www.w3.org/2000/svg" width="512" height="288"><rect width="512" height="288" fill="#357"/></svg>'});
      });
      for (const pattern of ['https://w.wallhaven.cc/**','https://th.wallhaven.cc/**']) {
        await remote.route(pattern,route=>{
          const url=route.request().url();requests.push(url);
          return url===wallJpgThumb ? route.fulfill({status:503,headers:{'cache-control':'no-store'},body:'unavailable'})
            : route.fulfill({status:200,contentType:'image/svg+xml',headers:{'cache-control':'no-store'},body:'<svg xmlns="http://www.w3.org/2000/svg" width="512" height="288"><rect width="512" height="288" fill="#357"/></svg>'});
        });
      }
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      const fallback=gallery.getByRole('button',{name:'Open Fallback',exact:true});
      await fallback.scrollIntoViewIfNeeded();
      await expect(fallback.locator('img')).toHaveAttribute('src',original('fallback'));
      await expect.poll(()=>requests.includes(variant('fallback')) && requests.includes(original('fallback'))).toBe(true);
      const v=gallery.getByRole('button',{name:'Open Variant',exact:true});
      await v.scrollIntoViewIfNeeded();
      await expect(v.locator('img')).toHaveAttribute('src',variant('variant'));
      await expect.poll(()=>requests.includes(variant('variant'))).toBe(true);
      const sign=gallery.getByRole('button',{name:'Open Signed',exact:true});
      await sign.scrollIntoViewIfNeeded();
      await expect(sign.locator('img')).toHaveAttribute('src',signed);
      const wallFallback=gallery.getByRole('button',{name:'Open Wall JPG',exact:true});
      await wallFallback.scrollIntoViewIfNeeded();
      await expect(wallFallback.locator('img')).toHaveAttribute('src',wallJpg);
      await expect.poll(()=>requests.includes(wallJpgThumb) && requests.includes(wallJpg)).toBe(true);
      const wallVariant=gallery.getByRole('button',{name:'Open Wall PNG',exact:true});
      await wallVariant.scrollIntoViewIfNeeded();
      await expect(wallVariant.locator('img')).toHaveAttribute('src',wallPngThumb);
      await expect.poll(()=>requests.includes(wallPngThumb)).toBe(true);
      const failed=gallery.getByRole('button',{name:'Open Recover',exact:true});
      await failed.scrollIntoViewIfNeeded();
      await expect(failed.getByRole('status')).toContainText('Image unavailable');
      assert(requests.includes(variant('recover')) && requests.includes(original('recover')));
      await gallery.getByRole('checkbox',{name:'Select Variant',exact:true}).check();
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await v.click();
      const inspector=remote.getByRole('dialog',{name:'Collection image inspector'});
      await expect(inspector.locator('img')).toHaveAttribute('src',original('variant'));
      await expect.poll(()=>requests.includes(original('variant'))).toBe(true);
      await inspector.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      await gallery.getByRole('checkbox',{name:'Select Wall PNG',exact:true}).check();
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('2 selected');
      await wallVariant.click();
      await expect(inspector.locator('img')).toHaveAttribute('src',wallPng);
      await expect.poll(()=>requests.includes(wallPng)).toBe(true);
      await inspector.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      recover=true;await openGalleryOptions(gallery);
      await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();
      await failed.scrollIntoViewIfNeeded();
      await expect(failed.locator('img')).toHaveAttribute('src',variant('recover'));
      await expect.poll(()=>requests.filter(url=>url===variant('recover')).length).toBe(2);
      assert.equal(JSON.stringify(fixture.collections),before,'display projection never mutates collection identity');
      assert.equal(fixture.persistence.collections.length,writes,'no collection write');
    } finally {await remote.close();}
  });
  console.log('PASS: known Unsplash and Wallhaven thumbnails, fallback, original inspector and retained identity');
  await withFixture(browser, async ({page}) => {
    const remote=await page.context().newPage(), requests=[];
    const original=id=>`/api/google-photos/media/${id}?w=2560&h=1440`;
    try {
      await remote.setViewportSize({width:375,height:800});
      await remote.route('**/api/google-photos/thumbnail/**',route=>{
        const pathname=new URL(route.request().url()).pathname;
        requests.push(pathname);
        return pathname.endsWith('/missing') ? route.fulfill({status:404,body:'unavailable'})
          : route.fulfill({status:200,contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="512" height="288"></svg>'});
      });
      await remote.route('**/api/google-photos/media/**',route=>{
        requests.push(new URL(route.request().url()).pathname);
        return route.fulfill({status:200,contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="600"></svg>'});
      });
      await remote.goto(page.url().replace('?mode=tv','?mode=remote'));
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('google-cache');
      const cached=gallery.getByRole('button',{name:'Open Cached thumbnail',exact:true});
      const missing=gallery.getByRole('button',{name:'Open Missing thumbnail',exact:true});
      await cached.scrollIntoViewIfNeeded();
      await expect(cached.locator('img')).toHaveAttribute('src','/api/google-photos/thumbnail/cached');
      await missing.scrollIntoViewIfNeeded();
      await expect(missing.locator('img')).toHaveAttribute('src',original('missing'));
      await cached.click();
      const inspector=remote.getByRole('dialog',{name:'Collection image inspector'});
      await expect(inspector.locator('img')).toHaveAttribute('src',original('cached'));
      assert(requests.includes('/api/google-photos/thumbnail/cached'));
      assert(requests.includes('/api/google-photos/thumbnail/missing'));
      assert(requests.includes('/api/google-photos/media/missing'));
    } finally {await remote.close();}
  },landscapePhotos(),{googlePhotos:[
    {id:'cached',url:'/api/google-photos/media/cached?w=2560&h=1440',title:'Cached thumbnail',loved:true},
    {id:'missing',url:'/api/google-photos/media/missing?w=2560&h=1440',title:'Missing thumbnail',loved:true}
  ]});
  console.log('PASS: Google Gallery thumbnail, original fallback and full-size inspector');

}

async function runGalleryImageRetry(browser) {
  await withFixture(browser, async ({page, fixture}) => {
    fixture.collections.Fixture = [{...photo('recover'), loved:true, title:'Recoverable'}, {...photo('other'), loved:true, title:'Other unavailable'}];
    const before=JSON.stringify(fixture.collections), active=fixture.state.activePhoto.url;
    const writes=fixture.persistence.collections.length, events=fixture.events.length;
    const remote=await page.context().newPage();
    let imageRequests=0, otherRequests=0, imageMode='fail', galleryMode='normal', galleryReads=0;
    remote.on('request', request => { if (new URL(request.url()).pathname === '/api/admin/permanent-gallery') galleryReads++; });
    try {
      await remote.setViewportSize({width:320,height:720});
      await remote.route('**/fixtures/recover.svg',route=>{
        imageRequests++;
        return imageMode==='fail'
          ? route.fulfill({status:503,headers:{'cache-control':'no-store'},body:'unavailable'})
          : route.fulfill({status:200,contentType:'image/svg+xml',headers:{'cache-control':'no-store'},body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#357"/></svg>'});
      });
      await remote.route('**/fixtures/other.svg',route=>{ otherRequests++; return route.fulfill({status:503,headers:{'cache-control':'no-store'},body:'unavailable'}); });
      await remote.route('**/api/admin/permanent-gallery?*',route=>galleryMode==='fail'
        ? route.fulfill({status:503,json:{error:'fixture unavailable'}}) : route.continue());
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      const card=gallery.getByRole('button',{name:'Open Recoverable',exact:true});
      await expect(card.getByRole('status')).toContainText('Image unavailable');
      const otherCard=gallery.getByRole('button',{name:'Open Other unavailable',exact:true});
      await expect(otherCard.getByRole('status')).toContainText('Image unavailable');
      assert.equal(otherRequests,1);
      assert.equal(imageRequests,1);
      await gallery.getByRole('checkbox',{name:'Select Recoverable',exact:true}).check();
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      assert.equal(imageRequests,1,'unrelated selection does not retry the image');
      await card.click();
      const detail=gallery.getByRole('region',{name:'Expanded collection image'});
      await expect(detail.locator('.gallery-media').getByRole('status')).toContainText('Image unavailable');
      await expect(detail.getByText('Browser caching or source availability may prevent recovery.')).toBeVisible();
      assert.equal(imageRequests,2,'opening the inspector tries its own image');
      const readsBeforeRetry=galleryReads;
      galleryMode='fail';
      await detail.getByRole('button',{name:'Retry image',exact:true}).click();
      await expect(detail.locator('.gallery-media').getByRole('status')).toContainText('Image unavailable');
      await expect(detail.getByRole('button',{name:'Retry image',exact:true})).toBeVisible();
      assert.equal(imageRequests,3,'a repeated failure remains retryable');
      assert.equal(otherRequests,1,'a failed inspector retry leaves unrelated thumbnails alone');
      imageMode='ok';
      await detail.getByRole('button',{name:'Retry image',exact:true}).click();
      const recovered=detail.locator('.gallery-media img');
      await expect.poll(()=>recovered.evaluate(el=>el.complete && el.naturalWidth>0)).toBe(true);
      await expect(detail.getByRole('heading')).toBeFocused();
      assert.equal(galleryReads,readsBeforeRetry,'image retry does not reload the gallery');
      await expect.poll(async()=>card.locator('img').evaluate(el=>el.complete && el.naturalWidth>0).catch(()=>false)).toBe(true);
      assert(imageRequests === 4 || imageRequests === 5, 'recovered thumbnail may reuse the inspector response or request its source once');
      await expect(otherCard.getByRole('status')).toContainText('Image unavailable');
      assert.equal(otherRequests,1,'inspector recovery does not retry an unrelated thumbnail');
      const requestsAfterRecovery=imageRequests;
      await detail.getByRole('button',{name:'Back to Gallery',exact:true}).click();
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await openGalleryOptions(gallery);
      await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();
      await expect(gallery.getByRole('alert')).toContainText('could not be loaded');
      await expect(card.locator('img')).toBeVisible();
      assert.equal(imageRequests,requestsAfterRecovery,'failed collection refresh does not retry the recovered thumbnail');
      galleryMode='normal';
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      const image=card.locator('img');
      await expect(image).toBeVisible();
      await expect.poll(()=>image.evaluate(el=>el.complete && el.naturalWidth>0)).toBe(true);
      assert(imageRequests === requestsAfterRecovery || imageRequests === requestsAfterRecovery + 1, 'collection refresh reuses a cached response or requests the thumbnail once');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      assert.equal(JSON.stringify(fixture.collections),before);
      assert.equal(fixture.state.activePhoto.url,active);
      assert.equal(fixture.persistence.collections.length,writes);
      assert.equal(fixture.events.slice(events).filter(row=>['mark-photo-broken','next-photo','patch-state'].includes(row.event)).length,0);
    } finally { await remote.close(); }
  });
  console.log('PASS: gallery retry restores its thumbnail, preserves context and isolates collection refresh');
}

async function runGalleryInspector(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.collections.Inspector = Array.from({ length: 49 }, (_, i) => ({
      ...photo(`inspector-${i}`, i % 2 ? 'portrait' : 'landscape'), loved: true,
      title: `Inspector ${String(i).padStart(2, '0')}`, author: 'Fixture artist'
    }));
    const remote = await page.context().newPage(), held = [];
    const baseline = process.env.LUMINA_INSPECTOR_BASELINE === '1';
    const errorOnly = process.env.LUMINA_INSPECTOR_CASE === 'error';
    const reads = [], writes = [], observations = [];
    remote.on('request', request => {
      if (new URL(request.url()).pathname === '/api/admin/permanent-gallery') reads.push(request.url());
      if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/')) writes.push(request.method() + ' ' + new URL(request.url()).pathname);
    });
    let hold = false;
    try {
      await remote.emulateMedia({ reducedMotion: 'reduce' });
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      await remote.getByRole('button', { name: 'Gallery', exact: true }).click();
      const gallery = remote.locator('.permanent-gallery'), grid = gallery.locator('.permanent-gallery-grid');
      const dialog = gallery.getByRole('dialog', { name: 'Collection image inspector', exact: true });
      const detail = dialog.getByRole('region', { name: 'Expanded collection image' });
      const open = async n => { await gallery.getByRole('button', { name: `Open Inspector ${String(n).padStart(2, '0')}`, exact: true }).click(); await expect(detail.getByRole('heading')).toContainText(`Inspector ${String(n).padStart(2, '0')}`); };
      const close = async () => { await remote.keyboard.press('Escape'); await expect(dialog).toHaveCount(0); await expect.poll(() => remote.evaluate(() => Boolean(history.state?.luminaGalleryInspector))).toBe(false); await remote.clock.runFor(32); };
      await expect(grid.locator('li')).toHaveCount(24);
      for (const [width, height] of [[320,568],[568,320],[1280,900]]) {
        await remote.setViewportSize({ width, height }); await open(4);
        const geometry = await detail.evaluate(el => {
          const rect = node => { const r = node.getBoundingClientRect(); return { top:r.top, bottom:r.bottom, left:r.left, right:r.right, width:r.width, height:r.height }; };
          return { nav:rect(el.querySelector('nav')), media:rect(el.querySelector('.gallery-media')), dialog:rect(el.closest('dialog')), viewport:{width:innerWidth,height:innerHeight}, controls:[...el.querySelectorAll('nav button')].map(rect) };
        });
        observations.push({ phase:'ready', width, height, ...geometry });
        await remote.screenshot({ path:path.join(captureDirectory, `inspector-ready-${width}x${height}.png`) });
        if (!baseline && !process.env.LUMINA_INSPECTOR_CASE) {
          assert(geometry.nav.bottom <= geometry.media.top + 1, 'navigation precedes photo and advanced editing');
          assert(geometry.media.height >= 120, 'readable photo above secondary content');
          assert(geometry.controls.every(b => b.width >= 44 && b.height >= 44 && b.top >= 0 && b.bottom <= height && b.left >= 0 && b.right <= width), 'persistent hit targets within short/narrow viewport');
        }
        await detail.locator('.gallery-detail-content').evaluate(el => { el.scrollTop = el.scrollHeight; });
        await expect(detail.getByRole('button', { name:'Back to Gallery', exact:true })).toBeInViewport();
        await close();
      }
      await remote.setViewportSize({ width:375, height:667 });
      if (!baseline) {
        await open(0);await expect(detail.getByRole('button',{name:'Previous image',exact:true})).toBeDisabled();
        const nextButton=detail.getByRole('button',{name:'Next image',exact:true});await nextButton.click();await expect(detail.getByRole('heading')).toContainText('Inspector 01');await expect(nextButton).toBeFocused();
        await nextButton.press('ArrowRight');await expect(detail.getByRole('heading')).toContainText('Inspector 01');
        await detail.getByRole('heading').focus();await remote.keyboard.press('ArrowLeft');await expect(detail.getByRole('heading')).toContainText('Inspector 00');await close();
      }
      await grid.getByRole('checkbox', { name:'Select Inspector 23', exact:true }).check();
      await remote.route('**/api/admin/permanent-gallery?*', route => hold ? held.push(route) : route.continue());
      await open(23); const historyLength = await remote.evaluate(() => history.length);
      hold = true; await detail.getByRole('button', { name:'Next image', exact:true }).click();
      await expect.poll(() => held.length).toBe(1);
      observations.push({ phase:'pending', modalCount:await dialog.count(), visibleMedia:await dialog.locator('img').count() });
      await remote.screenshot({ path:path.join(captureDirectory,'inspector-pending.png') });
      if (!baseline && !errorOnly) {
        await expect(dialog).toBeVisible(); assert(await dialog.evaluate(el => el.matches(':modal')));
        await expect(dialog.locator('img')).toHaveCount(0);
        await expect(dialog.getByRole('region', { name:'Single-image curation' })).toHaveCount(0);
        await expect(detail.getByRole('button', { name:'Next image', exact:true })).toBeDisabled();
        await expect(detail.getByRole('button', { name:'Previous image', exact:true })).toBeDisabled();
        await expect(dialog).toContainText('Loading image page');
        await expect(detail.getByRole('heading')).toBeFocused();
        const readCount=reads.length;
        await detail.getByRole('button',{name:'Next image',exact:true}).evaluate(el=>{el.disabled=false;el.click();});
        await remote.clock.runFor(32);assert.equal(reads.length,readCount,'forced pending navigation cannot issue another page request');
      }
      await held.shift().fulfill({ status:503, body:'Fixture page unavailable' });
      await remote.clock.runFor(32);
      observations.push({ phase:'error', modalCount:await dialog.count() });
      await remote.screenshot({ path:path.join(captureDirectory,'inspector-error.png') });
      if (baseline) { fs.writeFileSync(path.join(captureDirectory,'inspector-baseline.json'),JSON.stringify(observations,null,2)); return; }
      await expect(dialog).toBeVisible(); await expect(dialog.getByRole('alert')).toContainText('could not be loaded');
      await expect(dialog.locator('img')).toHaveCount(0);
      hold = false; await dialog.getByRole('button', { name:'Retry image page', exact:true }).click();
      await expect(detail.getByRole('heading')).toContainText('Inspector 24');
      assert.equal(await remote.evaluate(() => history.length),historyLength,'cross-page retry keeps one history entry');
      await expect(gallery.locator('[aria-label="Temporary selection counts"]')).toContainText('1 selected');
      await detail.getByRole('button', { name:'Previous image', exact:true }).click();
      await expect(detail.getByRole('heading')).toContainText('Inspector 23');
      await detail.getByRole('button', { name:'Next image', exact:true }).click();
      await expect(detail.getByRole('heading')).toContainText('Inspector 24');
      await close(); await expect(gallery.getByRole('button', { name:'Open Inspector 24', exact:true })).toBeFocused();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 3');
      // Close a held next-page success; its completion may update only the grid, not reopen the modal.
      await open(24); hold = true; await detail.getByRole('button', { name:'Previous image', exact:true }).click();
      await expect.poll(() => held.length).toBe(1);
      // Hold only native traversal, letting the HTTP success arrive while the shell is closing.
      await remote.evaluate(()=>{const back=history.back.bind(history);history.back=()=>{window.__releaseInspectorBack=()=>{history.back=back;back();};};});
      await detail.getByRole('button',{name:'Back to Gallery',exact:true}).click();hold=false;await held.shift().continue();
      await expect(gallery.locator('.gallery-results-heading p')).toContainText('Page 1 of 3');
      await expect(dialog.locator('img')).toHaveCount(0);await expect(dialog.getByRole('region',{name:'Single-image curation'})).toHaveCount(0);
      await remote.evaluate(()=>window.__releaseInspectorBack());await remote.clock.runFor(32);await expect(dialog).toHaveCount(0);
      await expect(gallery.getByRole('heading', { name:'Gallery results' })).toBeFocused();
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 3 of 3');
      await open(48);await expect(detail.getByRole('button',{name:'Next image',exact:true})).toBeDisabled();
      hold=true;await detail.getByRole('button',{name:'Previous image',exact:true}).click();await expect.poll(()=>held.length).toBe(1);
      await close();hold=false;
      const search=gallery.getByRole('searchbox',{name:'Search images',exact:true});await search.fill('Inspector 04');await search.press('Enter');
      await expect(grid.locator('li')).toHaveCount(1);await held.shift().fulfill({status:503,body:'Obsolete failure'}).catch(()=>{});
      await expect(gallery.getByRole('alert')).toHaveCount(0);await expect(grid.getByRole('button',{name:'Open Inspector 04',exact:true})).toBeVisible();await expect(dialog).toHaveCount(0);
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();await expect(grid.locator('li')).toHaveCount(24);
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();await gallery.getByRole('button',{name:'Next page',exact:true}).click();await expect(gallery.locator('p[role="status"]')).toContainText('Page 3 of 3');
      // Unavailable and clamped-empty replies remain contextual, never an unrelated editor target.
      await open(48); await detail.getByRole('button', { name:'Previous image', exact:true }).click();
      await expect(detail.getByRole('heading')).toContainText('Inspector 47');
      for (const status of ['unknown', 'unavailable']) {
        hold=true;
        await detail.getByRole('button',{name:'Next image',exact:true}).click();
        await expect.poll(()=>held.length).toBe(1);
        await held.shift().fulfill({json:{page:1,pageSize:24,pages:1,total:0,matching:0,photos:[],status}});
        await expect(dialog.getByRole('heading')).toHaveText(status==='unknown'?'Library availability unknown':'Library unavailable');
        await expect(dialog.locator('img')).toHaveCount(0);
        await expect(detail.getByRole('button',{name:'Next image',exact:true})).toBeDisabled();
        await remote.screenshot({path:path.join(captureDirectory,`inspector-${status}.png`)});
        hold=false;
        await dialog.getByRole('button',{name:'Retry image page',exact:true}).click();
        await expect(detail.getByRole('heading')).toContainText('Inspector 48');
        await detail.getByRole('button',{name:'Previous image',exact:true}).click();
        await expect(detail.getByRole('heading')).toContainText('Inspector 47');
      }
      fixture.collections.Inspector = [];
      await detail.getByRole('button', { name:'Next image', exact:true }).click();
      await expect(dialog).toBeVisible(); await expect(dialog).toContainText('not on this page');
      await expect(dialog.locator('img')).toHaveCount(0); await close();
      await expect(gallery.getByRole('heading', { name:'Gallery results' })).toBeFocused();
      assert.deepEqual(writes,[]); assert.equal(fixture.persistence.collections.length,0);
      assert(reads.length <= 22,'one bounded page per explicit boundary/retry/query');
      fs.writeFileSync(path.join(captureDirectory,'inspector-behavior.json'),JSON.stringify({ observations, pageReads:reads.length, mutationRequests:writes.length, oneHistoryEntry:true, pendingNoStaleImage:true, retryAndBothBoundaries:true, closeLateSuccessNoReopen:true, selectionRetained:true, emptyContextual:true },null,2));
    } finally {
      for (const route of held) await route.abort().catch(() => {});
      await remote.close();
    }
  });
  console.log('PASS: photo-first Gallery inspector persistent navigation, held page retry/close, exact context and nonmutating empty recovery');
}

// Synthetic loopback measurements are diagnostic, not a physical-client budget.
async function runGalleryLargePerformance(browser) {
  await withFixture(browser,async ({page,fixture})=>{
    const sizes=[1500,10000];
    for (const size of sizes) fixture.collections[`Large${size}`]=Array.from({length:size},(_,index)=>({
      ...photo(`bulk-${size}-${index}`),title:`Image ${size} ${String(index).padStart(5,'0')}`,loved:true
    }));
    const remote=await page.context().newPage(), samples=[];
    const imageRequests=[], mutations=[];
    remote.on('request',request=>{
      const path=new URL(request.url()).pathname;
      if(path.startsWith('/fixtures/bulk-')) imageRequests.push(request.url());
      if ((path.startsWith('/api/admin/') || path === '/api/state') && !['GET','HEAD','OPTIONS'].includes(request.method())) mutations.push(path);
    });
    try {
      await remote.setViewportSize({width:375,height:850});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'), scope=gallery.getByLabel('Library');
      await expect(scope).toBeVisible();
      const writes=fixture.persistence.collections.length, mutationStart=mutations.length, persisted=JSON.stringify(fixture.readPersisted());
      for (let trial=0;trial<3;trial++) for (const size of sizes) {
        const id=`local:Large${size}`, start=performance.now();
        const matchingImages=()=>imageRequests.filter(url=>new URL(url).pathname.startsWith(`/fixtures/bulk-${size}-`)).length;
        const beforeImages=matchingImages();
        const response=remote.waitForResponse(result=>{
          const url=new URL(result.url());return url.pathname==='/api/admin/permanent-gallery' && url.searchParams.get('scope')===id && result.status()===200;
        });
        await scope.selectOption(id);
        const result=await response, body=await result.body(), data=JSON.parse(body.toString());
        await expect(gallery.getByRole('button',{name:`Open Image ${size} 00000`,exact:true})).toBeVisible();
        const usefulMs=Math.round(performance.now()-start), dom=await gallery.locator('.permanent-gallery-grid > li').count();
        assert.equal(data.matching,size);assert.equal(data.photos.length,24);assert.equal(dom,24);
        assert.ok(data.photos.length<=60 && dom<=60,'Gallery page and DOM remain bounded');
        const checkbox=gallery.getByRole('checkbox',{name:`Select Image ${size} 00000`,exact:true});
        const selectedAt=performance.now();await checkbox.check();await expect(checkbox).toBeChecked();
        const selectionMs=Math.round(performance.now()-selectedAt);await checkbox.uncheck();
        samples.push({size,trial:trial+1,usefulMs,selectionMs,decodedJsonBytes:body.length,rows:data.photos.length,dom,imageRequestsThroughSelection:matchingImages()-beforeImages});
      }
      const pageResponse=remote.waitForResponse(result=>{
        const url=new URL(result.url());return url.pathname==='/api/admin/permanent-gallery' && url.searchParams.get('scope')==='local:Large10000' && url.searchParams.get('page')==='2' && result.status()===200;
      });
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      const second=await (await pageResponse).json();
      assert.equal(second.page,2);assert.equal(second.photos.length,24);assert.equal(second.photos[0].title,'Image 10000 00024');
      await gallery.locator('details').filter({hasText:'Sort & filters'}).locator('summary').click();
      const sortedResponse=remote.waitForResponse(result=>{
        const url=new URL(result.url());return url.pathname==='/api/admin/permanent-gallery' && url.searchParams.get('sort')==='title-desc' && result.status()===200;
      });
      await gallery.getByLabel('Sort images').selectOption('title-desc');
      const sorted=await (await sortedResponse).json();
      assert.equal(sorted.page,1);assert.equal(sorted.photos.length,24);assert.equal(sorted.photos[0].title,'Image 10000 09999');
      const oversized=await page.request.get(fixture.url+'/api/admin/permanent-gallery?pageSize=61');
      assert.equal(oversized.status(),400,'oversized page request is rejected');
      assert.equal(fixture.persistence.collections.length,writes,'no generic snapshot writes');
      assert.deepEqual(mutations.slice(mutationStart),[],'browsing and selection send no admin/state mutations');
      assert.equal(JSON.stringify(fixture.readPersisted()),persisted,'fixture-backed persisted collection is unchanged');
      fs.writeFileSync(path.join(captureDirectory,'gallery-large-performance.json'),JSON.stringify({viewport:'375x850',transport:'isolated loopback',generatedRows:11500,pageAndSortChecked:true,oversizedRejected:true,samples},null,2),{flag:'wx'});
      console.log('GALLERY_LARGE_MEASUREMENTS '+JSON.stringify(samples));
    } finally {await remote.close();}
  });
  console.log('PASS: synthetic large Gallery pagination remains bounded without curation writes');
}

async function runGalleryExperience(browser){
  await galleryExperienceFixture(browser,async({remote,gallery,fixture})=>{
    await remote.emulateMedia({reducedMotion:'reduce'});
    const measurements=[];
    for(const [width,height] of [[320,568],[375,667],[1280,900]]){
      await remote.setViewportSize({width,height});await gallery.scrollIntoViewIfNeeded();
      const cards=gallery.locator('.permanent-gallery-grid > li');await expect(cards).toHaveCount(24);
      const first=cards.first();await first.scrollIntoViewIfNeeded();
      await expect(first.locator('img')).toBeVisible();
      const media=await first.locator('img').boundingBox();assert(media&&media.height>=100,'readable image footprint');
      const fit=await first.locator('img').evaluate(el=>{const image=el.getBoundingClientRect(),frame=el.parentElement.getBoundingClientRect();return {naturalWidth:el.naturalWidth,naturalHeight:el.naturalHeight,image:{width:image.width,height:image.height},frame:{width:frame.width,height:frame.height},fit:getComputedStyle(el).objectFit};});
      assert(fit.image.width<=fit.frame.width+1&&fit.image.height<=fit.frame.height+1&&fit.fit==='contain','original is fully contained inside reserved frame');
      const item=gallery.getByRole('button',{name:'Open Browse 4',exact:true});await item.scrollIntoViewIfNeeded();await item.focus();
      const scroll=await remote.evaluate(()=>scrollY),grid=await gallery.locator('.permanent-gallery-grid').boundingBox();
      await remote.screenshot({path:path.join(captureDirectory,`gallery-grid-${width}.png`)});
      await remote.keyboard.press('Enter');
      await expect(gallery.getByRole('region',{name:'Expanded collection image'}).getByRole('heading')).toBeFocused();
      const openedGrid=await gallery.locator('.permanent-gallery-grid').boundingBox();
      assert(Math.abs(openedGrid.y+await remote.evaluate(()=>scrollY)-grid.y-scroll)<=1,'inspection never displaces the grid document position');
      const dialog=remote.getByRole('dialog',{name:'Collection image inspector'}),detail=dialog.getByRole('region',{name:'Expanded collection image'});
      await expect(dialog).toBeVisible();await expect(detail.getByRole('heading')).toBeFocused();
      assert(await dialog.evaluate(el=>el.matches(':modal')),'native modal isolates background');
      await expect(detail.locator('.gallery-attribution')).toHaveText('Fixture artist');
      assert.equal(await detail.locator('img').evaluate(el=>getComputedStyle(el).objectFit),'contain');
      assert(Math.abs(await remote.evaluate(()=>scrollY)-scroll)<=1,'opening inspector keeps grid scroll');
      const box=await dialog.boundingBox();assert(box.x>=-1&&box.y>=-1&&box.x+box.width<=width+1&&box.y+box.height<=height+1,'dialog viewport');
      await remote.screenshot({path:path.join(captureDirectory,`gallery-inspector-${width}.png`)});
      for(let i=0;i<5;i++)await remote.keyboard.press('Tab');
      assert.equal(await remote.evaluate(()=>Boolean(document.activeElement.closest('.permanent-gallery-grid'))),false,'no tab focus behind modal');
      await remote.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
      await expect.poll(()=>remote.evaluate(()=>Boolean(history.state?.luminaGalleryInspector))).toBe(false);await remote.clock.runFor(32);await expect(item).toBeFocused();
      assert(Math.abs(await remote.evaluate(()=>scrollY)-scroll)<=1,'closing restores exact scroll');
      const returned=await gallery.locator('.permanent-gallery-grid').boundingBox();assert(Math.abs(returned.y-grid.y)<=1,'grid context stable');
      measurements.push({width,height,media,dialog:box,scrollRestored:true});
    }
    await remote.setViewportSize({width:320,height:568});
    const firstCard=gallery.locator('.permanent-gallery-grid button').first();await firstCard.click();
    const longDetail=gallery.getByRole('region',{name:'Expanded collection image'});
    await expect(longDetail.getByRole('heading')).toContainText(fixture.collections.Library[0].title);
    await expect(longDetail.getByRole('button',{name:'Back to Gallery',exact:true})).toBeInViewport();
    const mediaBounds=await longDetail.locator('.gallery-media').boundingBox(),bodyBounds=await longDetail.locator('.gallery-detail-content').boundingBox();
    assert(mediaBounds.height>=120&&mediaBounds.y>=bodyBounds.y-1&&mediaBounds.y+mediaBounds.height<=bodyBounds.y+bodyBounds.height+1,'whole contained image remains visible with long title');
    await longDetail.locator('.gallery-detail-content').evaluate(el=>{el.scrollTop=el.scrollHeight;});
    await expect(longDetail.locator('.gallery-attribution')).toBeInViewport();
    const metadataBox=await longDetail.locator('.gallery-attribution').boundingBox(),controlsBox=await longDetail.locator('nav').boundingBox();
    assert(metadataBox.y>=controlsBox.y+controlsBox.height-1,'persistent header never covers scrolled attribution');
    await remote.evaluate(()=>{document.documentElement.style.fontSize='200%';});
    assert(await remote.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'200% text does not overflow horizontally');
    await expect(longDetail.getByRole('button',{name:'Back to Gallery',exact:true})).toBeInViewport();
    await remote.screenshot({path:path.join(captureDirectory,'gallery-text-200.png')});
    await remote.evaluate(()=>{document.documentElement.style.fontSize='';});
    await longDetail.locator('.gallery-detail-content').evaluate(el=>{el.scrollTop=0;});
    await remote.screenshot({path:path.join(captureDirectory,'gallery-long-detail.png')});
    const url=remote.url();await remote.goBack();await remote.clock.runFor(32);await expect(longDetail).toHaveCount(0);
    assert.equal(remote.url(),url,'Back dismisses inspector without leaving current remote');await expect(firstCard).toBeFocused();
    const fourth=gallery.getByRole('button',{name:'Open Browse 4',exact:true});await fourth.click();
    const expanded=gallery.getByRole('region',{name:'Expanded collection image'});
    await remote.keyboard.press('ArrowLeft');await expect(expanded.locator('.gallery-attribution')).toHaveText('Attribution unavailable');
    await remote.keyboard.press('ArrowLeft');await expect(expanded.locator('.gallery-media').getByRole('status')).toContainText('Image unavailable');
    await expect(expanded).toContainText('Banned rating');await expect(expanded).toContainText('Marked broken');
    await remote.keyboard.press('Escape');await expect(fourth).toBeFocused();
    let pending,delayPage=2;
    await remote.route('**/api/admin/permanent-gallery?*',route=>{
      if(new URL(route.request().url()).searchParams.get('page')===String(delayPage)){pending=route;return;}
      return route.continue();
    });
    await gallery.getByRole('button',{name:'Open Browse 23',exact:true}).click();await remote.keyboard.press('ArrowRight');
    await expect.poll(()=>Boolean(pending)).toBe(true);
    await expect(gallery.locator('p[role="status"]').filter({hasText:'Loading gallery'})).toContainText('Loading');
    await expect(gallery.locator('.permanent-gallery-grid > li')).toHaveCount(24);
    await expect(gallery.locator('.permanent-gallery-grid button').first()).toBeDisabled();
    await remote.screenshot({path:path.join(captureDirectory,'gallery-loading.png')});
    await pending.continue();await expect(expanded.getByRole('heading')).toContainText('Browse 24');
    await remote.keyboard.press('Escape');
    await expect.poll(()=>remote.evaluate(()=>Boolean(history.state?.luminaGalleryInspector))).toBe(false);await remote.clock.runFor(32);
    await expect(gallery.getByRole('button',{name:'Open Browse 24',exact:true})).toBeFocused();
    await expect(gallery.getByRole('button',{name:'Open Browse 24',exact:true})).toBeInViewport();
    delayPage=3;pending=null;
    await gallery.getByRole('button',{name:'Open Browse 47',exact:true}).click();await remote.keyboard.press('ArrowRight');
    await expect.poll(()=>Boolean(pending)).toBe(true);await remote.goBack();await remote.clock.runFor(32);
    await pending.continue();await expect(gallery.locator('p[role="status"]')).toContainText('Page 3 of 3');
    await expect(gallery.getByRole('region',{name:'Expanded collection image'})).toHaveCount(0);
    await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
    await remote.getByRole('button',{name:'Gallery',exact:true}).click();
    let initial;
    await remote.route('**/api/admin/permanent-gallery?*',route=>{initial=route;});
    await remote.getByRole('button',{name:'Gallery',exact:true}).click();
    await expect.poll(()=>Boolean(initial)).toBe(true);
    await expect(gallery.locator('p[role="status"]').filter({hasText:'Loading gallery'})).toContainText('Loading');
    await expect(gallery.locator('.gallery-loading .gallery-media')).toHaveCount(4);
    await remote.screenshot({path:path.join(captureDirectory,'gallery-initial-loading.png')});
    await initial.continue();await expect(gallery.locator('p[role="status"]')).toContainText('49 images');
    assert.equal(fixture.events.filter(e=>['next-photo','mark-photo-broken','patch-state'].includes(e.event)).length,0);
    fs.writeFileSync(path.join(captureDirectory,'gallery-experience.json'),JSON.stringify(measurements,null,2));
  });console.log('PASS: image-first gallery modal context, attribution, reserved media and delayed paging are read-only');
}


async function runGalleryOrientation(browser) {
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Oriented=[
      ...Array.from({length:27},(_,i)=>({...photo('portrait-'+String(i).padStart(2,'0')),
        title:'Portrait '+String(i).padStart(2,'0'),orientation:'portrait',rating:4,loved:true})),
      {...photo('contradictory'),title:'Recorded portrait',orientation:'portrait',width:400,height:100,rating:4,loved:true},
      {...photo('landscape'),title:'Recorded landscape',orientation:'landscape',width:100,height:100,rating:4,loved:true},
      {...photo('unknown'),title:'Unknown shape',orientation:undefined,width:100,height:400,rating:4,loved:true},
      {...photo('invalid'),title:'Invalid shape',orientation:'sideways',rating:4,loved:true}
    ];
    const before=structuredClone(fixture.collections),remote=await page.context().newPage(),writes=[];
    remote.on('request',request=>{
      if(new URL(request.url()).pathname.startsWith('/api/') && !['GET','HEAD'].includes(request.method())) writes.push(request.method());
    });
    try {
      await remote.setViewportSize({width:320,height:900});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),scope=gallery.getByLabel('Library'),
        orientation=gallery.getByLabel('Recorded orientation'),items=gallery.locator('.permanent-gallery-grid > li');
      await scope.selectOption('local:Oriented');await openGalleryFilters(gallery);
      await expect(orientation).toBeVisible({timeout:5000});await orientation.focus();await remote.keyboard.press('ArrowDown');
      await expect(orientation).toHaveValue('portrait');
      await expect(gallery.locator('p[role="status"]')).toContainText('31 images · 28 matching · Page 1 of 2');
      await gallery.getByRole('checkbox',{name:'Select Portrait 00'}).check();
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 2');
      await gallery.getByRole('button',{name:'Open Recorded portrait',exact:true}).click();
      const detail=gallery.getByRole('region',{name:'Expanded collection image'});
      await detail.getByText('Image details',{exact:true}).click();
      await expect(detail).toContainText('Recorded orientation: portrait');
      await remote.keyboard.press('Escape');
      await expect(gallery.getByRole('button',{name:'Open Recorded portrait',exact:true})).toBeFocused();
      await orientation.selectOption('unknown');
      await expect(gallery.locator('p[role="status"]')).toContainText('31 images · 2 matching · Page 1 of 1');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await gallery.getByRole('button',{name:'Open Unknown shape',exact:true}).click();
      await detail.getByText('Image details',{exact:true}).click();
      await expect(detail).toContainText('Recorded orientation: Unknown');
      await remote.keyboard.press('Escape');
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        if(new URL(route.request().url()).searchParams.get('orientation')!=='landscape') return route.continue();
        const response=await route.fetch(),body=await response.json();delete body.orientation;
        await route.fulfill({response,json:body});
      });
      await orientation.selectOption('landscape');
      await expect(gallery.getByRole('alert')).toContainText('Recorded orientation filter is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('31 images · 1 matching · Page 1 of 1');
      await expect(items).toHaveCount(1);
      await expect(gallery.getByRole('button',{name:'Open Recorded landscape',exact:true})).toBeVisible();
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();
      await expect(orientation).toHaveValue('any');
      await expect(gallery.locator('p[role="status"]')).toContainText('31 images · 31 matching');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      assert(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'gallery fits narrow width');
      assert.deepEqual(fixture.collections,before);assert.deepEqual(writes,[]);
      assert.equal(fixture.persistence.collections.length,0);
      assert.equal(fixture.events.filter(e=>['next-photo','mark-photo-broken','patch-state'].includes(e.event)).length,0);
    } finally {await remote.close();}
  });
  console.log('PASS: gallery recorded-orientation filter, compatibility, selection and read-only behavior');
}

async function runGalleryAddedSort(browser) {
  const googlePhotos = [
    {...photo('capture-old'),title:'Capture old',source:'google_photos',createTime:'2020-01-01T12:00:00+02:00',addedAt:'2026-01-01T00:00:00Z'},
    {...photo('capture-new'),title:'Capture new',source:'google_photos',createTime:'2024-02-03T00:00:00Z',addedAt:'2020-01-01T00:00:00Z'},
    {...photo('capture-unknown'),title:'Capture unknown',source:'google_photos',addedAt:'2019-01-01T00:00:00Z'}
  ];
  await withFixture(browser, async ({page,fixture}) => {
    fixture.collections.Acquired = [
      {...photo('z-tie'),title:'Tie Z',addedAt:'2026-06-01T12:00:00+02:00'},
      {...photo('a-tie'),title:'Tie A',addedAt:'2026-06-01T10:00:00Z'},
      {...photo('new'),title:'New',author:'Zoë Artist',addedAt:'2026-12-01T00:00:00Z'},
      {...photo('old'),title:'Old',author:'Ada Artist',addedAt:'2025-01-01T00:00:00Z'},
      ...Array.from({length:26},(_,i)=>({...photo('undated-'+String(i).padStart(2,'0')),
        title:'No date '+String(i).padStart(2,'0'),addedAt:'invalid',createTime:'2000-01-01T00:00:00Z'}))
    ];
    const before=structuredClone(fixture.collections),remote=await page.context().newPage(),writes=[];
    remote.on('request',request=>{
      if(new URL(request.url()).pathname.startsWith('/api/') && !['GET','HEAD'].includes(request.method())) writes.push(request.method());
    });
    try {
      await remote.setViewportSize({width:320,height:900});
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),scope=gallery.getByLabel('Library'),
        sort=gallery.getByLabel('Sort images'),items=gallery.locator('.permanent-gallery-grid > li');
      await scope.selectOption('local:Acquired');
      await openGalleryFilters(gallery);await sort.focus();await remote.keyboard.press('End');
      await expect(sort).toHaveValue('added-desc');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open New');
      await expect(items.first()).toContainText('Added to Lumina (UTC): 2026-12-01');
      await sort.focus();await remote.keyboard.press('ArrowUp');await expect(sort).toHaveValue('added');
      await expect(gallery.locator('p[role="status"]')).toContainText('30 images · 30 matching · Page 1 of 2');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open Old');
      await expect(items.first()).toContainText('Added to Lumina (UTC): 2025-01-01');
      assert.equal(await items.nth(1).getByRole('button').first().getAttribute('aria-label'),'Open Tie A');
      assert.equal(await items.nth(2).getByRole('button').first().getAttribute('aria-label'),'Open Tie Z');
      await gallery.getByRole('checkbox',{name:'Select Old'}).check();
      const addedYear=gallery.getByLabel('Added to Lumina year (UTC)');
      await expect.poll(()=>addedYear.locator('option').evaluateAll(options=>options.map(option=>option.value)))
        .toEqual(['any','unknown','2026','2025']);
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        if(new URL(route.request().url()).searchParams.get('addedYear')!=='2026') return route.continue();
        const response=await route.fetch(),body=await response.json();delete body.addedYears;
        await route.fulfill({response,json:body});
      });
      await addedYear.selectOption('2026');
      await expect(gallery.getByRole('alert')).toContainText('acquisition-year options are unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('30 images · 3 matching · Page 1 of 1');
      await expect(gallery.getByLabel('Applied gallery query')).toContainText('Added to Lumina year (UTC): 2026');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await gallery.locator('.gallery-options > summary').click();
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      await expect(gallery.getByRole('region',{name:'Matching image preview'})).toContainText('3 observed matches');
      await gallery.getByRole('button',{name:'Cancel preview'}).click();
      await gallery.locator('.gallery-options > summary').click();
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        if(new URL(route.request().url()).searchParams.get('addedYear')!=='unknown') return route.continue();
        const response=await route.fetch(),body=await response.json();delete body.addedYear;
        await route.fulfill({response,json:body});
      });
      await addedYear.selectOption('unknown');
      await expect(gallery.getByRole('alert')).toContainText('Lumina acquisition-year filter is unavailable');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('30 images · 26 matching · Page 1 of 2');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 2');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await addedYear.selectOption('any');
      await expect(gallery.locator('p[role="status"]')).toContainText('30 images · 30 matching · Page 1 of 2');
      await gallery.getByRole('button',{name:'Open Old',exact:true}).click();
      const detail=gallery.getByRole('region',{name:'Expanded collection image'});
      await detail.getByText('Image details',{exact:true}).click();
      await expect(detail).toContainText('Added to Lumina: 2025-01-01T00:00:00.000Z');
      await remote.keyboard.press('Escape');
      await expect(gallery.getByRole('button',{name:'Open Old',exact:true})).toBeFocused();
      await sort.selectOption('added-desc');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open New');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 2');
      await expect(items.first()).toContainText('Added to Lumina (UTC): Unknown');
      await gallery.getByRole('button',{name:'Open No date 20',exact:true}).click();
      await detail.getByText('Image details',{exact:true}).click();
      await expect(detail).toContainText('Added to Lumina: Unknown');
      await remote.keyboard.press('Escape');
      const search=gallery.getByRole('searchbox',{name:'Search images',exact:true});
      await search.fill('Tie');await search.press('Enter');
      await expect(gallery.locator('p[role="status"]')).toContainText('30 images · 2 matching · Page 1 of 1');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await search.fill('');await search.press('Enter');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open New');
      await remote.route('**/api/admin/permanent-gallery?*',async route=>{
        if(new URL(route.request().url()).searchParams.get('sort')!=='author') return route.continue();
        await route.fulfill({status:503,body:'unavailable'});
      });
      await sort.selectOption('author');
      await expect(gallery.getByRole('alert')).toContainText('Permanent collection could not be loaded.');
      await expect(items.first()).toContainText('Added to Lumina (UTC): 2026-12-01');
      await expect(items.first()).not.toContainText('Author:');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open Old');
      await expect(items.first()).toContainText('Author: Ada Artist');
      await expect(items.first().getByRole('button').first()).toHaveAccessibleDescription(/Author: Ada Artist/);
      await expect(items.first()).not.toContainText('Added to Lumina (UTC):');
      await sort.selectOption('author-desc');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open New');
      await expect(items.first()).toContainText('Author: Zoë Artist');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 2');
      await expect(items.first()).toContainText('Author: Attribution unavailable');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await scope.selectOption('google-cache');
      await sort.selectOption('captured');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open Capture old');
      await expect(items.first()).toContainText('Google creation (UTC): 2020-01-01');
      await gallery.getByRole('button',{name:'Open Capture old',exact:true}).click();
      await detail.getByText('Image details',{exact:true}).click();
      await expect(detail).toContainText('Google-reported creation time (UTC): 2020-01-01T10:00:00.000Z');
      await expect(detail).toContainText('Added to Lumina: 2026-01-01T00:00:00.000Z');
      await remote.keyboard.press('Escape');
      await sort.selectOption('captured-desc');
      await expect.poll(()=>items.first().getByRole('button').first().getAttribute('aria-label')).toBe('Open Capture new');
      const year=gallery.getByLabel('Google creation year (UTC)');
      const knownYears=gallery.locator('datalist option');
      await expect.poll(()=>knownYears.evaluateAll(options=>options.map(option=>option.value))).toEqual(['2024','2020']);
      assert.equal(await year.getAttribute('list'),await gallery.locator('datalist').getAttribute('id'));
      await year.fill('2020');
      await expect(gallery.getByText('Year draft not applied.')).toBeVisible();
      await gallery.getByRole('button',{name:'Apply year',exact:true}).click();
      await expect(gallery.getByText('Year draft not applied.')).toHaveCount(0);
      await expect(gallery.locator('p[role="status"]')).toContainText('3 images · 1 matching');
      await expect.poll(()=>knownYears.evaluateAll(options=>options.map(option=>option.value))).toEqual(['2024','2020']);
      await expect(items.first()).toContainText('Capture old');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await gallery.locator('.gallery-options > summary').click();
      await gallery.getByRole('button',{name:'Preview all matching images'}).click();
      await expect(gallery.getByRole('region',{name:'Matching image preview'})).toContainText('1 observed matches');
      await gallery.getByRole('button',{name:'Reset search and filters'}).click();
      await expect(year).toHaveValue('');
      await expect(gallery.locator('p[role="status"]')).toContainText('3 images · 3 matching');
      await gallery.getByRole('button',{name:'Open Capture unknown',exact:true}).click();
      await detail.getByText('Image details',{exact:true}).click();
      await expect(detail).toContainText('Google-reported creation time (UTC): Unknown');
      await remote.keyboard.press('Escape');
      assert(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'gallery fits narrow width');
      assert.deepEqual(fixture.collections,before);assert.deepEqual(writes,[]);
      assert.equal(fixture.persistence.collections.length,0);
      assert.equal(fixture.events.filter(e=>['next-photo','mark-photo-broken','patch-state'].includes(e.event)).length,0);
    } finally {await remote.close();}
  },landscapePhotos(),{googlePhotos});
  console.log('PASS: gallery acquisition and recorded Google creation sorting, selection and read-only behavior');
}

async function runScopedGallery(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'], 'Empty & More': ['empty'] };
    fixture.collections['Empty & More'] = [];
    fixture.collections['Google Photos'] = [photo('local-google')];
    const before = structuredClone(fixture.collections);
    const remote = await page.context().newPage();
    const apiWrites = [];
    remote.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(request.method())) apiWrites.push(request.method());
    });
    try {
      await remote.setViewportSize({ width: 320, height: 900 });
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button', { name: 'Image Feeds', exact: true }).click();
      const draft = remote.getByLabel('Pool name', { exact: true });
      await draft.fill('UNSAVED_DRAFT');
      const fixtureEntry = remote.getByRole('button', { name: 'Browse Fixture gallery', exact: true });
      await fixtureEntry.focus(); await remote.keyboard.press('Enter');
      const gallery = remote.locator('.permanent-gallery'), scope = gallery.getByLabel('Library');
      await expect(scope).toHaveValue('local:Fixture');
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeVisible();
      await expect(gallery.getByRole('heading', { name: 'Gallery results' })).toBeFocused();
      await gallery.getByRole('checkbox', { name: 'Select a' }).check();
      await remote.getByRole('button', { name: 'Browse Empty & More gallery', exact: true }).click();
      await expect(scope).toHaveValue('local:Empty & More');
      await expect(gallery).toContainText('This stored collection is empty');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      await expect(draft).toHaveValue('UNSAVED_DRAFT');
      // An empty result belongs to the old scope, not the scope now being loaded.
      let heldEmptyTransition;
      await remote.route('**/api/admin/permanent-gallery?*', route => {
        if (new URL(route.request().url()).searchParams.get('scope') === 'local:Fixture') heldEmptyTransition = route;
        else return route.continue();
      });
      await fixtureEntry.click();
      await expect.poll(() => Boolean(heldEmptyTransition)).toBe(true);
      await expect(gallery.getByText('Loading gallery…', { exact: true })).toBeVisible();
      await expect(gallery.getByText('This stored collection is empty.', { exact: true })).toHaveCount(0);
      await heldEmptyTransition.continue();
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeChecked();
      await scope.selectOption('permanent');
      await fixtureEntry.click();
      await expect(scope).toHaveValue('local:Fixture');
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeChecked();
      await remote.getByRole('button', { name: 'Browse Google Photos gallery', exact: true }).click();
      await expect(scope).toHaveValue('google-cache');
      await expect(gallery).toContainText('Google cache availability unknown');
      await expect(gallery.getByLabel('Temporary selection counts')).toContainText('1 selected');
      let heldUnknownTransition;
      await remote.route('**/api/admin/permanent-gallery?*', route => {
        if (new URL(route.request().url()).searchParams.get('scope') === 'local:Fixture') heldUnknownTransition = route;
        else return route.continue();
      });
      await fixtureEntry.click();
      await expect.poll(() => Boolean(heldUnknownTransition)).toBe(true);
      await expect(gallery.getByText('Loading gallery…', { exact: true })).toBeVisible();
      await expect(gallery.getByText(/Google cache availability unknown/)).toHaveCount(0);
      await heldUnknownTransition.continue();
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeChecked();
      await remote.getByRole('button', { name: 'Browse Google Photos gallery', exact: true }).click();
      await expect(gallery).toContainText('Google cache availability unknown');
      await remote.getByRole('button', { name: 'Focus Curated Scenic Categories', exact: true }).click();
      await expect(gallery).not.toBeVisible();
      await fixtureEntry.click();
      await expect(scope).toHaveValue('local:Fixture');
      await expect(gallery.getByRole('heading', { name: 'Gallery results' })).toBeFocused();
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeChecked();
      await expect(draft).toHaveValue('UNSAVED_DRAFT');
      const box = await fixtureEntry.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, 'Browse target is usable at narrow width');
      let held;
      await remote.route('**/api/admin/permanent-gallery?*', route => {
        if (new URL(route.request().url()).searchParams.get('scope') === 'local:Empty & More') held = route;
        else return route.continue();
      });
      await remote.getByRole('button', { name: 'Browse Empty & More gallery', exact: true }).click();
      await expect.poll(() => Boolean(held)).toBe(true);
      await expect(gallery.locator('.gallery-results-heading')).toContainText('Previous results');
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeDisabled();
      await fixtureEntry.click();
      await expect(scope).toHaveValue('local:Fixture');
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeChecked();
      await held.fulfill({ status: 500, body: 'obsolete error' }).catch(() => {});
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await expect(gallery.getByRole('alert')).toHaveCount(0);
      delete fixture.collections['Empty & More'];
      await remote.getByRole('button', { name: 'Browse Empty & More gallery', exact: true }).click();
      await expect(scope).toHaveValue('local:Empty & More');
      await expect(gallery).toContainText('Collection unavailable');
      // A failed new read must not repeat an unrelated previous-scope warning.
      let heldUnavailableTransition;
      await remote.route('**/api/admin/permanent-gallery?*', route => {
        if (new URL(route.request().url()).searchParams.get('scope') === 'local:Fixture') heldUnavailableTransition = route;
        else return route.continue();
      });
      await fixtureEntry.click();
      await expect.poll(() => Boolean(heldUnavailableTransition)).toBe(true);
      await expect(gallery.getByText('Loading gallery…', { exact: true })).toBeVisible();
      await expect(gallery.getByText(/Collection unavailable\. It may have been/)).toHaveCount(0);
      await heldUnavailableTransition.fulfill({ status: 503, body: 'new read failed' });
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await expect(gallery.getByRole('alert')).toContainText('could not be loaded');
      await expect(gallery.getByText(/Collection unavailable\. It may have been/)).toHaveCount(0);
      await gallery.getByRole('button', { name: 'Retry collection', exact: true }).click();
      await expect(gallery.getByRole('checkbox', { name: 'Select a' })).toBeChecked();
      fixture.collections['Empty & More'] = [];
      assert.deepEqual(fixture.collections, before);
      assert.deepEqual(apiWrites, [], 'Browsing never requests an API mutation');
      assert.equal(fixture.persistence.collections.length, 0);
      assert.equal(fixture.events.filter(e => ['next-photo', 'mark-photo-broken', 'patch-state'].includes(e.event)).length, 0);
    } finally { await remote.close(); }
  });
  await withFixture(browser, async ({page,fixture}) => {
    fixture.collections['Google Photos'] = Array.from({length:1500},(_,i)=>({
      ...photo('scope-'+i),title:'Scoped '+String(1500-i).padStart(4,'0'),author:i%2?'Artist':null,
      source:i%50===0?'fixture_source':null, comment:'PRIVATE_NOT_SEARCHABLE'
    }));
    fixture.collections.Empty=[];fixture.collections.Invalid=[];
    const before=JSON.stringify(fixture.collections);
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:900});
      await remote.goto(fixture.url+'/?mode=admin');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),scope=gallery.getByLabel('Library'),query=gallery.getByRole('searchbox',{name:'Search images',exact:true});
      await expect(scope.locator('option')).toHaveCount(6);
      await scope.selectOption('local:Google Photos');
      await expect(gallery.locator('p[role="status"]')).toContainText('1500 images');
      await expect(gallery.locator('li')).toHaveCount(24);
      await query.fill('fixture_source');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('30 matching · Page 1');
      await expect(gallery.locator('li')).toHaveCount(24);
      await query.fill('');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('1500 images');
      await openGalleryFilters(gallery);await gallery.getByLabel('Sort images').selectOption('title');
      await expect(gallery.getByRole('button',{name:'Open Scoped 0001',exact:true})).toBeVisible();
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 63');
      await query.fill('Scoped 0001');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect(gallery.locator('li')).toHaveCount(1);
      await expect(gallery.locator('p[role="status"]')).toContainText('1500 images · 1 matching · Page 1');
      await gallery.getByRole('button',{name:'Open Scoped 0001',exact:true}).click();
      await remote.keyboard.press('Escape');
      await expect(gallery.getByRole('button',{name:'Open Scoped 0001',exact:true})).toBeFocused();
      await expect(query).toHaveValue('Scoped 0001');await expect(scope).toHaveValue('local:Google Photos');
      await query.fill('PRIVATE_NOT_SEARCHABLE');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect(gallery).toContainText('No images match');
      await query.fill('');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect(gallery.locator('li')).toHaveCount(24);
      // Deliberately complete an old scoped read after a new context succeeds.
      let held;
      await remote.route('**/api/admin/permanent-gallery?*',route=>{
        if(new URL(route.request().url()).searchParams.get('q')==='obsolete' && new URL(route.request().url()).searchParams.get('scope')==='local:Google Photos')held=route;
        else return route.continue();
      });
      await query.fill('obsolete');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect.poll(()=>Boolean(held)).toBe(true);
      await scope.selectOption('local:Empty');await expect(gallery).toContainText('This stored collection is empty');
      await expect(gallery.locator('.gallery-results-heading')).toContainText('0 images · 0 matching');
      await held.fulfill({status:500,body:'old error'}).catch(()=>{});
      await remote.unroute('**/api/admin/permanent-gallery?*');
      await query.fill('');await gallery.getByRole('button',{name:'Search images',exact:true}).click();
      await expect(gallery.getByRole('alert')).toHaveCount(0);
      await scope.selectOption('local:Invalid');await expect(gallery).toContainText('This stored collection is empty');
      await scope.selectOption('google-cache');await expect(gallery).toContainText('Google cache availability unknown');
      await expect(gallery.locator('.gallery-results-heading p')).toHaveCount(0);
      await scope.selectOption('local:Google Photos');await expect(gallery.locator('li')).toHaveCount(24);
      delete fixture.collections['Google Photos'];
      await openGalleryOptions(gallery);await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();
      await expect(gallery).toContainText('Collection unavailable');await expect(scope).toHaveValue('local:Google Photos');
      await expect(gallery.locator('.gallery-results-heading p')).toHaveCount(0);
      fixture.collections['Google Photos']=JSON.parse(before)['Google Photos'];
      await openGalleryOptions(gallery);await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();await expect(gallery.locator('li')).toHaveCount(24);
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:900});
        assert.equal(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth),true,'scoped controls reflow');
        await remote.screenshot({path:path.join(captureDirectory,'scoped-gallery-'+width+'.png')});
      }
      assert.deepEqual(fixture.collections,JSON.parse(before));
      assert.equal(fixture.persistence.collections.length,0);
      assert.equal(fixture.events.filter(e=>['next-photo','mark-photo-broken','patch-state'].includes(e.event)).length,0);
    } finally {await remote.close();}
  });
  console.log('PASS: scoped gallery search/sort before pagination, context, race, availability, narrow reflow and read-only1500 fixture');
}


async function runCurationGallery(browser) {
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Curation=Array.from({length:100},(_,i)=>({
      ...photo('curation-'+i),title:'Candidate '+String(i).padStart(3,'0'),
      rating:i<60?4:i<80?null:i<90?'4':1,loved:i<70?true:i<90?false:'true',
      isBroken:i%2===0,comment:'PRIVATE_CURATION_SENTINEL'
    }));
    const before=structuredClone(fixture.collections);
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:900});
      await remote.goto(fixture.url+'/?mode=admin');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),scope=gallery.getByLabel('Library'),
        score=gallery.locator('.gallery-filters').getByLabel('Saved score',{exact:true}),membership=gallery.locator('.gallery-filters').getByLabel('Permanent membership',{exact:true}),
        exclusion=gallery.getByLabel('Known exclusions',{exact:true}),search=gallery.getByRole('searchbox',{name:'Search images',exact:true}),
        sort=gallery.getByLabel('Sort images');
      await expect(gallery.locator('.gallery-filters')).not.toHaveAttribute('open','');
      await scope.selectOption('local:Curation');await expect(gallery.locator('p[role="status"]')).toContainText('100 images');
      const disclosure=gallery.locator('.gallery-filters summary');await disclosure.focus();await remote.keyboard.press('Enter');
      await expect(score).toBeVisible();await score.selectOption('4');await membership.selectOption('true');await exclusion.selectOption('broken');
      await expect(gallery.locator('p[role="status"]')).toContainText('100 images · 30 matching');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 2');
      await gallery.getByRole('button',{name:'Open Candidate 048',exact:true}).click();
      const detail=gallery.getByRole('region',{name:'Expanded collection image'});
      await expect(detail).toContainText('Saved score: 4 · Membership: true');
      await remote.keyboard.press('Escape');await expect(gallery.getByRole('button',{name:'Open Candidate 048',exact:true})).toBeFocused();
      await expect(score).toHaveValue('4');await expect(membership).toHaveValue('true');await expect(exclusion).toHaveValue('broken');
      await openGalleryFilters(gallery);await sort.selectOption('score-desc');
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 1 of 2');
      await search.fill('Candidate');await search.press('Enter');
      await expect(gallery.locator('[aria-label="Applied gallery query"]')).toContainText('Search: Candidate');
      await search.fill('unsent draft');
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();
      await expect(search).toHaveValue('');await expect(scope).toHaveValue('local:Curation');await expect(sort).toHaveValue('stored');
      await expect(score).toHaveValue('any');await expect(membership).toHaveValue('any');await expect(exclusion).toHaveValue('all');
      await expect(gallery.locator('p[role="status"]')).toContainText('100 images · 100 matching · Page 1');
      await score.selectOption('unknown');await expect(gallery.locator('p[role="status"]')).toContainText('10 matching');
      await membership.selectOption('unknown');await expect(gallery).toContainText('No images match');
      await score.selectOption('any');await expect(gallery.locator('p[role="status"]')).toContainText('10 matching');
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('100 matching');
      let held;
      await remote.route('**/api/admin/permanent-gallery?*',route=>{
        if(new URL(route.request().url()).searchParams.get('score')==='unrated')held=route;
        else return route.continue();
      });
      await score.selectOption('unrated');await expect.poll(()=>Boolean(held)).toBe(true);
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('100 matching');
      await held.fulfill({status:500,body:'obsolete error'}).catch(()=>{});
      await expect(gallery.getByRole('alert')).toHaveCount(0);
      await remote.unroute('**/api/admin/permanent-gallery?*');
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:900});
        assert(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'curation controls fit');
        for(const control of await gallery.locator('.gallery-filters select, .gallery-filters summary').all()){
          const box=await control.boundingBox();assert(box.width>=44&&box.height>=44,'advanced targets');
        }
        await remote.screenshot({path:path.join(captureDirectory,'curation-filters-'+width+'.png')});
      }
      await expect(gallery).not.toContainText('PRIVATE_CURATION_SENTINEL');
      assert.deepEqual(fixture.collections,before);assert.equal(fixture.persistence.collections.length,0);
      assert.equal(fixture.events.filter(e=>['next-photo','mark-photo-broken','patch-state'].includes(e.event)).length,0);
    }finally{await remote.close();}
  });
  console.log('PASS: curation finder advanced disclosure, filters AND before paging, inspector context, score sorting, coherent reset, stale read isolation and responsive targets');
}


async function runSelectionGallery(browser) {
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Selection=Array.from({length:240},(_,i)=>({...photo('select-'+i),title:'Select '+String(i).padStart(3,'0'),loved:true}));
    fixture.collections.Other=[{...photo('select-0'),title:'Changed duplicate label',loved:true},{...photo('other'),title:'Other observation',loved:true}];
    const before=structuredClone(fixture.collections),remote=await page.context().newPage();
    const apiReads=[],writes=[],images=[];const errors=[];
    remote.on('pageerror',e=>errors.push(e.message));
    remote.on('request',r=>{
      if(r.method()!=='GET'&&r.method()!=='HEAD'&&!new URL(r.url()).pathname.startsWith('/socket.io/'))writes.push(r.method());
      if(new URL(r.url()).pathname==='/api/admin/permanent-gallery')apiReads.push(r.url());
      if(r.resourceType()==='image')images.push(r.url());
    });
    try{
      await remote.setViewportSize({width:320,height:900});await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const toggle=remote.getByRole('button',{name:'Gallery',exact:true});await toggle.click();
      const gallery=remote.locator('.permanent-gallery'),scope=gallery.getByLabel('Library');
      const counts=gallery.locator('[aria-label="Temporary selection counts"]'),bulk=gallery.getByRole('button',{name:'Add current page to selection',exact:true});
      await scope.selectOption('local:Selection');await expect(gallery.locator('p[role="status"]')).toContainText('240 images');
      const initialReads=apiReads.length;
      await remote.evaluate(()=>{
        window.__selectionStorageWrites=[];
        const set=Storage.prototype.setItem,remove=Storage.prototype.removeItem,clear=Storage.prototype.clear;
        Storage.prototype.setItem=function(key,value){window.__selectionStorageWrites.push(['set',key]);return set.call(this,key,value);};
        Storage.prototype.removeItem=function(key){window.__selectionStorageWrites.push(['remove',key]);return remove.call(this,key);};
        Storage.prototype.clear=function(){window.__selectionStorageWrites.push(['clear']);return clear.call(this);};
      });
      const initialHistory=await remote.evaluate(()=>({state:JSON.stringify(history.state),length:history.length}));
      const check=gallery.getByRole('checkbox',{name:'Select Select 000',exact:true});
      await check.focus();await remote.keyboard.press('Space');await expect(check).toBeChecked();
      await expect(check).not.toHaveAccessibleDescription(/same URL/i);
      assert.equal(apiReads.length,initialReads,'individual selection is local');
      assert.deepEqual(await remote.evaluate(()=>({state:JSON.stringify(history.state),length:history.length})),initialHistory,'selection never adds a history entry');
      await expect(gallery.getByRole('region',{name:'Expanded collection image'})).toHaveCount(0);
      await expect(counts).toContainText('1 selected · 1 on this page · 0 elsewhere');
      await gallery.getByRole('button',{name:'Open Select 000',exact:true}).click();await remote.keyboard.press('Escape');
      await expect(check).toBeChecked();
      await gallery.getByRole('button',{name:'Open Select 000',exact:true}).click();await remote.goBack();
      await expect(check).toBeChecked();await expect(gallery.getByRole('region',{name:'Expanded collection image'})).toHaveCount(0);
      await openGalleryOptions(gallery);await bulk.click();await expect(counts).toContainText('24 selected · 24 on this page · 0 elsewhere');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('Page 2 of 10');
      await expect(counts).toContainText('24 selected · 0 on this page · 24 elsewhere');
      await openGalleryOptions(gallery);await bulk.click();await expect(counts).toContainText('48 selected');
      await scope.selectOption('local:Other');await expect(gallery.locator('p[role="status"]')).toContainText('2 images');
      const duplicate=gallery.getByRole('checkbox',{name:'Select Changed duplicate label',exact:true});
      await expect(duplicate).toBeChecked();
      await expect(duplicate).toHaveAccessibleDescription(/Selected from .*Selection.*same URL.*uncheck.*select again/i);
      await expect(duplicate.locator('xpath=ancestor::li[1]')).toContainText('same URL');
      await expect(gallery.locator('.gallery-selection')).toContainText('Matching URLs may have been selected in a different library');
      const size=await remote.evaluate(()=>({viewport:document.documentElement.clientWidth, document:document.documentElement.scrollWidth}));
      assert.ok(size.document<=size.viewport,'cross-library hint stays inside a 320px viewport');
      await expect(counts).toContainText('48 selected · 1 on this page · 47 elsewhere');
      const heldScopeReads=[];
      await remote.route('**/api/admin/permanent-gallery?*',route=>{heldScopeReads.push(route);});
      await scope.selectOption('local:Fixture');await expect.poll(()=>heldScopeReads.length).toBe(1);
      await expect(duplicate).toBeDisabled();await expect(duplicate).not.toHaveAccessibleDescription(/same URL/i);
      await expect(duplicate.locator('xpath=ancestor::li[1]')).not.toContainText('same URL');
      await heldScopeReads.shift().fulfill({status:503,body:'fixture failed read'});
      await expect(gallery.locator('div[role="alert"]')).toContainText('could not be loaded');
      await expect(duplicate).toBeDisabled();await expect(duplicate).not.toHaveAccessibleDescription(/same URL/i);
      await scope.selectOption('local:Other');await expect.poll(()=>heldScopeReads.length).toBe(1);
      await heldScopeReads.shift().continue();await expect(duplicate).toBeEnabled();
      await expect(duplicate).toHaveAccessibleDescription(/Selected from .*Selection.*same URL/i);
      await remote.unroute('**/api/admin/permanent-gallery?*');
      const search=gallery.getByRole('searchbox',{name:'Search images',exact:true});
      await search.fill('Other observation');await search.press('Enter');
      await expect(counts).toContainText('48 selected · 0 on this page · 48 elsewhere');
      await openGalleryOptions(gallery);await bulk.click();await expect(counts).toContainText('49 selected');
      await gallery.locator('.gallery-filters summary').click();
      await gallery.locator('.gallery-filters').getByLabel('Saved score',{exact:true}).selectOption('unrated');
      await expect(gallery).toContainText('No images match');
      await expect(counts).toContainText('49 selected · 0 on this page · 49 elsewhere');
      await openGalleryFilters(gallery);await gallery.getByLabel('Sort images').selectOption('score-desc');
      await expect(gallery).toContainText('No images match');await expect(counts).toContainText('49 selected');
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('2 images');
      const review=gallery.getByRole('button',{name:'Review selection',exact:true});await review.focus();await remote.keyboard.press('Enter');
      await expect(gallery.locator('#gallery-selection-review')).toContainText('Back from an image keeps your selection. Closing Gallery or reloading clears it.');
      const selected=gallery.getByRole('list',{name:'Selected observations',exact:true});await expect(selected.locator('li')).toHaveCount(49);
      await expect(selected.locator('li').first()).toContainText('Select 000');await expect(selected).not.toContainText('Changed duplicate label');
      assert.equal(await selected.locator('img').count(),0,'review never mounts originals');
      const reads=apiReads.length;
      await gallery.getByRole('button',{name:'Remove selection 1',exact:true}).focus();await remote.keyboard.press('Enter');
      await expect(gallery.getByRole('heading',{name:'Selected images',exact:true})).toBeFocused();
      await expect(counts).toContainText('48 selected');assert.equal(apiReads.length,reads,'review removal is local');
      await gallery.getByRole('button',{name:'Clear selection',exact:true}).click();await expect(counts).toContainText('0 selected');
      await scope.selectOption('local:Selection');await expect(gallery.locator('p[role="status"]')).toContainText('240 images');
      // Reach192, reject whole24 page, fill remaining8 individually, then reject one more.
      await openGalleryOptions(gallery);await bulk.click();
      for(let pageNumber=2;pageNumber<=8;pageNumber++){
        await gallery.getByRole('button',{name:'Next page',exact:true}).click();
        await expect(gallery.locator('p[role="status"]')).toContainText('Page '+pageNumber+' of 10');await openGalleryOptions(gallery);await bulk.click();
      }
      await expect(counts).toContainText('192 selected');
      await gallery.getByRole('button',{name:'Next page',exact:true}).click();await expect(gallery.locator('p[role="status"]')).toContainText('Page 9 of 10');
      await openGalleryOptions(gallery);await bulk.click();await expect(gallery.locator('.gallery-selection-notice')).toContainText('limit 200. Selection unchanged');
      await expect(counts).toContainText('192 selected');
      const checks=gallery.locator('.permanent-gallery-grid').getByRole('checkbox');
      for(let i=0;i<8;i++)await checks.nth(i).check();
      await expect(counts).toContainText('200 selected');await checks.nth(8).click();
      await expect(checks.nth(8)).not.toBeChecked();await expect(counts).toContainText('200 selected');
      await expect(selected.locator('li')).toHaveCount(200);assert.equal(await selected.locator('img').count(),0);
      assert.equal(await gallery.locator('.permanent-gallery-grid > li').count(),24);
      const lastPagePayload=await(await remote.request.get(apiReads.at(-1))).json();
      const delayed=[];
      await remote.route('**/api/admin/permanent-gallery?*',route=>{delayed.push(route);});
      await openGalleryOptions(gallery);await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();
      await expect.poll(()=>delayed.length).toBe(1);
      await expect(bulk).toBeDisabled();await expect(checks.first()).toBeDisabled();
      await expect(counts).toContainText('Current page unavailable');
      await delayed.shift().fulfill({status:503,body:'fixture failed read'});
      await expect(gallery.locator('div[role="alert"]')).toContainText('could not be loaded');
      await expect(bulk).toBeDisabled();await expect(counts).toContainText('200 selected');
      await gallery.getByRole('button',{name:'Retry collection',exact:true}).click();await expect.poll(()=>delayed.length).toBe(1);
      // Change context before a held old read returns; selection and counts cannot derive from it.
      await scope.selectOption('local:Other');await expect.poll(()=>delayed.length).toBe(2);
      await expect(checks.first()).toBeDisabled();
      await expect(checks.first()).not.toHaveAccessibleDescription(/same URL/i);
      const stale=delayed.shift(),current=delayed.shift();
      await current.continue();await expect(gallery.locator('p[role="status"]')).toContainText('2 images');
      await expect(gallery.getByRole('checkbox',{name:'Select Changed duplicate label',exact:true})).toHaveAccessibleDescription(/Selected from .*Selection.*same URL/i);
      await stale.fulfill({status:200,contentType:'application/json',body:JSON.stringify(lastPagePayload)}).catch(()=>{});
      await expect(gallery.locator('div[role="alert"]')).toHaveCount(0);
      await expect(gallery.locator('p[role="status"]')).toContainText('2 images');
      await expect(counts).toContainText('200 selected · 1 on this page · 199 elsewhere');
      await remote.unroute('**/api/admin/permanent-gallery?*');
      // Deleting/renaming source does not turn stored observations into validated rows.
      delete fixture.collections.Selection;
      await openGalleryOptions(gallery);await gallery.getByRole('button',{name:'Refresh collection',exact:true}).click();
      await expect(gallery.locator('p[role="status"]')).toContainText('2 images');
      await expect(selected.locator('li')).toHaveCount(200);await expect(gallery).toContainText('not confirmed current membership or availability');
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:900});assert(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'selection reflow');
        await remote.screenshot({path:path.join(captureDirectory,'selection-'+width+'.png')});
      }
      const galleryImages=await gallery.locator('img').count();assert(galleryImages<=24,'review adds no image mounts');
      await toggle.click();await toggle.click();await expect(counts).toContainText('0 selected');
      await expect(gallery.getByRole('list',{name:'Selected observations',exact:true})).toHaveCount(0);
      assert.deepEqual(await remote.evaluate(()=>window.__selectionStorageWrites),[],'selection never writes browser storage');
      const firstAfterClose=gallery.locator('.permanent-gallery-grid').getByRole('checkbox').first();await firstAfterClose.check();await expect(counts).toContainText('1 selected');
      await remote.reload();
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await toggle.click();await expect(counts).toContainText('0 selected');
      const stateKeys=await remote.evaluate(()=>JSON.stringify(history.state));assert(!stateKeys.includes('/fixtures/'));
      assert.equal(writes.length,0);assert.equal(fixture.persistence.collections.length,0);
      assert.equal(fixture.events.filter(e=>['next-photo','mark-photo-broken','patch-state'].includes(e.event)).length,0);
      assert.deepEqual(errors,[]);
      // Fixture itself intentionally deleted one pool; compare all surviving bytes.
      delete before.Selection;assert.deepEqual(fixture.collections,before);
      fs.writeFileSync(path.join(captureDirectory,'selection-readonly.json'),JSON.stringify({maximumReviewItems:200,gridItemsBound:24,reviewImages:0,galleryImages,apiReads:apiReads.length,imageRequests:images.length,mutations:writes.length,fixturePersistenceCalls:0},null,2));
    }finally{await remote.close();}
  });
  console.log('PASS: deliberate temporary selection keyboard/inspection separation, page-only cap200/dedupe, scope/query/race/removal honesty, text-only review and close clearing');
}


async function runGalleryComments(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const first={...fixture.collections.Fixture[0],title:'Comment 001',loved:true};
    fixture.collections.Notes=[first,...Array.from({length:63},(_,i)=>({...photo('comment-'+(i+2)),title:'Comment '+String(i+2).padStart(3,'0'),loved:true}))];
    fixture.commentStore.write(first,'Saved private note','');
    const before=JSON.stringify(fixture.collections),remote=await page.context().newPage();let other;
    const title=i=>'Comment '+String(i).padStart(3,'0');
    try{
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery'),dialog=remote.getByRole('dialog',{name:'Collection image inspector'});
      const editor=dialog.getByRole('region',{name:'Private photo comment',exact:true}),text=editor.getByRole('textbox',{name:'Private photo comment',exact:true});
      const open=async i=>{await gallery.getByRole('button',{name:'Open '+title(i),exact:true}).click();await expect(dialog.locator('h4')).toContainText(title(i));};
      const next=async i=>{await dialog.getByRole('button',{name:'Next image',exact:true}).click();await expect(dialog.locator('h4')).toContainText(title(i));};
      const expand=async()=>{const d=editor.locator('details');if(!await d.evaluate(el=>el.open))await d.locator('summary').press('Enter');await expect(text).toBeEnabled();};
      const save=()=>editor.getByRole('button',{name:'Save comment',exact:true}).click();
      await expect(gallery.locator('.permanent-gallery-grid li')).toHaveCount(24);
      assert(!(await gallery.locator('.permanent-gallery-grid').innerText()).includes('Saved private note'));
      await open(1);await expect(editor.locator('summary')).toHaveText('View/edit comment');await expect(text).not.toBeVisible();
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:850});await expand();
        assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'comment controls fit inspector');
        for(const control of await editor.locator('button,summary').all()){const box=await control.boundingBox();assert(box.width>=44&&box.height>=44,await control.innerText()+JSON.stringify(box));}
        await remote.screenshot({path:path.join(captureDirectory,'gallery-comment-'+width+'.png')});
      }
      await text.fill('Caret and cancel draft');await text.press('Home');await text.press('ArrowRight');await expect(dialog.locator('h4')).toContainText(title(1));
      await editor.getByRole('button',{name:'Cancel edits',exact:true}).click();await expect(text).toHaveValue('Saved private note');
      await text.fill('Saved first comment');await save();await expect(editor.getByRole('status')).toHaveText('Comment saved');
      await text.fill('First retained draft');await next(2);await expand();await expect(text).toHaveValue('');await expect(editor).toContainText('No saved comment');
      await text.fill('Second retained draft');await remote.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
      await open(2);await expand();await expect(text).toHaveValue('Second retained draft');await remote.keyboard.press('Escape');
      const scope=gallery.getByLabel('Library');await scope.selectOption('local:Notes');
      const query=gallery.getByRole('searchbox',{name:'Search images',exact:true});await query.fill('Comment 001');await query.press('Enter');await open(1);await expand();await expect(text).toHaveValue('First retained draft');
      await remote.keyboard.press('Escape');await query.fill('');await query.press('Enter');await scope.selectOption('permanent');
      await open(24);await expand();await text.fill('Boundary comment draft');await text.press('ArrowRight');await expect(dialog.locator('h4')).toContainText(title(24));
      await next(25);await expand();await expect(text).toHaveValue('');
      await dialog.getByRole('button',{name:'Previous image',exact:true}).click();await expect(dialog.locator('h4')).toContainText(title(24));await expand();await expect(text).toHaveValue('Boundary comment draft');
      assert.equal(fixture.commentStore.read({url:'/fixtures/comment-24.svg'}).comment,'','navigation never saves draft');
      await next(25);await expand();await text.fill('Page two draft');
      await remote.goBack();await expect(dialog).toHaveCount(0);await expect(gallery.locator('p[role="status"]')).toContainText('Page 2');
      await open(25);await expand();await expect(text).toHaveValue('Page two draft');await remote.keyboard.press('Escape');
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await open(1);await expand();await expect(text).toHaveValue('First retained draft');await remote.keyboard.press('Escape');
      await remote.getByRole('button',{name:'Direct Control',exact:true}).click();await openComment(remote);
      const direct=remote.getByRole('textbox',{name:'Private photo comment',exact:true});await expect(direct).toHaveValue('First retained draft');
      await remote.getByRole('button',{name:'Cancel edits',exact:true}).click();await expect(direct).toHaveValue('Saved first comment');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await remote.getByRole('button',{name:'Gallery',exact:true}).click();await open(1);await expand();
      await text.fill('My draft before conflict');
      other=await browser.newContext();const second=await other.newPage();await second.goto(fixture.url+'/?mode=remote');await openComment(second);
      const otherText=second.getByRole('textbox',{name:'Private photo comment',exact:true});await otherText.fill('Other client saved');await second.getByRole('button',{name:'Save comment',exact:true}).click();await expect(second.getByRole('region',{name:'Private photo comment',exact:true}).getByRole('status')).toHaveText('Comment saved');
      await save();await expect(editor.getByRole('status')).toHaveText('Comment conflict · draft retained');await expect(text).toHaveValue('My draft before conflict');
      await expect(editor.getByLabel('Latest saved comment')).toHaveText('Other client saved');assert.equal(fixture.commentStore.read(first).comment,'Other client saved');
      await expect(editor.getByRole('button',{name:'Save comment',exact:true})).toBeDisabled();
      await editor.getByRole('button',{name:'Use latest comment',exact:true}).click();await expect(text).toHaveValue('Other client saved');
      await text.fill('My deliberate reconciliation');await otherText.fill('Other client again');await second.getByRole('button',{name:'Save comment',exact:true}).click();await expect(second.getByRole('region',{name:'Private photo comment',exact:true}).getByRole('status')).toHaveText('Comment saved');
      await save();await expect(editor.getByLabel('Latest saved comment')).toHaveText('Other client again');
      await editor.getByRole('button',{name:'Keep my draft against latest',exact:true}).click();await expect(text).toHaveValue('My deliberate reconciliation');assert.equal(fixture.commentStore.read(first).comment,'Other client again','reconcile never auto-saves');
      await save();await expect(editor.getByRole('status')).toHaveText('Comment saved');assert.equal(fixture.commentStore.read(first).comment,'My deliberate reconciliation');
      let lost=true;
      await remote.route('**/api/admin/photo-comment',async route=>{
        if(route.request().method()!=='PATCH'||!lost)return route.continue();lost=false;await route.fetch();
        return route.fulfill({status:503,contentType:'application/json',body:'{"error":"Acknowledgement unavailable"}'});
      });
      await text.fill('Succeeded with lost acknowledgement');await save();await expect(editor.getByRole('status')).toHaveText('Comment save not confirmed');await expect(text).toHaveValue('Succeeded with lost acknowledgement');assert.equal(fixture.commentStore.read(first).comment,'Succeeded with lost acknowledgement');
      await save();await expect(editor.getByRole('status')).toHaveText('Comment saved');
      lost=true;await text.fill('Committed despite a second lost acknowledgement');await save();await expect(editor.getByRole('status')).toHaveText('Comment save not confirmed');
      await text.fill('New local text after uncertainty');await expect(editor.getByRole('status')).toHaveText('Comment save not confirmed');
      let reloadLatest;await remote.route('**/api/admin/photo-comment?*',route=>{reloadLatest=route;});
      await editor.getByRole('button',{name:'Cancel edits',exact:true}).click();await expect(editor.getByRole('status')).toHaveText('Refreshing comment…');await expect(editor.getByRole('button',{name:'Save comment',exact:true})).toBeDisabled();
      await expect.poll(()=>Boolean(reloadLatest)).toBe(true);await reloadLatest.continue();await expect(text).toHaveValue('Committed despite a second lost acknowledgement');await expect(editor.getByRole('status')).toHaveText('Comment saved');
      await remote.unroute('**/api/admin/photo-comment?*');await remote.unroute('**/api/admin/photo-comment');
      let releaseAck;await remote.route('**/api/admin/photo-comment',async route=>{if(route.request().method()!=='PATCH')return route.continue();const response=await route.fetch();await new Promise(resolve=>{releaseAck=resolve;});await route.fulfill({response});});
      await text.fill('Ack bound to original image');await save();await expect(text).toBeDisabled();await next(2);await expand();await expect(text).toHaveValue('Second retained draft');await text.fill('Second newer draft');
      await expect.poll(()=>typeof releaseAck).toBe('function');releaseAck();await expect.poll(()=>fixture.commentStore.read(first).comment).toBe('Ack bound to original image');await expect(text).toHaveValue('Second newer draft');await remote.unroute('**/api/admin/photo-comment');
      let held;await remote.route('**/api/admin/photo-comment?*',route=>{if(new URL(route.request().url()).searchParams.get('url')===fixture.collections.Notes[2].url)held=route;else return route.continue();});
      await next(3);await expect(editor.getByRole('status')).toHaveText('Loading comment…');await next(4);await expand();await text.fill('Fourth draft');await expect.poll(()=>Boolean(held)).toBe(true);await held.continue();await expect(text).toHaveValue('Fourth draft');await remote.unroute('**/api/admin/photo-comment?*');
      let fail=true;await remote.route('**/api/admin/photo-comment?*',route=>fail?route.fulfill({status:503,contentType:'application/json',body:'{"error":"Read unavailable"}'}):route.continue());
      await next(5);await expect(editor.getByRole('status')).toHaveText('Unable to load comment');await editor.locator('summary').press('Enter');await expect(text).toBeDisabled();fail=false;await editor.getByRole('button',{name:'Retry loading comment'}).click();await expect(text).toBeEnabled();await expect(text).toHaveValue('');await remote.unroute('**/api/admin/photo-comment?*');
      const legacy={...fixture.commentStore.read(fixture.collections.Notes[5])};delete legacy.precondition;
      await remote.route('**/api/admin/photo-comment?*',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(legacy)}));
      await next(6);await expect(editor.getByRole('status')).toHaveText('Unable to load comment');await editor.locator('summary').press('Enter');await expect(text).toBeDisabled();await expect(editor.getByRole('button',{name:'Save comment',exact:true})).toBeDisabled();await expect(editor.getByRole('alert')).toContainText('does not support safe saves');
      await remote.unroute('**/api/admin/photo-comment?*');await editor.getByRole('button',{name:'Retry loading comment'}).click();await expect(text).toBeEnabled();
      await remote.keyboard.press('Escape');await open(1);await expand();await editor.getByRole('button',{name:'Clear comment',exact:true}).click();await expect(text).toHaveValue('');assert.equal(fixture.commentStore.read(first).comment,'');
      await text.fill('Cold persistent comment');await save();await expect(editor.getByRole('status')).toHaveText('Comment saved');
      await remote.reload();await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await remote.getByRole('button',{name:'Gallery',exact:true}).click();await open(1);await expand();await expect(text).toHaveValue('Cold persistent comment');
      for(let i=1;i<=32;i++) {if(i>1){await next(i);await expand();}await text.fill('Retained draft '+i);}
      await next(33);await expect(editor.getByRole('status')).toContainText('Comment draft limit 32 reached');await editor.locator('summary').press('Enter');await expect(text).toBeDisabled();
      await dialog.getByRole('button',{name:'Previous image',exact:true}).click();await expect(dialog.locator('h4')).toContainText(title(32));await expand();await expect(text).toHaveValue('Retained draft 32');await editor.getByRole('button',{name:'Cancel edits',exact:true}).click();await next(33);await expand();await expect(text).toHaveValue('');
      const privateState=await remote.evaluate(()=>JSON.stringify({local:Object.entries(localStorage),session:Object.entries(sessionStorage),history:history.state}));assert(!/Retained draft|Cold persistent comment|My deliberate/.test(privateState));
      assert.equal(await remote.locator('.photo-comment-disclosure').count(),1);assert.equal(JSON.stringify(fixture.collections),before);assert(!JSON.stringify(fixture.refreshSnapshot()).includes('Cold persistent comment'));assert(!(await page.locator('body').innerText()).includes('Cold persistent comment'));
      fs.writeFileSync(path.join(captureDirectory,'gallery-comments.json'),JSON.stringify({scopesAndPages:true,sessionOwnerSharedWithDirect:true,cap32NoDirtyEviction:true,twoClientConflictAndDeliberateReconciliation:true,lostAckIdenticalRetry:true,lateReadAndAckIsolation:true,explicitCancelClearColdReload:true,noPrivateStorageOrSharedProjection:true},null,2));
    }finally{await remote.close();await other?.close();}
  },portraitPhotos().filter(row=>!row.url.includes('broken')));
  console.log('PASS: gallery private comments across scopes/pages/Back/direct navigation, compact keyboard editor, conflict/lost-ack safety, bounded session drafts and cold persistence');
}

async function runGalleryQuickRating(browser) {
  const googleRows=[{id:'quick-google',url:'/api/google-photos/media/quick-google?w=100',title:'Private Google',loved:true}];
  await withFixture(browser,async({page,fixture})=>{
    const first={...photo('quick-a'),title:'Rating A',loved:true,rating:7};
    const second={...photo('quick-b'),title:'Rating B',loved:true,rating:10};
    fixture.collections.Edits=[first,second];
    fixture.collections.Other=[];
    fixture.saveLegacy();
    fixture.collections.Other=[{...first,category:'Other'}];
    const saved=fixture.readPersisted();saved.feeds.Other=structuredClone(fixture.collections.Other);
    fixture.writePersistedFixture(saved);
    fixture.commentStore.write(first,'Fixture note','');
    const remote=await page.context().newPage();await remote.setViewportSize({width:320,height:800});
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      const gallery=remote.locator('.permanent-gallery');
      await gallery.getByLabel('Library').selectOption('local:Edits');
      const grid=gallery.getByRole('list',{name:'Gallery thumbnails'});
      const a=grid.getByRole('listitem').filter({hasText:'Rating A'});
      const rateA=()=>a.getByRole('button',{name:/^Rate Rating A/});
      await expect(rateA()).toContainText('7');
      await rateA().focus();await remote.keyboard.press('Enter');
      const quick=a.getByRole('region',{name:'Quick photo rating'});
      const score=quick.getByLabel('Score',{exact:true});
      await expect(score).toBeEnabled();
      for (const width of [320,375,1280]) {
        await remote.setViewportSize({width,height:850});
        assert.equal(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'quick rating fits Gallery');
        for (const item of [rateA(),score,quick.getByRole('button',{name:'Save',exact:true})]) {
          const box=await item.boundingBox();assert(box && box.width>=44 && box.height>=44,'rating touch target');
        }
      }
      await remote.setViewportSize({width:320,height:800});
      if (process.env.LUMINA_TEST_ARTIFACTS) await gallery.screenshot({path:path.join(captureDirectory,'gallery-quick-rating.png')});
      const zoom=await remote.addStyleTag({content:'html { font-size: 200% !important; }'});
      assert.equal(await gallery.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'quick rating reflows at 200%');
      await zoom.evaluate(node=>node.remove());
      await score.selectOption('9');await quick.getByRole('button',{name:'Save',exact:true}).click();
      await expect.poll(()=>fixture.readPersisted().feeds.Edits[0].rating).toBe(9);
      await expect(rateA()).toContainText('9');await expect(rateA()).toBeFocused();
      assert.equal(fixture.readPersisted().feeds.Other[0].rating,9,'all matching local copies updated');
      assert.equal(fixture.readPersisted().feeds.Edits[1].rating,10,'other photo unchanged');
      assert.equal(fixture.commentStore.read(first).comment,'Fixture note');
      await expect(score).toBeEnabled();await score.selectOption('null');await quick.getByRole('button',{name:'Save',exact:true}).click();
      await expect.poll(()=>fixture.readPersisted().feeds.Edits[0].rating).toBe(null);
      assert.equal(fixture.readPersisted().feeds.Other[0].rating,null);
      await expect(score).toBeEnabled();await score.selectOption('8');fixture.persistence.afterRename=true;
      await quick.getByRole('button',{name:'Save',exact:true}).click();
      await expect(quick.getByRole('status')).toHaveText('Curation not confirmed');
      assert.equal(fixture.readPersisted().feeds.Edits[0].rating,8,'save may have committed despite lost response');
      await rateA().click();await expect(rateA()).toHaveAttribute('aria-label',/unconfirmed/);
      await rateA().click();await expect(quick.getByRole('button',{name:'Retry save'})).toBeEnabled();
      await quick.getByRole('button',{name:'Retry save'}).click();
      await expect(quick.getByRole('status')).toHaveText('Curation saved locally');
      await expect(rateA()).toContainText('8');
      await expect(score).toBeEnabled();await score.selectOption('1');await quick.getByRole('button',{name:'Save',exact:true}).click();
      await expect.poll(()=>fixture.readPersisted().feeds.Edits[0].rating).toBe(1);
      await expect(rateA()).toContainText('1');
      await gallery.getByText('Sort & filters').click();
      await gallery.getByLabel('Saved score',{exact:true}).selectOption('1');
      await expect(grid.getByRole('listitem')).toHaveCount(1);
      await gallery.getByRole('checkbox',{name:'Select Rating A',exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection'}).click();
      const manual=gallery.getByRole('region',{name:'Create manual feed'});
      await manual.getByText('Saved manual feeds').click();
      await rateA().click();await expect(score).toBeEnabled();await score.selectOption('9');
      await quick.getByRole('button',{name:'Save',exact:true}).click();
      await expect(grid.getByRole('listitem')).toHaveCount(0);
      await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
      const galleryReload=remote.waitForResponse(response=>new URL(response.url()).pathname==='/api/admin/permanent-gallery'
        && response.request().method()==='GET');
      await manual.getByRole('button',{name:'Refresh saved feeds'}).click();
      assert.equal((await galleryReload).status(),200);
      await expect(gallery.locator('.permanent-gallery-browser')).toHaveAttribute('aria-busy','false');
      await expect(grid.getByRole('listitem')).toHaveCount(0);
      await gallery.getByLabel('Saved score',{exact:true}).selectOption('any');
      await expect(grid.getByRole('listitem')).toHaveCount(2);
      await rateA().click();await expect(score).toBeEnabled();await score.selectOption('6');
      await remote.evaluate(async url=>{
        const observed=await fetch('/api/admin/photo-curation?url='+encodeURIComponent(url)).then(r=>r.json());
        const response=await fetch('/api/admin/photo-curation',{method:'PATCH',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({url,patch:{rating:5},expected:observed.expected,capability:'curated-fields-v1'})});
        if(!response.ok)throw new Error('Competing synthetic rating failed');
      },first.url);
      await quick.getByRole('button',{name:'Save',exact:true}).click();
      await expect(quick.getByRole('status')).toContainText('conflict');
      await quick.getByRole('button',{name:'Review in inspector'}).click();
      const conflictDialog=remote.getByRole('dialog',{name:'Collection image inspector'});
      const conflictEditor=conflictDialog.getByRole('region',{name:'Single-image curation'});
      await conflictEditor.locator('summary').first().click();
      await expect(conflictEditor.getByLabel('Saved score',{exact:true})).toHaveValue('6');
      await conflictEditor.getByRole('button',{name:'Cancel curation edits'}).click();
      await remote.keyboard.press('Escape');
      assert.equal(fixture.readPersisted().feeds.Edits[0].rating,5,'conflicting quick draft did not overwrite newer rating');

      const b=grid.getByRole('listitem').filter({hasText:'Rating B'});
      await b.getByRole('button',{name:'Open Rating B',exact:true}).click();
      const dialog=remote.getByRole('dialog',{name:'Collection image inspector'});
      const editor=dialog.getByRole('region',{name:'Single-image curation'});
      await editor.locator('summary').first().click();
      await expect(editor.getByLabel('Permanent membership',{exact:true})).toBeEnabled();
      await editor.getByLabel('Permanent membership',{exact:true}).selectOption('false');
      await remote.keyboard.press('Escape');
      const rateB=b.getByRole('button',{name:/^Rate Rating B/});await rateB.click();
      const quickB=b.getByRole('region',{name:'Quick photo rating'});
      await expect(quickB.getByRole('alert')).toContainText('Other edits are retained');
      await expect(quickB.getByRole('button',{name:'Save',exact:true})).toBeDisabled();
      await quickB.getByRole('button',{name:'Review in inspector'}).click();
      await expect(editor.getByLabel('Permanent membership',{exact:true})).toHaveValue('false');
      if (!await editor.locator('details').first().evaluate(el=>el.open)) await editor.locator('summary').first().click();
      await editor.getByRole('button',{name:'Cancel curation edits'}).click();
      await remote.keyboard.press('Escape');
      assert.equal(fixture.readPersisted().feeds.Edits[1].loved,true,'other draft was not silently saved');

      await gallery.getByLabel('Library').selectOption('google-cache');
      const google=grid.getByRole('listitem').filter({hasText:'Private Google'});
      await google.getByRole('button',{name:/^Rate Private Google/}).click();
      const googleQuick=google.getByRole('region',{name:'Quick photo rating'});
      await expect(googleQuick.getByRole('alert')).toBeVisible();
      await expect(googleQuick.getByLabel('Score',{exact:true})).toBeDisabled();
      assert.equal(googleRows[0].rating,undefined,'unsupported source was not edited');
    } finally {await remote.close();}
  },landscapePhotos(),{manualFeeds:true,googlePhotos:googleRows});
  console.log('PASS: compact Gallery rating, duplicate ownership, uncertain retry, drafts, source boundary and narrow layout');
}

async function runGalleryBatchRating(browser) {
  await withFixture(browser, async ({page, fixture}) => {
    const remote = await page.context().newPage();
    const gallery = remote.locator('.permanent-gallery');
    const batch = gallery.locator('.gallery-batch-rating');
    const row = name => batch.getByRole('listitem').filter({hasText: name + ' ·'});
    const review = async () => {
      await batch.getByRole('button', {name:'Review selected ratings'}).click();
      await expect(batch.getByRole('status')).toContainText('Review the results');
    };
    const apply = async () => batch.getByRole('button', {name:'Apply reviewed score'}).click();
    try {
      await remote.setViewportSize({width:375,height:850});
      await remote.goto(fixture.url + '/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      for (const name of ['p1','p2','p3']) await gallery.getByRole('checkbox',{name:'Select '+name,exact:true}).check();
      fixture.curationExternal.push({...fixture.collections.Fixture[2]});
      await gallery.getByRole('button',{name:'Review selection',exact:true}).click();
      await batch.locator('summary').click();
      await expect(batch).toContainText('There is no Undo for these changes.');
      await batch.getByLabel('Batch score').selectOption('9');
      await review();
      await expect(row('p1')).toContainText('Ready');
      await expect(row('p2')).toContainText('Ready');
      await expect(row('p3')).toContainText('Skipped');
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[10,10,10]);
      const url=fixture.collections.Fixture[0].url;
      const current=await (await page.request.get(fixture.url+'/api/admin/photo-curation?url='+encodeURIComponent(url))).json();
      const concurrent=await page.request.patch(fixture.url+'/api/admin/photo-curation',{data:{url,patch:{rating:8},expected:current.expected,capability:'curated-fields-v1'}});
      assert.equal(concurrent.status(),200);
      await apply();await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      await expect(row('p1')).toContainText('Conflict');await expect(row('p2')).toContainText('Saved');
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[8,9,10]);
      await batch.getByLabel('Batch field').selectOption('loved');
      await expect(batch.getByRole('status')).toHaveCount(0);
      await batch.getByLabel('Batch membership').selectOption('false');
      await batch.getByRole('button',{name:'Review selected membership'}).click();
      await expect(row('p1')).toContainText('mixed or unknown');
      await expect(row('p2')).toContainText('mixed or unknown');
      await expect(row('p3')).toContainText('Skipped');
      const beforeMembership=await (await page.request.get(fixture.url+'/api/admin/photo-curation?url='+encodeURIComponent(url))).json();
      const concurrentMembership=await page.request.patch(fixture.url+'/api/admin/photo-curation',{data:{url,patch:{loved:true},expected:beforeMembership.expected,capability:'curated-fields-v1'}});
      assert.equal(concurrentMembership.status(),200);
      await batch.getByRole('button',{name:'Apply reviewed membership'}).click();
      await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      await expect(row('p1')).toContainText('Conflict');await expect(row('p2')).toContainText('Saved');
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.loved),[true,false,undefined]);
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[8,9,10]);
      await batch.getByLabel('Batch membership').selectOption('true');
      await batch.getByRole('button',{name:'Review selected membership'}).click();
      await expect(row('p1')).toContainText('current permanent');
      await expect(row('p2')).toContainText('current not permanent');
      await batch.getByRole('button',{name:'Apply reviewed membership'}).click();
      await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.loved),[true,true,undefined]);
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[8,9,10]);
      await batch.getByLabel('Batch field').selectOption('rating');
      await expect(batch.getByRole('status')).toHaveCount(0);
      fixture.curationExternal.length=0;
      await batch.getByLabel('Batch score').selectOption('7');await review();
      let calls=0;
      await remote.route('**/api/admin/photo-curation',async route=>{
        if(route.request().method()!=='PATCH')return route.continue();
        calls++;if(calls===1)return route.continue();await route.fetch();return route.fulfill({status:503,contentType:'application/json',body:'{"error":"Lost acknowledgement"}'});
      });
      await apply();await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      await expect(row('p1')).toContainText('Saved');await expect(row('p2')).toContainText('Unconfirmed');await expect(row('p3')).toContainText('Not attempted');
      assert.equal(calls,2);assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[7,7,10]);
      await remote.unroute('**/api/admin/photo-curation');
      await batch.getByRole('button',{name:'Save recovery report'}).click();
      const stored=await remote.evaluate(()=>sessionStorage.getItem('lumina.batchRecovery.v1'));
      assert.ok(stored && !stored.includes('expected') && !stored.includes('revision'), 'recovery report excludes write tokens');
      const retryWrites=[];
      await remote.route('**/api/admin/photo-curation',route=>{
        if(route.request().method()==='PATCH') retryWrites.push(route.request().postDataJSON().url);
        return route.continue();
      });
      await remote.reload();
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await gallery.getByRole('button',{name:'Review selection',exact:true}).click();
      await batch.locator('summary').click();
      await batch.getByRole('button',{name:'Load recovery report'}).click();
      await expect(row('p1')).toContainText('Previously reported saved');
      await expect(row('p2')).toContainText('Not confirmed saved · review required');
      await expect(row('p3')).toContainText('Not confirmed saved · review required');
      await expect(batch.getByText(/Recovery mode: reviewing 3 images/)).toBeVisible();
      await expect(batch.getByLabel('Batch field')).toBeDisabled();
      await expect(batch.getByLabel('Batch score')).toBeDisabled();
      await expect(batch.getByRole('button',{name:'Review selected ratings'})).toBeDisabled();
      assert.deepEqual(retryWrites,[],'reload and load must never write');
      let delayedReview;
      await remote.route('**/api/admin/photo-curation?*',route=>{delayedReview=route;});
      await batch.getByRole('button',{name:'Review remaining items'}).click();
      await expect.poll(()=>Boolean(delayedReview)).toBe(true);
      await batch.getByRole('button',{name:'Stop after current request'}).click();
      await delayedReview.continue();
      await expect(batch.getByRole('status')).toContainText('earlier batch results remain');
      await expect(row('p1')).toContainText('Saved');
      await expect(row('p3')).toContainText('Not confirmed saved · review required');
      await remote.unroute('**/api/admin/photo-curation?*');
      await batch.getByRole('button',{name:'Review remaining items'}).click();
      await expect(batch.getByRole('status')).toContainText('Review the results');
      await expect(row('p1')).toContainText('Saved');
      await expect(row('p2')).toContainText('Matched when reviewed');
      await expect(row('p3')).toContainText('Ready');
      assert.deepEqual(retryWrites,[],'review must never write');
      fixture.curationExternal.push({...fixture.collections.Fixture[2]});
      await apply();await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      await expect(row('p3')).toContainText('Conflict');
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[7,7,10], 'changed ownership refuses stale recovery');
      fixture.curationExternal.length=0;
      await batch.getByRole('button',{name:'Review remaining items'}).click();
      await expect(row('p3')).toContainText('Ready');
      await apply();await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      assert.deepEqual(retryWrites,[fixture.collections.Fixture[2].url,fixture.collections.Fixture[2].url]);
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[7,7,7]);
      await remote.unroute('**/api/admin/photo-curation');
      await batch.getByRole('button',{name:'Clear recovery report'}).click();
      await remote.evaluate(()=>{window.__oldStorageSet=Storage.prototype.setItem;Storage.prototype.setItem=function(){throw new Error('Storage unavailable');};});
      await batch.getByRole('button',{name:'Save recovery report'}).click();
      await expect(batch.getByRole('alert')).toContainText('Storage unavailable');
      await remote.evaluate(()=>{Storage.prototype.setItem=window.__oldStorageSet;});
      await expect(batch.getByRole('button',{name:'Load recovery report'})).toBeDisabled();
      await batch.getByRole('button',{name:'Return to current selection'}).click();
      await remote.evaluate(()=>sessionStorage.setItem('lumina.batchRecovery.v1','{invalid'));
      await batch.getByRole('button',{name:'Load recovery report'}).click();
      await expect(batch.getByRole('alert')).toContainText('unavailable or invalid');
      assert.deepEqual(retryWrites,[fixture.collections.Fixture[2].url,fixture.collections.Fixture[2].url],'invalid storage never writes');
      await batch.getByRole('button',{name:'Clear recovery report'}).click();
      // A v1 false does not say whether a previous attempt was unconfirmed.
      const unknownRows=fixture.collections.Fixture.slice(0,2).map(({url,title})=>({url,title,saved:false}));
      await remote.evaluate(rows=>sessionStorage.setItem('lumina.batchRecovery.v1',JSON.stringify({
        version:1,target:{field:'rating',value:'6'},rows
      })),unknownRows);
      await batch.getByRole('button',{name:'Load recovery report'}).click();
      await batch.getByRole('button',{name:'Review remaining items'}).click();
      await expect(row('p1')).toContainText('Ready');await expect(row('p2')).toContainText('Ready');
      let retryAttempts=0;
      await remote.route('**/api/admin/photo-curation',route=>{
        if(route.request().method()!=='PATCH')return route.continue();
        retryAttempts++;return route.fulfill({status:503,contentType:'application/json',body:'{"error":"Unconfirmed"}'});
      });
      await apply();await expect(row('p1')).toContainText('Unconfirmed');
      await expect(row('p2')).toContainText('Not attempted in this apply pass');
      assert.equal(retryAttempts,1);assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[7,7,7]);
      await remote.unroute('**/api/admin/photo-curation');
      await batch.getByRole('button',{name:'Clear recovery report'}).click();
      await batch.getByRole('button',{name:'Return to current selection'}).click();
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByLabel('Library').selectOption('local:Fixture');
      for (const name of ['p1','p2','p3']) await gallery.getByRole('checkbox',{name:'Select '+name,exact:true}).check();
      await gallery.getByRole('button',{name:'Review selection',exact:true}).click();
      if (!await batch.evaluate(el=>el.open)) await batch.locator('summary').click();
      await batch.getByLabel('Batch score').selectOption('6');await review();
      let release;calls=0;
      await remote.route('**/api/admin/photo-curation',async route=>{
        if(route.request().method()!=='PATCH')return route.continue();
        calls++;const response=await route.fetch();await new Promise(resolve=>{release=resolve;});await route.fulfill({response});
      });
      await apply();await expect.poll(()=>typeof release).toBe('function');
      await batch.getByRole('button',{name:'Stop after current request'}).click();release();
      await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      await expect(row('p1')).toContainText('Saved');await expect(row('p2')).toContainText('Not attempted');
      assert.equal(calls,1);assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[6,7,7]);
      await remote.unroute('**/api/admin/photo-curation');
      await batch.getByLabel('Batch score').selectOption('5');await review();
      release=undefined;calls=0;
      await remote.route('**/api/admin/photo-curation',async route=>{
        if(route.request().method()!=='PATCH')return route.continue();
        calls++;const response=await route.fetch();await new Promise(resolve=>{release=resolve;});await route.fulfill({response});
      });
      await apply();await expect.poll(()=>typeof release).toBe('function');
      await batch.locator('summary').click();await expect(batch).not.toHaveAttribute('open','');release();
      await batch.locator('summary').click();await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      await expect(row('p2')).toContainText('Not attempted');assert.equal(calls,1);
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[5,7,7]);
      await remote.unroute('**/api/admin/photo-curation');
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Open p3',exact:true}).click();
      const dialog=remote.getByRole('dialog',{name:'Collection image inspector'});
      const editor=dialog.getByRole('region',{name:'Single-image curation',exact:true});
      await editor.locator('summary').first().click();
      await editor.getByLabel('Saved score',{exact:true}).selectOption('3');
      await remote.keyboard.press('Escape');
      await gallery.getByRole('button',{name:'Review selection',exact:true}).click();
      await batch.getByLabel('Batch score').selectOption('4');await review();
      await expect(row('p3')).toContainText('curation draft');await apply();
      await expect(batch.getByRole('status')).toContainText('Batch stopped or finished');
      assert.deepEqual(fixture.readPersisted().feeds.Fixture.map(item=>item.rating),[4,4,7]);
      await gallery.getByRole('button',{name:'Back to photos'}).click();
      await gallery.getByRole('button',{name:'Open p3',exact:true}).click();
      if(!await editor.locator('details').first().evaluate(el=>el.open)) await editor.locator('summary').first().click();
      await expect(editor.getByLabel('Saved score',{exact:true})).toHaveValue('3');
    } finally { await remote.close(); }
  }, portraitPhotos().filter(row=>!row.url.includes('broken')));
  console.log('PASS: batch rating reviews ownership and reports conflict, unconfirmed save and stop without replay');
}

async function runGalleryCurationEdit(browser) {
  await withFixture(browser,async({page,fixture})=>{
    fixture.collections.Edits=Array.from({length:72},(_,i)=>({...photo('edit-'+i),title:'Edit '+String(i+1).padStart(3,'0'),loved:true}));
    fixture.saveLegacy();const first=fixture.collections.Edits[0];
    fixture.commentStore.write(first,'Saved separate note','');
    const remote=await page.context().newPage();let other;
    const title=i=>'Edit '+String(i).padStart(3,'0');
    const enter=async view=>{
      await view.goto(fixture.url+'/?mode=remote');await view.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await view.getByRole('button',{name:'Gallery',exact:true}).click();
    };
    const gallery=remote.locator('.permanent-gallery'),dialog=remote.getByRole('dialog',{name:'Collection image inspector'});
    const editor=dialog.getByRole('region',{name:'Single-image curation',exact:true});
    const score=editor.getByLabel('Saved score',{exact:true}),membership=editor.getByLabel('Permanent membership',{exact:true});
    const open=async i=>{await gallery.getByRole('button',{name:'Open '+title(i),exact:true}).click();await expect(dialog.locator('h4')).toContainText(title(i));};
    const expand=async()=>{if(!await editor.locator('details').first().evaluate(el=>el.open))await editor.locator('summary').first().press('Enter');await expect(score).toBeEnabled();};
    const save=async()=>{try {await editor.getByRole('button',{name:'Save curation',exact:true}).click({timeout:7000});}
      catch(error){console.log('CURATION SAVE FAILURE',await editor.innerText());await remote.screenshot({path:path.join(captureDirectory,'curation-failure.png')});throw error;}};
    const next=async i=>{await dialog.getByRole('button',{name:'Next image',exact:true}).click();await expect(dialog.locator('h4')).toContainText(title(i));};
    try{
      await enter(remote);await gallery.getByLabel('Library').selectOption('local:Edits');
      await gallery.getByRole('checkbox',{name:'Select '+title(1),exact:true}).check();await open(1);
      await expect(editor.getByRole('status')).toHaveText('Curation saved locally');await expect(score).not.toBeVisible();
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:850});await expand();
        assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'curation disclosure fits viewport');
        for(const control of await editor.locator('select,button,summary').all()) {const box=await control.boundingBox();assert(box.width>=44&&box.height>=44,'curation touch target');}
        await remote.screenshot({path:path.join(captureDirectory,'gallery-curation-edit-'+width+'.png')});
      }
      await remote.keyboard.press('Escape');await open(24);await expand();await score.selectOption('7');
      let savedReply;const boundaryReads=[];let holdBoundary=true;
      await remote.route('**/api/admin/photo-curation',async route=>{if(route.request().method()!=='PATCH')return route.continue();const response=await route.fetch();await new Promise(resolve=>{savedReply=()=>resolve();});await route.fulfill({response});});
      await remote.route('**/api/admin/permanent-gallery?*',route=>holdBoundary&&new URL(route.request().url()).searchParams.get('page')==='2'?boundaryReads.push(route):route.continue());
      await save();await expect.poll(()=>typeof savedReply).toBe('function');await dialog.getByRole('button',{name:'Next image',exact:true}).click();await expect.poll(()=>boundaryReads.length).toBe(1);
      holdBoundary=false;savedReply();await expect(dialog.locator('h4')).toContainText(title(25));
      await boundaryReads.shift().continue().catch(()=>{});await expect(dialog.locator('h4')).toContainText(title(25));
      assert.equal(fixture.readPersisted().feeds.Edits[23].rating,7,'explicit fixture save acknowledged across boundary');
      await remote.unroute('**/api/admin/photo-curation');await remote.unroute('**/api/admin/permanent-gallery?*');
      await expand();await score.selectOption('6');await dialog.getByRole('button',{name:'Previous image',exact:true}).click();await expand();await expect(score).toHaveValue('7');
      await next(25);await expand();await expect(score).toHaveValue('6');assert.equal(fixture.readPersisted().feeds.Edits[24].rating,10,'cross-page draft is not saved by navigation');
      await remote.keyboard.press('Escape');await gallery.getByRole('button',{name:'Previous page',exact:true}).click();await open(1);await expand();
      const comments=dialog.getByRole('region',{name:'Private photo comment'});
      await comments.locator('summary').press('Enter');await comments.getByRole('textbox').fill('Retained separate comment draft');
      await score.selectOption('8');await membership.selectOption('false');
      await expect(editor.getByRole('status')).toHaveText('Unsaved curation');
      await remote.keyboard.press('Escape');await open(2);await expand();await expect(score).toHaveValue('10');
      await remote.keyboard.press('Escape');await open(1);await expand();await expect(score).toHaveValue('8');await expect(membership).toHaveValue('false');
      await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');await expand();
      assert.equal(fixture.readPersisted().feeds.Edits[0].rating,8);assert.equal(fixture.readPersisted().feeds.Edits[0].loved,false);
      await expect(comments.getByRole('textbox')).toHaveValue('Retained separate comment draft');assert.equal(fixture.commentStore.read(first).comment,'Saved separate note');
      await remote.keyboard.press('Escape');await gallery.getByLabel('Library').selectOption('permanent');
      await expect(gallery.locator('p[role="status"]')).toContainText('71 images');
      await gallery.getByLabel('Library').selectOption('local:Edits');await open(1);await expand();
      let readFail=true;await remote.route('**/api/admin/photo-curation?*',route=>readFail?route.fulfill({status:503,contentType:'application/json',body:'{"error":"Curation read unavailable"}'}):route.continue());
      await next(2);if(!await editor.locator('details').first().evaluate(el=>el.open))await editor.locator('summary').first().press('Enter');await expect(editor.getByRole('alert')).toContainText('Curation read unavailable');await expect(score).toBeDisabled();
      readFail=false;await editor.getByRole('button',{name:'Retry loading curation'}).click();await expect(score).toBeEnabled();await remote.unroute('**/api/admin/photo-curation?*');
      await score.selectOption('6');fixture.persistence.fail=true;await save();await expect(editor.getByRole('alert')).toContainText('save not confirmed');await expect(score).toHaveValue('6');
      assert.equal(fixture.collections.Edits[1].rating,10);assert.equal(fixture.readPersisted().feeds.Edits[1].rating,10);
      fixture.persistence.fail=false;await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');await expand();await expect(score).toHaveValue('6');
      await score.selectOption('8');fixture.persistence.afterRename=true;await save();
      await expect(editor.getByRole('alert')).toContainText('Retry the identical edit');
      assert.equal(fixture.collections.Edits[1].rating,6);assert.equal(fixture.readPersisted().feeds.Edits[1].rating,8);
      fixture.persistence.fail=true;await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');
      fixture.persistence.fail=false;await expand();await expect(score).toHaveValue('8');assert.equal(fixture.collections.Edits[1].rating,8);
      other=await page.context().newPage();await enter(other);const og=other.locator('.permanent-gallery');await og.getByLabel('Library').selectOption('local:Edits');await og.getByRole('button',{name:'Open '+title(2),exact:true}).click();
      const oe=other.getByRole('region',{name:'Single-image curation',exact:true});await oe.locator('summary').first().press('Enter');await expect(oe.getByLabel('Saved score',{exact:true})).toBeEnabled();
      await score.selectOption('9');await oe.getByLabel('Saved score',{exact:true}).selectOption('7');await oe.getByRole('button',{name:'Save curation',exact:true}).click();await expect(oe.getByRole('status')).toHaveText('Curation saved locally');
      await save();await expect(editor.getByRole('status')).toHaveText('Curation conflict · draft retained');await expect(score).toHaveValue('9');assert.equal(fixture.collections.Edits[1].rating,7);
      await editor.getByRole('button',{name:'Keep curation draft against latest',exact:true}).click();assert.equal(fixture.readPersisted().feeds.Edits[1].rating,7);await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');await expand();assert.equal(fixture.readReconstructed().Edits[1].rating,9);
      let lose=true;await remote.route('**/api/admin/photo-curation',async route=>{
        if(route.request().method()!=='PATCH'||!lose)return route.continue();lose=false;await route.fetch();return route.fulfill({status:503,contentType:'application/json',body:'{"error":"Lost curation acknowledgement"}'});
      });
      await score.selectOption('5');await save();await expect(editor.getByRole('alert')).toContainText('Lost curation acknowledgement');assert.equal(fixture.readPersisted().feeds.Edits[1].rating,5);
      await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');await expand();await remote.unroute('**/api/admin/photo-curation');
      let release;await remote.route('**/api/admin/photo-curation',async route=>{if(route.request().method()!=='PATCH')return route.continue();const response=await route.fetch();await new Promise(resolve=>{release=resolve;});await route.fulfill({response});});
      await score.selectOption('4');await save();await expect(score).toBeDisabled();await next(3);await expand();await score.selectOption('3');await expect.poll(()=>typeof release).toBe('function');release();
      await expect(editor.getByRole('status')).toHaveText('Unsaved curation');await expand();await expect(score).toHaveValue('3');await expect(dialog.locator('h4')).toContainText(title(3));await remote.unroute('**/api/admin/photo-curation');
      await editor.getByRole('button',{name:'Cancel curation edits',exact:true}).click();await expect(score).toHaveValue('10');
      let delayed;await remote.route('**/api/admin/photo-curation?*',route=>new URL(route.request().url()).searchParams.get('url')===fixture.collections.Edits[3].url?(delayed=route):route.continue());
      await next(4);await expect.poll(()=>Boolean(delayed)).toBe(true);await next(5);await expand();await expect(score).toHaveValue('10');await delayed.continue();await expect(dialog.locator('h4')).toContainText(title(5));await expect(score).toHaveValue('10');await remote.unroute('**/api/admin/photo-curation?*');
      fixture.curationExternal.push({...fixture.collections.Edits[5]});await next(6);await expect(editor.getByRole('status')).toContainText('Mixed local/external');if(!await editor.locator('details').first().evaluate(el=>el.open))await editor.locator('summary').first().press('Enter');await expect(score).toBeDisabled();await expect(editor.getByRole('button',{name:'Save curation'})).toBeDisabled();fixture.curationExternal.length=0;
      await remote.keyboard.press('Escape');await gallery.getByLabel('Library').selectOption('permanent');await open(3);await expand();
      await membership.selectOption('false');await save();await expect(dialog).toContainText('not on this page');await expect(dialog.locator('img')).toHaveCount(0);await remote.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(gallery.locator('p[role="status"]')).toContainText('70 images');
      await expect(gallery.locator('[aria-label="Temporary selection counts"]')).toContainText('1 selected');await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
      await gallery.getByLabel('Library').selectOption('local:Edits');await gallery.locator('.gallery-filters summary').click();await gallery.locator('.gallery-filters').getByLabel('Saved score',{exact:true}).selectOption('4');await open(2);await expand();await score.selectOption('2');await save();await expect(dialog).toContainText('not on this page');await expect(dialog.getByRole('region',{name:'Single-image curation'})).toHaveCount(0);await remote.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(gallery).toContainText('No images match');await expect(gallery.locator('[aria-label="Applied gallery query"]')).toContainText('Score: 4');
      await gallery.getByRole('button',{name:'Reset search and filters',exact:true}).click();await gallery.getByRole('button',{name:'Next page',exact:true}).click();await open(25);await expand();await score.selectOption('1');await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');await expand();assert.equal(fixture.readPersisted().feeds.Edits[24].rating,1);await score.selectOption('null');await save();await expect(editor.getByRole('status')).toHaveText('Curation saved locally');assert.equal(fixture.readPersisted().feeds.Edits[24].rating,null);
      await remote.reload();await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await remote.getByRole('button',{name:'Gallery',exact:true}).click();await gallery.getByLabel('Library').selectOption('local:Edits');await open(1);await expand();await expect(score).toHaveValue('8');await expect(membership).toHaveValue('false');
      assert(!JSON.stringify(fixture.refreshSnapshot()).includes('Saved separate note'));
      assert(!/Retained separate comment draft/.test(await remote.evaluate(()=>JSON.stringify({local:Object.entries(localStorage),session:Object.entries(sessionStorage),history:history.state}))));
      fs.writeFileSync(path.join(captureDirectory,'gallery-curation-edit.json'),JSON.stringify({actualFileConfirmation:true,twoClientConflict:true,deliberateReconciliation:true,failedWriteAndIdenticalLostAckRetry:true,committedRenamePreMemoryRecoveryWithoutRewrite:true,lateReadAckIsolation:true,commentDraftSelectionRetained:true,membershipAndScoreQueryRemovalFocus:true,page2BanUnrate:true,narrowWideTargets:true,disabledMixedOwnership:true,coldReloadSavedFields:true},null,2));
    }catch(error){if(await editor.count())console.log('CURATION FAILURE',await editor.innerText());throw error;}finally{await remote.close();await other?.close();}
  },portraitPhotos().filter(row=>!row.url.includes('broken')));
  console.log('PASS: durable gallery curation with local-only matrix, explicit drafts/conflicts/retry, comment/selection isolation and query-removal focus');
}

// Measure content edges, not just CSS declarations or total document height.


async function runWeatherReceiptRaces(browser){
 const out=captureDirectory,results=[];
 const baseAt=Date.now(),current={enabled:true,stale:false,source:'ecowitt-gw1200',device:environmentDeviceKey({activeDeviceId:'fixture',devices:[{id:'fixture',adapterId:'ecowitt-local-http',baseUrl:'http://fixture.example.test'}]}),observedAt:new Date(baseAt).toISOString(),indoor:{temperatureC:22,humidityPercent:50,pressureRelativeHpa:1015},units:{temperature:'C'}};
 for(const mode of (process.env.LUMINA_WEATHER_RACE_MODE?[process.env.LUMINA_WEATHER_RACE_MODE]:['overlap','overlap-failure','disable','weather-off','location-cycle'])){const control={current:structuredClone(current)};await withFixture(browser,async({page,fixture})=>{
 let held,holdNext=false,partial=false,fail=false,replies=0,requests=0;const chart=page.locator('.indoor-sparkline'),reading=page.locator('.indoor-readings');
 await page.mouse.move(0,0);await page.route('**/api/environment',async route=>{requests++;const holding=holdNext,part=partial,bad=fail;if(holding)holdNext=false;const response=await route.fetch(),raw=await response.json(),body=raw.enabled?{...raw,sparkline:selectIndoorSparkline({environment:raw,weather:fixture.weather,readings:fixture.sensorHistory.history(),now:Date.parse(raw.observedAt)})}:raw;if(holding){held={route,response,body};return;}if(bad)await route.fulfill({status:503,contentType:'application/json',body:'{"error":"Fixture failure"}'});else await route.fulfill({response,json:part?{...body,sparkline:{...body.sparkline,samples:body.sparkline.samples.map(s=>({...s,temperatureC:null}))}}:body});replies++;});
 Array.from({length:25},(_,h)=>fixture.sensorHistory.record({environment:{...current,observedAt:new Date(baseAt-h*3600000).toISOString(),indoor:{temperatureC:22-h/12,humidityPercent:50+h/4}},weather:fixture.weather}));
 const poll=async()=>{const n=replies;await page.clock.fastForward(60000);await expect.poll(()=>replies).toBeGreaterThan(n);await page.clock.runFor(30);};
 const set=(at,temp)=>{control.current={...current,observedAt:new Date(at).toISOString(),indoor:{...current.indoor,temperatureC:temp}};fixture.sensorHistory.record({environment:control.current,weather:fixture.weather});};
 const pixels=async phase=>{const svg=chart.locator('svg'),normal=await svg.screenshot(),counts={};for(const key of ['temperature','humidity']){const group=svg.locator('g.'+key);await group.evaluate(e=>e.style.visibility='hidden');let hidden;try{hidden=await svg.screenshot();}finally{await group.evaluate(e=>e.style.removeProperty('visibility'));}counts[key]=await page.evaluate(async pair=>{const arrays=[];for(const src of pair){const i=new Image();i.src='data:image/png;base64,'+src;await i.decode();const c=document.createElement('canvas');c.width=i.width;c.height=i.height;const x=c.getContext('2d');x.drawImage(i,0,0);arrays.push(x.getImageData(0,0,c.width,c.height).data);}let n=0;for(let j=0;j<arrays[0].length;j+=4)if(Math.abs(arrays[0][j]-arrays[1][j])+Math.abs(arrays[0][j+1]-arrays[1][j+1])+Math.abs(arrays[0][j+2]-arrays[1][j+2])>32)n++;return n;},[normal.toString('base64'),hidden.toString('base64')]);}fs.writeFileSync(path.join(out,mode+'-'+phase+'.png'),normal);return {phase,pixels:counts,reading:await reading.innerText(),summary:await chart.getAttribute('aria-label'),requests};};
 try{
 await page.setViewportSize({width:1280,height:720});await poll();await expect(chart.locator('path')).toHaveCount(2);
 if(mode==='overlap'||mode==='overlap-failure'){
  set(baseAt+60000,25);holdNext=true;await page.clock.fastForward(60000);await expect.poll(()=>Boolean(held)).toBe(true);
  set(baseAt+120000,35);partial=true;await poll();await expect(reading).toContainText('35.0°C');const newer=await pixels('newer-partial');assert(newer.pixels.temperature>8&&newer.pixels.humidity>8);assert(newer.summary.includes('retained'));
  if(mode==='overlap-failure')await held.route.fulfill({status:503,contentType:'application/json',body:'{"error":"Late fixture failure"}'});else await held.route.fulfill({response:held.response,json:held.body});held=null;await page.clock.runFor(100);await expect(reading).toContainText('35.0°C');const older=await pixels('older-ignored');assert.equal(older.summary,newer.summary);assert.deepEqual(older.pixels,newer.pixels);results.push({mode,newer,older});partial=false;set(baseAt+180000,36);await poll();await expect(reading).toContainText('36.0°C');
 }else if(mode==='disable'||mode==='weather-off'){
  holdNext=true;await page.clock.fastForward(60000);await expect.poll(()=>Boolean(held)).toBe(true);await fixture.dispatch(decodeStatePatchCommand({widgets:mode==='disable'?{indoorEnvironment:false}:{weather:false}}));await expect(chart).toHaveCount(0);await fixture.dispatch(decodeStatePatchCommand({widgets:mode==='disable'?{indoorEnvironment:true}:{weather:true}}));await expect(chart).toHaveCount(1);await expect(chart.locator('path,circle')).toHaveCount(0);const before=await pixels('after-reenable-before-old-reply');const count=requests;
  await held.route.fulfill({response:held.response,json:held.body});held=null;await page.clock.runFor(100);await expect(chart.locator('path,circle')).toHaveCount(0);const after=await pixels('old-success-ignored');assert.deepEqual(after.pixels,{temperature:0,humidity:0});assert.equal(requests,count);await poll();await expect(chart.locator('path')).toHaveCount(2);results.push({mode,before,after,noRequestAfterReenable:true,eventualNormalPollRecovers:true});
 }else if(mode==='location-cycle'){
  holdNext=true;await page.clock.fastForward(60000);await expect.poll(()=>Boolean(held)).toBe(true);fail=true;let weatherReplies=0;await page.route('**/api/weather',async route=>{await route.fulfill({json:fixture.weather});weatherReplies++;});
  for(const [i,lat]of [13,12].entries()){fixture.weather.location.lat=lat;const n=weatherReplies;await page.clock.fastForward(1800000);await expect.poll(()=>weatherReplies).toBeGreaterThan(n);await page.clock.setSystemTime(new Date(baseAt+(i+3)*60000));await page.clock.runFor(1000);await expect(chart.locator('path,circle')).toHaveCount(0);}
  const before=await pixels('returned-A-no-valid-reply');await held.route.fulfill({response:held.response,json:held.body});held=null;await page.clock.runFor(100);await expect(chart.locator('path,circle')).toHaveCount(0);const after=await pixels('old-A-success-ignored');assert.deepEqual(after.pixels,{temperature:0,humidity:0});fail=false;await poll();await expect(chart.locator('path')).toHaveCount(2);results.push({mode,controlledClockAgeIsolation:true,before,after,eventualNormalPollRecovers:true});
 }
 }finally{if(held)await held.route.abort().catch(()=>{});}
},portraitPhotos().filter(p=>!p.url.includes('broken')),{widgets:{clock:true,weather:true,indoorEnvironment:true,qrcode:true},environmentControl:control});}

 fs.writeFileSync(path.join(out,'weather-receipt-races.json'),JSON.stringify(results,null,2));
 console.log('PASS: weather newest partial frontier and invalidated held successes/failures require normal fresh poll');
}

async function runWeatherPanelContinuity(browser) {
  const record=process.env.LUMINA_WEATHER_PANEL_RECORD==='1';
  const geometryOnly=process.env.LUMINA_WEATHER_PANEL_GEOMETRY_ONLY==='1';
  const baseline=process.env.LUMINA_WEATHER_PANEL_BASELINE?JSON.parse(fs.readFileSync(process.env.LUMINA_WEATHER_PANEL_BASELINE,'utf8')):null;
  const current={enabled:true,stale:false,source:'ecowitt-gw1200',
    device:environmentDeviceKey({activeDeviceId:'fixture',devices:[{id:'fixture',adapterId:'ecowitt-local-http',baseUrl:'http://fixture.example.test'}]}),
    observedAt:new Date().toISOString(),indoor:{temperatureC:22,humidityPercent:50,pressureRelativeHpa:1015},units:{temperature:'C'}};
  const measurements=[],frames=[],requests=[];
  await withFixture(browser,async({page,fixture})=>{
    let replies=0,project=body=>body,held=null,mode='normal';
    page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/environment'))requests.push(new URL(r.url()).pathname);});
    await page.route('**/api/environment',async route=>{
      const response=await route.fetch(),body=await response.json();
      if(mode==='held'){held={route,response,body};return;}
      await route.fulfill({response,json:project(body)});replies++;
    });
    const seed=()=>Array.from({length:25},(_,h)=>fixture.sensorHistory.record({environment:{...current,
      observedAt:new Date(Date.parse(current.observedAt)-h*3600000).toISOString(),
      indoor:{temperatureC:22-h/12,humidityPercent:50+h/4}},weather:fixture.weather}));
    const poll=async change=>{
      project=change||((body)=>body);await page.clock.setSystemTime(new Date(current.observedAt));
      const before=replies,requestCount=requests.length;await page.clock.fastForward(60000);
      await expect.poll(()=>replies).toBeGreaterThan(before);await page.clock.runFor(50);assert.equal(requests.length,requestCount+1,'one existing environment request per interval');
    };
    seed();await page.setViewportSize({width:1280,height:720});await poll();
    const chart=page.locator('.indoor-sparkline');
    await expect(chart.locator('path')).toHaveCount(2);
    const sample=async phase=>{
      const svg=chart.locator('svg'),normal=await svg.screenshot(),pixels={};
      for(const key of ['temperature','humidity']){
        const group=svg.locator('g.'+key);const previous=await group.getAttribute('style');
        let hidden;
        try{await group.evaluate(el=>{el.style.visibility='hidden';});hidden=await svg.screenshot();}
        finally{await group.evaluate((el,value)=>{if(value===null)el.removeAttribute('style');else el.setAttribute('style',value);},previous);}
        pixels[key]=await page.evaluate(async pair=>{
          const images=await Promise.all(pair.map(async data=>{const image=new Image();image.src='data:image/png;base64,'+data;await image.decode();return image;}));
          const arrays=images.map(image=>{const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);return ctx.getImageData(0,0,image.width,image.height).data;});
          let count=0;for(let i=0;i<arrays[0].length;i+=4)if(Math.abs(arrays[0][i]-arrays[1][i])+Math.abs(arrays[0][i+1]-arrays[1][i+1])+Math.abs(arrays[0][i+2]-arrays[1][i+2])>32)count++;
          return count;
        },[normal.toString('base64'),hidden.toString('base64')]);
      }
      const row={phase,at:await page.evaluate(()=>Date.now()),pixels,summary:await chart.getAttribute('aria-label'),
        marks:await chart.locator('path,circle').count(),text:await chart.innerText()};
      frames.push(row);fs.writeFileSync(path.join(captureDirectory,'continuity-'+phase+'.png'),normal);
      return row;
    };
    const both=async phase=>{
      const row=await sample(phase);
      if(!record&&!geometryOnly)assert(Object.values(row.pixels).every(n=>n>8),'both series remain actually painted '+phase+' '+JSON.stringify(row));
      return row;
    };
    await both('fresh');

    // A fresh poll response may arrive BETWEEN display-clock ticks. Its real
    // timestamp is valid now, not necessarily against the last rendered second.
    mode='held';await page.clock.fastForward(60000);await expect.poll(()=>Boolean(held)).toBe(true);
    await page.clock.runFor(250);
    const validAt=await page.evaluate(()=>Date.now()-25);
    const newlyObserved={...current,observedAt:new Date(validAt).toISOString(),indoor:{...current.indoor,temperatureC:23.7}};
    fixture.sensorHistory.record({environment:newlyObserved,weather:fixture.weather});
    const observedBody={...newlyObserved,sparkline:selectIndoorSparkline({environment:newlyObserved,weather:fixture.weather,readings:fixture.sensorHistory.history(),now:validAt})};
    await held.route.fulfill({response:held.response,json:observedBody});held=null;mode='normal';
    await expect(page.locator('.indoor-readings')).toContainText('23.7°C');
    const noAdditionalPoll=requests.length;
    for(const delay of [0,200,1000]){
      await page.clock.runFor(delay);const row=await both('subsecond-'+delay);
      row.responseObservedAt=newlyObserved.observedAt;row.timestampAlreadyPast=row.at>=validAt;
    }
    assert.equal(requests.length,noAdditionalPoll,'clock catch-up does not require another request');
    await poll();await both('after-subsecond');

    mode='held';await page.clock.setSystemTime(new Date(current.observedAt));
    const before=requests.length;await page.clock.fastForward(60000);await expect.poll(()=>Boolean(held)).toBe(true);
    assert.equal(requests.length,before+1);
    for(const delay of [0,100,300]){await page.clock.runFor(delay);await both('delayed-'+delay);}
    await held.route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Fixture refresh unavailable'})});held=null;mode='normal';
    await page.clock.runFor(50);
    for(const delay of [0,100,300]){await page.clock.runFor(delay);await both('failed-'+delay);}
    await poll();await both('recovered');
    fixture.environmentControl.current.stale=true;await poll();await both('adapter-stale');
    fixture.environmentControl.current.stale=false;await poll();await both('adapter-recovered');
    await poll(body=>({...body,units:{temperature:'F',pressure:'inHg'},sparkline:{...body.sparkline,samples:body.sparkline.samples.map(row=>({...row,temperatureC:null}))}}));
    await both('partial');await poll();await both('partial-recovered');
    await poll(body=>({...body,sparkline:{...body.sparkline,samples:[]}}));await both('empty');
    await poll();await both('empty-recovered');
    await poll(body=>({...body,sparkline:{...body.sparkline,device:'unknown'}}));
    const incompatible=await sample('incompatible');assert.deepEqual(incompatible.pixels,{temperature:0,humidity:0},'unproven history never retained');
    await poll();await both('compatible-returned');
    if(!record&&!geometryOnly){
      // Existing10minute observation limit still wins over continuity, with no extra poll.
      await page.clock.setSystemTime(new Date(Date.parse(current.observedAt)+600001));await page.clock.runFor(1000);
      const expired=await sample('expired');assert.deepEqual(expired.pixels,{temperature:0,humidity:0});assert(expired.summary.includes('stale'));
      await poll();await both('fresh-after-expiry');

      // Hold environment replies while the EXISTING weather poll changes context.
      let weatherReplies=0;
      await page.route('**/api/weather',async route=>{await route.fulfill({json:fixture.weather});weatherReplies++;});
      for(const [name,latitude] of [['changed-location',13],['returned-location-pending',12]]){
        fixture.weather.location.lat=latitude;mode='held';const beforeWeather=weatherReplies;
        await page.clock.fastForward(1800000);
        await expect.poll(()=>Boolean(held)).toBe(true);await expect.poll(()=>weatherReplies).toBeGreaterThan(beforeWeather);
        await page.clock.setSystemTime(new Date(current.observedAt));await page.clock.runFor(1000);
        const row=await sample(name);assert.deepEqual(row.pixels,{temperature:0,humidity:0},'changed context cannot resurrect saved plot');
        await held.route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Held fixture refresh'})});
        held=null;mode='normal';await page.clock.runFor(50);
      }
      await page.unroute('**/api/weather');await poll();await both('location-new-valid-reply');
      await fixture.dispatch(decodeStatePatchCommand({widgets:{indoorEnvironment:false}}));
      await expect(chart).toHaveCount(0);
      await fixture.dispatch(decodeStatePatchCommand({widgets:{indoorEnvironment:true}}));
      const enabled=await sample('enabled-awaiting-new-reply');assert.deepEqual(enabled.pixels,{temperature:0,humidity:0});
      await poll();await both('enabled-new-valid-reply');
      await poll(body=>({...body,indoor:null,observedAt:null,sparkline:{status:'unavailable',samples:[]}}));
      await both('missing-current');await expect(page.locator('.indoor-readings')).toContainText('Current reading unavailable');
      await poll();await both('current-returned');

    }

    // Existing30minute weather poll: forecast availability is a refresh state,
    // not widget enablement or permission to move the whole card.
    const forecastRefresh=[];
    const daily=structuredClone(fixture.weather.daily);let weatherReplies=0;
    await page.setViewportSize({width:320,height:568});
    await page.route('**/api/weather',async route=>{await route.fulfill({json:fixture.weather});weatherReplies++;});
    const forecastReference=await page.locator('.weather-widget').boundingBox();
    for(const [phase,value] of [['unavailable',{}],['partial',{...daily,temperature_2m_max:daily.temperature_2m_max.slice(0,2)}],['recovered',daily]]){
      fixture.weather.daily=value;mode='held';const previous=weatherReplies;
      await page.clock.fastForward(1800000);await expect.poll(()=>Boolean(held)).toBe(true);await expect.poll(()=>weatherReplies).toBeGreaterThan(previous);
      await page.clock.setSystemTime(new Date(current.observedAt));await page.clock.runFor(1000);
      const box=await page.locator('.weather-widget').boundingBox();
      const delta=Object.fromEntries(['x','y','width','height'].map(key=>[key,box[key]-forecastReference[key]]));
      forecastRefresh.push({phase,box,delta,days:await page.locator('.forecast-day').count(),text:await page.locator('.weather-forecast').innerText()});
      if(!record&&!geometryOnly)assert(Object.values(delta).every(n=>Math.abs(n)<=1),'whole card stable across forecast '+phase+' '+JSON.stringify(delta));
      await held.route.fulfill({response:held.response,json:held.body});held=null;mode='normal';await page.clock.runFor(50);
    }
    await page.unroute('**/api/weather');
    fs.writeFileSync(path.join(captureDirectory,'forecast-refresh-geometry.json'),JSON.stringify(forecastRefresh,null,2));

    const originalCodes=[...fixture.weather.daily.weather_code];
    for(const [background,fill] of [['dark','#101820'],['bright','#f4eddf']]){
      await page.route('**/fixtures/*.svg',route=>route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960"><rect width="640" height="960" fill="'+fill+'"/></svg>'}));
    for(const [width,height] of [[320,568],[375,667],[568,320],[900,600],[1200,700],[1201,700],[1280,720],[1920,1080]]){
      await page.setViewportSize({width,height});
      for(const indoor of [true,false])for(const long of [false,true]){
        fixture.weather.daily.weather_code=long?[0,2,63,85]:originalCodes;
        await page.route('**/api/weather',route=>route.fulfill({json:fixture.weather}));
        // Existing weather interval only; reset its deadline via native reload for an intentional context change.
        await fixture.dispatch(decodeStatePatchCommand({widgets:{indoorEnvironment:indoor}}));await page.reload();
        await expect(page.locator('.forecast-day')).toHaveCount(3);await page.clock.runFor(50);
        const geometry=await page.locator('.weather-widget').evaluate(el=>{
          const box=e=>{const r=e.getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
          const main=el.querySelector('.weather-main'),forecast=el.querySelector('.weather-forecast'),style=getComputedStyle(el);
          const reading=el.querySelector('.indoor-readings'),chart=el.querySelector('.indoor-sparkline');
          return {card:box(el),main:box(main),forecast:box(forecast),padding:[style.paddingTop,style.paddingRight,style.paddingBottom,style.paddingLeft].map(parseFloat),
            interGroupGap:box(forecast).left>=box(main).right?box(forecast).left-box(main).right:box(forecast).top-box(main).bottom,
            indoor:reading?box(reading.parentElement):null,reading:reading?box(reading):null,chart:chart?box(chart):null,
            labels:[...el.querySelectorAll('.weather-condition,.weather-humidity,.weather-city,.indoor-readings,.forecast-day,.indoor-history-status')].map(e=>({text:e.textContent,font:parseFloat(getComputedStyle(e).fontSize),box:box(e),overflow:e.scrollWidth>e.clientWidth+1})),
            forecasts:[...forecast.querySelectorAll('.forecast-day')].map(e=>e.textContent)};
        });
        const key=[width,height,indoor,long].join('-');measurements.push({key,background,width,height,indoorEnabled:indoor,longForecast:long,...geometry});
        if(!record){
          const old=baseline?.measurements.find(row=>row.key===key);
          assert(!baseline||old,'paired baseline exists '+key);
          if(old){
            assert(geometry.card.height<=old.card.height-(indoor?12:3),'actual whole-card height reduced '+key);
            assert(geometry.card.width<=old.card.width+1,'card no wider '+key);
            if(indoor)assert(geometry.reading.height<=old.reading.height-8,'actual reserved reading track reduced '+key);
          }
          assert(geometry.card.width<=641,'bounded weather width, not empty viewport-wide tracks '+key);
          assert(geometry.interGroupGap<=26,'actual inter-group space bounded '+key);
          assert(geometry.labels.every(label=>label.font>=12&&!label.overflow),'all labels readable '+key);
          const overlay=await page.evaluate(overlayGeometry);assert.deepEqual(overlay.overflow,[]);assert.deepEqual(overlay.overlaps,[]);
        }
        if([320,568,1280,1920].includes(width))await page.screenshot({path:path.join(captureDirectory,'weather-panel-'+background+'-'+key+'.png')});
        await page.unroute('**/api/weather');
      }
    }
      await page.unroute('**/fixtures/*.svg');
    }
    assert(requests.every(p=>p==='/api/environment'),'same existing environment poll, no separate history fetch');
    // Scripted widget changes and existing automatic metadata persist only inside this disposable fixture.
    assert.equal(fixture.persistence.env.length,0,'weather presentation never changes provider configuration');
    assert.equal(fixture.events.filter(e=>['patch-photo','rate-photo','mark-photo-broken'].includes(e.event)).length,0);
  },portraitPhotos().filter(row=>!row.url.includes('broken')),{widgets:{clock:true,weather:true,indoorEnvironment:true,qrcode:true},environmentControl:{current:structuredClone(current)}});
  fs.writeFileSync(path.join(captureDirectory,'weather-panel-observations.json'),JSON.stringify({record,frames,measurements,environmentRequests:requests.length},null,2));
  console.log('PASS: '+(record?'recorded exact old weather geometry and painted refresh marks':'weather panel compactness and compatible painted-plot refresh continuity'));
}

async function runIndoorPolish(browser) {
  const record = process.env.LUMINA_POLISH_RECORD === '1';
  const baseline = process.env.LUMINA_POLISH_BASELINE
    ? JSON.parse(fs.readFileSync(process.env.LUMINA_POLISH_BASELINE, 'utf8')) : [];
  const measurements = [];
  const current = { enabled: true, stale: false, source: 'ecowitt-gw1200',
    device: environmentDeviceKey({ activeDeviceId: 'fixture', devices: [{ id: 'fixture', adapterId: 'ecowitt-local-http', baseUrl: 'http://fixture.example.test' }] }),
    observedAt: new Date().toISOString(), indoor: { temperatureC: 22, humidityPercent: 50, pressureRelativeHpa: 1015 }, units: { temperature: 'C' } };
  await withFixture(browser, async ({ page, fixture }) => {
    let project = body => body, replies = 0;
    await page.route('**/api/environment', async route => {
      const response = await route.fetch(); await route.fulfill({ response, json: project(await response.json()) }); replies++;
    });
    Array.from({ length: 25 }, (_, h) => fixture.sensorHistory.record({ environment: { ...current,
      observedAt: new Date(Date.parse(current.observedAt) - h * 3600000).toISOString(),
      indoor: { temperatureC: 22 - h / 12, humidityPercent: 50 + h / 4 } }, weather: fixture.weather }));
    // Same fixture-owned image URLs and preload path; never substitute private imagery.
    for (const [image, fill] of [['dark', '#101820'], ['bright', '#f4eddf']]) {
      await page.route('**/fixtures/*.svg', route => route.fulfill({ contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960"><rect width="640" height="960" fill="${fill}"/><path d="M0 0L640 960M0 480L640 0" stroke="${image === 'bright' ? '#c7dabd' : '#30485b'}" stroke-width="120"/></svg>` }));
      await page.reload();
      for (const [width, height] of [[320,568], [375,667], [568,320], [1200,700], [1201,700], [1280,720], [1920,1080]]) {
        await page.setViewportSize({ width, height });
        for (const unit of ['C', 'F']) for (const [name, change] of [
          ['fresh', body => body], ['stale', body => ({ ...body, stale: true })],
          ['wrapped', body => ({ ...body, indoor: { temperatureC: -123.45, humidityPercent: 100, pressureRelativeHpa: 1085 } })],
          ['missing', body => ({ ...body, indoor: null, observedAt: null })]
        ]) {
          fixture.environmentControl.current = { ...current, units: { temperature: unit } }; project = change;
          await page.clock.setSystemTime(new Date(current.observedAt)); const before = replies;
          await page.clock.fastForward(60000); await expect.poll(() => replies).toBeGreaterThan(before);
          // ponytail: a fulfilled response is not a React commit; measure only the rendered case.
          const indoor = page.locator('.indoor-environment');
          await expect(indoor).toHaveClass(name === 'stale' ? /\bstale\b/ : /^(?!.*\bstale\b).*$/);
          const expectedReading = name === 'missing' ? 'Current reading unavailable'
            : name === 'wrapped' ? '100.0% RH' : '50.0% RH';
          await expect(indoor.locator('.indoor-readings')).toContainText(expectedReading);
          if (name !== 'missing') await expect(indoor.locator('.indoor-readings')).toContainText('°' + unit);
          const geometry = await page.evaluate(() => {
            const box = el => { const r = el.getBoundingClientRect(); return { left:r.left, top:r.top, width:r.width, height:r.height, bottom:r.bottom }; };
            const card = document.querySelector('.weather-widget'), reading = card.querySelector('.indoor-readings'), chart = card.querySelector('.indoor-sparkline');
            const range = document.createRange(); range.selectNodeContents(reading);
            const textBottom = Math.max(...[...range.getClientRects()].map(r => r.bottom));
            return { card:box(card), indoor:box(card.querySelector('.indoor-environment')), reading:box(reading), chart:box(chart),
              gap:card.querySelector('.indoor-history-status').getBoundingClientRect().top - textBottom,
              statusGap:chart.getBoundingClientRect().top - card.querySelector('.indoor-history-status').getBoundingClientRect().bottom,
              summary:chart.getAttribute('aria-label'), readings:reading.textContent, overflow:reading.scrollHeight > reading.clientHeight + 1,
              labels:[...chart.querySelectorAll('span')].map(el => ({ text:el.textContent, width:el.clientWidth, scroll:el.scrollWidth, font:parseFloat(getComputedStyle(el).fontSize) })),
              background:getComputedStyle(chart.querySelector('svg')).backgroundColor,
              staleOpacity:getComputedStyle(card.querySelector('.indoor-environment')).opacity,
              strokes:[...chart.querySelectorAll('path')].map(el => ({ width:parseFloat(getComputedStyle(el).strokeWidth), dash:getComputedStyle(el).strokeDasharray })) };
          });
          const key = [image,width,height,unit,name].join('-'); measurements.push({ key, ...geometry });
          if (!record) {
            assert(geometry.gap <= 6 && Math.abs(geometry.statusGap) <= 1, 'reading/status/chart whitespace bounded: ' + key + ' ' + JSON.stringify({gap:geometry.gap,statusGap:geometry.statusGap}));
            assert.equal(geometry.overflow, false, 'wrapped readings stay contained');
            assert.equal(geometry.background, 'rgba(0, 0, 0, 0)', 'plot blends into existing panel');
            assert(Number(geometry.staleOpacity) >= .9, 'stale status must not dim chart or labels');
            assert(geometry.labels.every(label => label.width >= label.scroll - 1 && label.font >= 12), 'legible complete labels');
            assert(geometry.summary && geometry.readings.includes('Indoor'), 'current readings and accessible observations retained');
            assert(geometry.strokes.every(stroke => stroke.width <= 1.25), 'restrained non-scaling strokes');
            if (['fresh', 'wrapped'].includes(name)) assert(geometry.strokes.some(stroke => stroke.dash === 'none') && geometry.strokes.some(stroke => stroke.dash !== 'none'), 'solid and dashed series retained');
            const previous = baseline.find(row => row.key === key);
            if (previous) {
              assert(geometry.card.height <= previous.card.height + 1, 'weather card no taller');
              assert(geometry.indoor.height < previous.indoor.height - 3, 'actual indoor footprint reduced');
              if (name === 'fresh') assert(geometry.gap < previous.gap - 2, 'actual apparent whitespace reduced');
            }
          }
          if (unit === 'C' && ['fresh','stale','wrapped'].includes(name)) await page.screenshot({ path:path.join(captureDirectory, 'polish-' + key + '.png') });
        }
      }
      await page.unroute('**/fixtures/*.svg');
    }
  }, portraitPhotos().filter(row => !row.url.includes('broken')), { widgets:{clock:true,weather:true,indoorEnvironment:true,qrcode:true}, environmentControl:{current:structuredClone(current)} });
  fs.writeFileSync(path.join(captureDirectory, 'polish-measurements.json'), JSON.stringify(measurements, null, 2));
  console.log('PASS: indoor polish paired bright/dark content-edge density, readable stale legends and transparent solid/dashed chart');
}

// Whole-card refresh oracle is independent of the legacy-text absence check.
// The receive/commit oracle is test-only and must never use or overwrite live assets.
// Build it on demand so the regular suite does not require a separate prebuild.
async function runIndoorRefresh(browser) {
  if (process.env.LUMINA_TEST_ONLY_REFRESH !== '1' &&
      (process.env.LUMINA_ORACLE_PROBE || process.env.LUMINA_ORACLE_MUTANT)) {
    throw new Error('Oracle probe and mutant modes require an explicit refresh-only run');
  }
  if (process.env.LUMINA_REFRESH_OLD === '1') {
    if (!process.env.LUMINA_TEST_DIST || process.env.LUMINA_ORACLE_PROBE || process.env.LUMINA_ORACLE_MUTANT)
      throw new Error('Old refresh mode requires LUMINA_TEST_DIST and forbids oracle modes');
    return await runIndoorRefreshInstrumented(browser);
  }
  const { spawnSync } = require("node:child_process");
  const parent = fs.mkdtempSync(path.join("/tmp", "lumina-oracle-"));
  const dist = path.join(parent, "dist");
  const previousDist = process.env.LUMINA_TEST_DIST;
  try {
    const result = spawnSync(process.execPath, [path.join(__dirname, "tools/refresh-oracle-build.mjs")], {
      cwd: __dirname, env: { ...process.env, LUMINA_ORACLE_OUT: dist }, stdio: "inherit"
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Refresh oracle build failed: ${result.status ?? result.signal}`);
    process.env.LUMINA_TEST_DIST = dist;
    return await runIndoorRefreshInstrumented(browser);
  } finally {
    if (previousDist === undefined) delete process.env.LUMINA_TEST_DIST;
    else process.env.LUMINA_TEST_DIST = previousDist;
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

async function runIndoorRefreshInstrumented(browser) {
  const old = process.env.LUMINA_REFRESH_OLD === '1';
  const current = {enabled:true,stale:false,source:'ecowitt-gw1200',
    device:environmentDeviceKey({activeDeviceId:'fixture',devices:[{id:'fixture',adapterId:'ecowitt-local-http',baseUrl:'http://fixture.example.test'}]}),
    observedAt:new Date().toISOString(),indoor:{temperatureC:22,humidityPercent:50,pressureRelativeHpa:1015},units:{temperature:'C'}};
  const measurements=[];
  await withFixture(browser,async({page,fixture})=>{
    let project=body=>body, transition=0;
    await page.evaluate(() => { window.__refreshOracle = {receives:[], commits:[]}; });
    const received = id => expect.poll(() => page.evaluate(id => window.__refreshOracle.receives.find(row => row.id === id), id)).toBeTruthy();
    const committed = id => expect.poll(() => page.evaluate(id => window.__refreshOracle.commits.includes(id), id)).toBe(true);
    const completedTransitions=new Set(), startedTransitions=new Set();
    let holdTransition=null, releaseHeld=null;
    await page.route('**/api/environment',async route=>{
      // Bind at request start, not after fetch: earlier requests must not inherit a later transition.
      const requestTransition=transition, requestProject=project;
      const response=await route.fetch();
      const body={...requestProject(await response.json()),__refreshOracleId:requestTransition};
      startedTransitions.add(requestTransition);
      if(requestTransition===holdTransition) await new Promise(resolve=>{releaseHeld=resolve;});
      await route.fulfill({response,json:body});
      completedTransitions.add(requestTransition);
    });
    const seed=()=>Array.from({length:25},(_,h)=>fixture.sensorHistory.record({environment:{...current,
      observedAt:new Date(Date.parse(current.observedAt)-h*3600000).toISOString(),
      indoor:{temperatureC:22-h/12,humidityPercent:50+h/4}},weather:fixture.weather}));
    seed();
    const transitions=[
      ['fresh',body=>body],
      ['no-delta',body=>({...body,trend:null})],
      ['error',body=>({...body,trend:null,sparkline:{status:'error'}})],
      ['stale',body=>({...body,stale:true,trend:null})],
      ['empty',body=>({...body,trend:null,sparkline:{...body.sparkline,samples:[]}})],
      ['sparse',body=>({...body,sparkline:{...body.sparkline,samples:body.sparkline.samples.slice(-1)}})],
      ['partial',body=>({...body,indoor:{temperatureC:null,humidityPercent:0,pressureRelativeHpa:null},
        sparkline:{...body.sparkline,samples:body.sparkline.samples.map(row=>({...row,temperatureC:null}))}})],
      ['precision',body=>({...body,indoor:{temperatureC:-123.45,humidityPercent:100,pressureRelativeHpa:1085},
        sparkline:{...body.sparkline,samples:body.sparkline.samples.map((row,i)=>({...row,temperatureC:i?-123.45:123.45,humidityPercent:i?0:100}))}})],
      ['provenance',body=>({...body,sparkline:{...body.sparkline,device:'unknown'}})],
      ['location',body=>({...body,sparkline:{...body.sparkline,latitude:13}})],
      ['read-error',()=>({error:'Fixture unavailable'})],
      ['disabled-source',body=>({...body,enabled:false,indoor:null})],
      ['future',body=>({...body,observedAt:new Date(Date.parse(body.observedAt)+3600000).toISOString()})],
      ['missing',body=>({...body,indoor:null,observedAt:null,trend:null})],
      ['returned',body=>body]
    ];
    for(const configuration of (process.env.LUMINA_ORACLE_PROBE === '1' ? [] : [{name:'split-badge',splitPortrait:true,clock:true,qrcode:true},
      ...old?[]:[{name:'single',splitPortrait:false,clock:true,qrcode:false},{name:'optional-off',splitPortrait:true,clock:false,qrcode:false}]])){
      await fixture.dispatch(decodeStatePatchCommand({splitPortrait:configuration.splitPortrait,widgets:{clock:configuration.clock,qrcode:configuration.qrcode}}));
    for(const [width,height] of [[320,568],[375,667],[568,320],[900,600],[1001,740],[1200,700],[1201,700],[1280,720],[1920,1080],[900,1400]]){
      await page.setViewportSize({width,height});
      for(const unit of ['C','F']){
        let reference;
        for(const [name,change] of transitions){
          fixture.environmentControl.current={...current,units:{temperature:unit},observedAt:current.observedAt};
          const requestTransition=++transition;
          const marker=40+requestTransition%40;
          project=body=>{
            const result=change(body);
            return result.indoor && !['partial','precision'].includes(name)
              ? {...result,indoor:{...result.indoor,humidityPercent:marker}} : result;
          };
          // Reset wall time without changing interval deadlines; the real server and UI share the same observation.
          await page.clock.setSystemTime(new Date(current.observedAt));
          await page.clock.fastForward(60000);
          await expect.poll(()=>completedTransitions.has(requestTransition)).toBe(true);
          if (!old) { await received(requestTransition); await committed(requestTransition); }
          await page.clock.runFor(50);
          const expectedStatus={error:'error',stale:'stale',empty:'missing',partial:'humidity',provenance:'unavailable',location:'unavailable',future:'unavailable','read-error':'error','disabled-source':'unavailable',missing:'unavailable'}[name];
          if(!old && expectedStatus) await expect(page.locator('.indoor-sparkline')).toHaveAttribute('aria-label',new RegExp(expectedStatus));
          // The route finishing is not a React commit. Demand a response-specific
          // reading as well as status; the separate oracle marker alone does not prove the environment update.
          // Error retains the preceding reading.
          if(!old && !['read-error','disabled-source','missing'].includes(name)) {
            const humidity=name==='partial'?0:name==='precision'?100:marker;
            await expect(page.locator('.indoor-readings')).toContainText(`${humidity.toFixed(1)}% RH`);
          }
          if(!old && name==='read-error') {
            const previousHumidity=40+(requestTransition-1)%40;
            await expect(page.locator('.indoor-readings')).toContainText(`${previousHumidity.toFixed(1)}% RH`);
          }
          if(!old && ['disabled-source','missing'].includes(name))
            await expect(page.locator('.indoor-readings')).toContainText('Current reading unavailable');
          await expect(page.locator('.forecast-day')).toHaveCount(3);
          const geometry=await page.evaluate(()=>{
            const el=document.querySelector('.weather-widget'),r=el.getBoundingClientRect();
            return {left:r.left,top:r.top,width:r.width,height:r.height,
              chart:el.querySelector('.indoor-sparkline')?.getAttribute('aria-label'),text:el.innerText,
              labels:[...el.querySelectorAll('.indoor-history-status')].map(label=>({text:label.textContent,
                width:label.clientWidth,scroll:label.scrollWidth,height:label.getBoundingClientRect().height})),
              legacy:!!el.querySelector('.indoor-trend'),
              readingsOverflow:(()=>{const reading=el.querySelector('.indoor-readings');return reading?reading.scrollHeight>reading.clientHeight+1||reading.scrollWidth>reading.clientWidth+1:false;})(),
              collisions:(()=>{
                const rows=[...el.querySelectorAll('.weather-temp-row,.weather-condition,.weather-humidity,.weather-city,.indoor-readings,.indoor-history-status,.indoor-sparkline,.forecast-day')]
                  .map(row=>({name:row.className,box:row.getBoundingClientRect()}));
                return rows.flatMap((a,i)=>rows.slice(i+1).filter(b=>Math.min(a.box.right,b.box.right)-Math.max(a.box.left,b.box.left)>1&&Math.min(a.box.bottom,b.box.bottom)-Math.max(a.box.top,b.box.top)>1).map(b=>[a.name,b.name]));
              })()};
          });
          reference??=geometry;
          const delta=Object.fromEntries(['left','top','width','height'].map(key=>[key,geometry[key]-reference[key]]));
          measurements.push({configuration:configuration.name,viewportWidth:width,viewportHeight:height,unit,name,...geometry,delta});
          if(!old){
            assert(Object.values(delta).every(value=>Math.abs(value)<=1),'whole card stable '+JSON.stringify({width,height,unit,name,delta}));
            assert.equal(geometry.legacy,false,'legacy visible delta replaced, independently of geometry');
            assert(geometry.chart,'honest chart state remains when current observation missing');
            assert.equal(geometry.readingsOverflow,false,'current readings do not overlap chart');
            assert.deepEqual(geometry.collisions,[],'contained weather rows never overlap');
            if(expectedStatus)assert(geometry.chart.includes(expectedStatus),'honest '+name+' chart status');
            assert(geometry.labels.every(label=>label.width>=label.scroll-1&&label.height>0),'readable untruncated chart labels '+JSON.stringify(geometry.labels));
            const overlay=await page.evaluate(overlayGeometry);assert.deepEqual(overlay.overflow,[]);assert.deepEqual(overlay.overlaps,[]);
          }
          if(unit==='C'&&['fresh','precision','missing','returned'].includes(name))await page.screenshot({path:path.join(captureDirectory,`refresh-${configuration.name}-${width}x${height}-${name}.png`)});
        }
      }
    }
    }
    if(!old){
      // Two successful replies with identical status must each become visible;
      // then deliver an older request after a newer one and prove it cannot win.
      await page.setViewportSize({width:1280,height:720});
      fixture.environmentControl.current={...current,units:{temperature:'C'}};
      const reading=page.locator('.indoor-readings');
      const pollWith=async humidity=>{
        project=body=>({...body,indoor:{...body.indoor,humidityPercent:humidity}});
        const id=++transition; await page.clock.setSystemTime(new Date(current.observedAt));
        await page.clock.fastForward(60000);
        await expect.poll(()=>completedTransitions.has(id)).toBe(true);
        await received(id); await committed(id);
        await expect(reading).toContainText(`${humidity.toFixed(1)}% RH`);
      };
      await pollWith(61); await pollWith(62);
      project=()=>({error:'Fixture unavailable'});
      const errorId=++transition; await page.clock.fastForward(60000);
      await expect.poll(()=>completedTransitions.has(errorId)).toBe(true);
      await received(errorId); await committed(errorId);
      await expect(reading).toContainText('62.0% RH');
      project=body=>({...body,indoor:{...body.indoor,humidityPercent:31}});
      holdTransition=++transition;
      await page.clock.fastForward(60000);
      await expect.poll(()=>startedTransitions.has(holdTransition)&&!!releaseHeld).toBe(true);
      await pollWith(73);
      releaseHeld();
      await expect.poll(()=>completedTransitions.has(holdTransition)).toBe(true);
      await received(holdTransition);
      assert.equal(await page.evaluate(id => window.__refreshOracle.receives.find(row => row.id === id).rejected, holdTransition), true, 'late response rejected by receive guard');
      await expect(reading).toContainText('73.0% RH');
      holdTransition=null;
      console.log('PASS: exact same-status admission and late older response rejection');
      if (process.env.LUMINA_ORACLE_PROBE === '1') return;
      await page.setViewportSize({width:1280,height:720});
      await page.locator('.weather-temp').click();await page.evaluate(()=>document.documentElement.requestFullscreen());
      await page.mouse.move(0,0);await page.clock.runFor(500);
      // Virtual clocks do not settle the real CSS hover transition.
      await expect.poll(()=>page.locator('.weather-widget').evaluate(el=>getComputedStyle(el).transform)).toBe('none');
      const beforeTransform=await page.locator('.weather-widget').evaluate(el=>getComputedStyle(el).transform);
      const fullBefore=await page.locator('.weather-widget').boundingBox();
      project=body=>({...body,indoor:null,observedAt:null});
      const fullscreenTransition=++transition;await page.clock.fastForward(60000);
      await expect.poll(()=>completedTransitions.has(fullscreenTransition)).toBe(true);
      await received(fullscreenTransition); await committed(fullscreenTransition);
      await expect(page.locator('.indoor-sparkline')).toHaveAttribute('aria-label',/unavailable/);
      await page.clock.runFor(50);
      const fullAfter=await page.locator('.weather-widget').boundingBox();
      const afterTransform=await page.locator('.weather-widget').evaluate(el=>getComputedStyle(el).transform);
      fs.writeFileSync(path.join(captureDirectory,'fullscreen-observation.json'),JSON.stringify({fullBefore,fullAfter,beforeTransform,afterTransform},null,2));
      assert(['x','y','width','height'].every(key=>Math.abs(fullAfter[key]-fullBefore[key])<=1),'fullscreen same-context observation loss '+JSON.stringify({fullBefore,fullAfter,beforeTransform,afterTransform}));
      await page.evaluate(()=>document.exitFullscreen());
      await page.setViewportSize({width:320,height:568});
      const enabled=await page.locator('.weather-widget').boundingBox();
      await fixture.dispatch(decodeStatePatchCommand({widgets:{indoorEnvironment:false}}));
      await expect(page.locator('.indoor-sparkline')).toHaveCount(0);
      assert((await page.locator('.weather-widget').boundingBox()).height<enabled.height-60,'disabled widget reserves no indoor slot');
    }
  },portraitPhotos().filter(row=>!row.url.includes('broken')),{widgets:{clock:true,weather:true,indoorEnvironment:true,qrcode:true},environmentControl:{current:structuredClone(current)}});
  fs.writeFileSync(path.join(captureDirectory,'refresh-measurements.json'),JSON.stringify(measurements,null,2));
  if(old){
    const jumps=measurements.filter(row=>Object.values(row.delta).some(value=>Math.abs(value)>1));
    assert(jumps.length>0,'old negative detects whole-card movement without checking legacy text');
    fs.writeFileSync(path.join(captureDirectory,'old-negative.json'),JSON.stringify({jumpCount:jumps.length,examples:jumps.slice(0,8),legacyPresent:measurements.some(row=>row.legacy)},null,2));
  }
  console.log('PASS: '+(process.env.LUMINA_ORACLE_PROBE === '1' ? 'refresh receive/commit probe' : old?'old negative reproduced independent whole-card movement':'same-context whole weather card refresh invariance and legacy absence'));
}

async function runIndoorSparkline(browser) {
  const current={enabled:true,stale:false,source:'ecowitt-gw1200',
    device:environmentDeviceKey({activeDeviceId:'fixture',devices:[{id:'fixture',adapterId:'ecowitt-local-http',baseUrl:'http://fixture.example.test'}]}),
    observedAt:new Date().toISOString(),indoor:{temperatureC:22,humidityPercent:50,pressureRelativeHpa:1015},units:{temperature:'F'}};
  await withFixture(browser,async({page,fixture})=>{
    const control=fixture.environmentControl,chart=page.locator('.indoor-sparkline'),reading=page.locator('.indoor-environment');
    const requests=[];page.on('request',request=>{const path=new URL(request.url()).pathname;if(path.startsWith('/api/environment'))requests.push(path);});
    const seed=missingTemperature=>{
      for(let h=0;h<=24;h++){
        if(h===12||h===13)continue;
        fixture.sensorHistory.record({environment:{...control.current,device:h===17?'GW1200':current.device,source:current.source,
          observedAt:new Date(Date.parse(current.observedAt)-h*3600000).toISOString(),
          indoor:{temperatureC:missingTemperature||h===8?null:h===24?20:22-h/12,
            humidityPercent:h===5?null:h===24?55:50+h/4}},weather:fixture.weather});
      }
    };
    seed(false);await page.clock.fastForward(60000);
    await expect(chart.locator('path')).toHaveCount(2);
    await expect(chart).toHaveAttribute('aria-label',/temperature observed range 68.0–71.6°F/);
    await expect(chart).toHaveText('');
    await expect(chart).toHaveAttribute('aria-label',/humidity observed range 50.0–55.8%/);
    await expect(chart).toHaveAttribute('aria-label',/partial/);await expect(chart).toHaveAttribute('aria-label',/gaps/);
    await expect(page.locator('.indoor-history-status')).toContainText(/History partial · gaps/);
    await expect(page.locator('.indoor-trend')).toHaveCount(0);
    const temperaturePath=await chart.locator('.temperature path').getAttribute('d');
    assert((temperaturePath.match(/M/g)||[]).length>=2,'per-metric and incompatible/long gaps break segments');
    assert.equal(await chart.locator('.humidity path').evaluate(el=>getComputedStyle(el).strokeDasharray),'4px, 3px');
    assert.equal(await chart.locator('.temperature path').evaluate(el=>getComputedStyle(el).strokeDasharray),'none');
    const measurements=[];
    for(const [width,height] of overlayViewports){
      await page.setViewportSize({width,height});
      const geometry=await page.evaluate(overlayGeometry);
      assert.deepEqual(geometry.overflow,[],'sparkline viewport edges');assert.deepEqual(geometry.overlaps,[],'sparkline overlay noncollision');
      const box=await chart.boundingBox();assert.equal(box.height,28);assert(box.width>=200);
      assert(await chart.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'numeric scales/status fit');
      assert(await chart.locator('svg').evaluate(el=>el.querySelectorAll('*').length<=60),'bounded svg');
      for(const text of geometry.text)assert(text.right<=width+1&&text.bottom<=height+1&&text.top>=-1,'current/delta/forecast retained');
      await page.screenshot({path:path.join(captureDirectory,'sparkline-'+width+'x'+height+'.png')});measurements.push({width,height,box});
    }
    await page.setViewportSize({width:1280,height:720});
    await page.locator('.clock-time').click();
    await page.evaluate(()=>document.documentElement.requestFullscreen());
    assert(await page.evaluate(()=>Boolean(document.fullscreenElement)),'actual headless fullscreen');
    assert.equal((await chart.boundingBox()).height,28);
    assert.deepEqual((await page.evaluate(overlayGeometry)).overflow,[]);
    await page.evaluate(()=>document.exitFullscreen());
    for(const widgets of [{indoorEnvironment:false},{indoorEnvironment:true,weather:false},{weather:true,clock:false,qrcode:false},{clock:true,qrcode:true}]){
      await fixture.dispatch(decodeStatePatchCommand({widgets}));
      await expect(chart).toHaveCount(widgets.indoorEnvironment===false||widgets.weather===false?0:1);
    }
    control.current.units.temperature='C';await page.clock.fastForward(60000);
    await expect(chart).toHaveAttribute('aria-label',/temperature observed range 20.0–22.0°C/);
    control.current.stale=true;await page.clock.fastForward(60000);await expect(chart).toHaveAttribute('aria-label',/stale refresh/);
    await expect(chart.locator('path')).toHaveCount(2); // Only the already-proven, still-age-valid plot is retained.
    await expect(reading).toContainText('22.0°C');
    control.current.stale=false;control.current.device=environmentDeviceKey({activeDeviceId:'other',devices:[{id:'other',adapterId:'ecowitt-local-http',baseUrl:'http://other.example.test'}]});
    await page.clock.fastForward(60000);await expect(chart.locator('path')).toHaveCount(0);
    control.current.device=current.device;await page.clock.fastForward(60000);await expect(chart.locator('path')).toHaveCount(2);
    fixture.weather.location.lat=13;await page.clock.fastForward(60000);
    await expect(chart).toHaveAttribute('aria-label',/history unavailable/);await expect(page.locator('.indoor-history-status')).toHaveText('History unavailable');await expect(chart.locator('path')).toHaveCount(0);
    fixture.weather.location.lat=12;seed(true);await page.clock.fastForward(60000);
    await expect(chart.locator('.temperature path')).toHaveCount(0);await expect(chart.locator('.humidity path')).toHaveCount(1);
    await expect(chart).toHaveAttribute('aria-label',/temperature/);await expect(page.locator('.indoor-trend')).toHaveCount(0);
    seed(false);control.fail=true;await page.clock.fastForward(60000);
    await expect(chart).toHaveAttribute('aria-label',/error refresh/);await expect(page.locator('.indoor-history-status')).toContainText(/History: .*old.*error/);await expect(chart.locator('.humidity path')).toHaveCount(1);
    await expect(chart.locator('.temperature path')).toHaveCount(0); // Previously absent metric is not fabricated on a failed refresh.
    await expect(reading).toContainText('22.0°C');
    // Test retained and longer unavailable cues with user-enlarged text at the narrow viewport.
    await page.setViewportSize({width:320,height:568});
    const enlarged = await page.addStyleTag({content:'.indoor-history-status { font-size: 24px !important; }'});
    const status = page.locator('.indoor-history-status');
    assert(await status.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), 'enlarged retained status remains fully visible');
    assert(await status.evaluate(el => el.getBoundingClientRect().bottom <= el.nextElementSibling.getBoundingClientRect().top + 1), 'enlarged status does not overlap plot');
    await status.evaluate(el => { el.textContent = 'History: 10m old · unavailable'; });
    assert(await status.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 && el.getBoundingClientRect().bottom <= el.nextElementSibling.getBoundingClientRect().top + 1), 'longer enlarged cue stays visible without overlap');
    await enlarged.evaluate(el => el.remove());
    await page.setViewportSize({width:1280,height:720});
    control.fail=false;await page.clock.fastForward(60000);await expect(chart.locator('path')).toHaveCount(2);
    await page.clock.fastForward(120001);await expect(chart).toHaveAttribute('aria-label',/history stale/);await expect(chart.locator('path')).toHaveCount(0);
    assert(requests.every(path=>path==='/api/environment'),'no new history request/poll owner');
    fs.writeFileSync(path.join(captureDirectory,'sparkline-layout.json'),JSON.stringify({measurements,fullscreen:true,svgBound60:true,sharedExistingPoll:true,environmentRequests:requests.length},null,2));
  },portraitPhotos().filter(row=>!row.url.includes('broken')),{widgets:{clock:true,weather:true,indoorEnvironment:true,qrcode:true},environmentControl:{current:structuredClone(current)}});
  console.log('PASS: indoor two-scale sparkline elapsed gaps/legend/units,58px geometry/fullscreen/split/widgets, source/location/error/stale-clock recovery on existing poll');
}

async function runDeckSelectionAndFailure(browser, probe=process.env.LUMINA_DECK_PROBE??'selection') {
  await withFixture(browser, async ({page,fixture}) => {
    if(probe==='failure'){
      const failed=photo('broken','portrait');fixture.collections.Fixture.push(failed);
      fixture.state.photosList=[...fixture.state.photosList,failed];fixture.state.splitPortrait=false;fixture.saveLegacy();fixture.broadcastStateSync();
    }
    const remote=await page.context().newPage(),writes=[];let heldPreview;
    remote.on('request',r=>{if(r.method()==='PATCH'&&new URL(r.url()).pathname==='/api/photos')writes.push(r.postData());});
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const deck=remote.locator('.image-feeds-rating'),preview=deck.locator('.image-feeds-rating-preview');
      await expect(preview).toContainText('p1');
      if(probe!=='failure'){
        await deck.getByRole('button',{name:'Next',exact:true}).click();await expect(preview).toContainText('p2');
        fixture.state.photosList=[photo('inserted','portrait'),...fixture.state.photosList];fixture.broadcastStateSync();
        await expect(preview).toContainText('p2');
        fixture.state.photosList=fixture.state.photosList.filter(p=>p.url!=='/fixtures/inserted.svg');fixture.broadcastStateSync();
        await expect(preview).toContainText('p2');
        fixture.state.photosList=fixture.state.photosList.filter(p=>p.url!=='/fixtures/p2.svg');fixture.broadcastStateSync();
        await expect(preview).toContainText('p3');
        fixture.state.photosList=[];fixture.broadcastStateSync();await expect(deck).toContainText('No photos in active pool');
        fixture.state.photosList=[photo('restored','portrait')];fixture.broadcastStateSync();await expect(preview).toContainText('restored');
      } else {
        for(let i=0;i<3;i++)await deck.getByRole('button',{name:'Next',exact:true}).click();
        await expect(preview).toContainText('Preview Unavailable');await remote.clock.runFor(100);
        assert.deepEqual(writes,[],'failed independent preview never writes isBroken/rating');
        assert.equal(fixture.readPersisted().feeds.Fixture.find(p=>p.url==='/fixtures/broken.svg').isBroken,undefined);
        await remote.setViewportSize({width:320,height:850});
        for(const name of ['Retry preview','Skip preview']){const box=await deck.getByRole('button',{name,exact:true}).boundingBox();assert(box.width>=44&&box.height>=44);}
        await deck.screenshot({path:path.join(captureDirectory,'deck-preview-failed-320.png')});
        const primary=fixture.state.activePhoto.url;
        await remote.route('**/fixtures/broken.svg',route=>{heldPreview=route;});
        await deck.getByRole('button',{name:'Retry preview',exact:true}).press('Enter');await expect.poll(()=>Boolean(heldPreview)).toBe(true);
        await deck.getByRole('button',{name:'Next',exact:true}).click();await expect(preview).toContainText('p1');
        await heldPreview.fulfill({status:404});heldPreview=null;await expect(preview).toContainText('p1');assert.equal(fixture.state.activePhoto.url,primary);
        await remote.unroute('**/fixtures/broken.svg');await deck.getByRole('button',{name:'Previous',exact:true}).click();await expect(preview).toContainText('Preview Unavailable');
        await deck.getByRole('button',{name:'Skip preview',exact:true}).press('Enter');await expect(preview).toContainText('p1');assert.deepEqual(writes,[]);
        await deck.getByRole('button',{name:'Previous',exact:true}).click();await expect(preview).toContainText('Preview Unavailable');
        const editor=deck.getByRole('region',{name:'Single-image curation',exact:true}),score=editor.getByLabel('Saved score',{exact:true});
        if(!await editor.locator('details').first().evaluate(e=>e.open))await editor.locator('summary').first().press('Enter');await expect(score).toBeEnabled();
        await score.selectOption('1');fixture.persistence.fail=true;await editor.getByRole('button',{name:'Save curation',exact:true}).click();
        await expect(editor.getByRole('status')).toHaveText('Curation not confirmed');await expect(preview).toContainText('Preview Unavailable');assert.equal(fixture.readPersisted().feeds.Fixture.at(-1).rating,10);
        await remote.route('**/fixtures/broken.svg',route=>route.fulfill({status:200,contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960"><rect width="640" height="960" fill="#345"/></svg>'}));
        await deck.getByRole('button',{name:'Retry preview',exact:true}).click();await expect(preview).toContainText('brokenby');await expect(deck.getByRole('switch',{name:'Allow Side-by-Side Pairing (Rating Deck)',exact:true})).toBeVisible();
        await remote.unroute('**/fixtures/broken.svg');
        fixture.persistence.fail=false;await editor.getByRole('button',{name:'Save curation',exact:true}).click();
        await expect.poll(()=>fixture.readPersisted().feeds.Fixture.at(-1).rating).toBe(1);
        await expect(preview).toContainText(fixture.state.photosList.at(-1).title);
        assert.equal(fixture.readPersisted().feeds.Fixture.at(-1).rating,1);assert.equal(fixture.readReconstructed().Fixture.at(-1).isBroken,undefined);assert.deepEqual(writes,[]);

      }
      await remote.screenshot({path:path.join(captureDirectory,'deck-selection-failure.png'),fullPage:true});
    } finally {
      fs.writeFileSync(path.join(captureDirectory,'deck-'+probe+'-observation.json'),JSON.stringify({genericWrites:writes.map(body=>JSON.parse(body)),
        fixtureDisk:fixture.readPersisted().feeds.Fixture.map(({url,rating,isBroken})=>({url,rating,isBroken})),
        runtimeUrls:fixture.state.photosList.map(p=>p.url)},null,2));
      if(heldPreview)await heldPreview.abort().catch(()=>{});await remote.close();
    }
  },portraitPhotos().filter(row=>!row.url.includes('broken')));
  console.log('PASS: Rating Deck preserves URL on unrelated list changes and preview failure is read-only');
}

async function runDeckCompactHierarchy(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(), baseline=process.env.LUMINA_DECK_COMPACT_BASELINE==='1';
    try {
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const deck=remote.locator('.image-feeds-rating'), editor=deck.getByRole('region',{name:'Single-image curation',exact:true});
      await expect(editor.getByRole('status')).toHaveText('Curation saved locally');
      await editor.locator('summary').first().press('Enter');await expect(editor.getByLabel('Saved score')).toBeEnabled();
      const metrics={};
      for(const width of [320,375,1280]) {
        await remote.setViewportSize({width,height:900});
        metrics[width]=await editor.evaluate(el=>({height:el.getBoundingClientRect().height,width:el.clientWidth,scroll:el.scrollWidth}));
        assert(metrics[width].scroll<=metrics[width].width+1);
        await editor.screenshot({path:path.join(captureDirectory,`compact-editor-${baseline?'old':'new'}-${width}.png`)});
      }
      fs.writeFileSync(path.join(captureDirectory,`compact-metrics-${baseline?'old':'new'}.json`),JSON.stringify(metrics,null,2));
      if(baseline)return;
      await expect(editor.getByText('Score 1 bans playback',{exact:false})).toBeVisible();
      await expect(editor.getByText('Saving updates all local copies with this URL.',{exact:false})).toBeVisible();
      const help=editor.getByText(/Save details/);await help.focus();await remote.keyboard.press('Enter');
      await expect(editor.getByText('Up to 16 session drafts survive',{exact:false})).toBeVisible();
      await expect(editor.getByRole('list',{name:'Saved curation occurrences'})).toBeVisible();await remote.keyboard.press('Enter');
      for(const label of ['Saved score','Permanent membership'])await expect(editor.getByLabel(label,{exact:true})).toBeVisible();
      await editor.getByLabel('Saved score',{exact:true}).selectOption('8');await editor.getByRole('button',{name:'Save curation'}).click();
      await expect(editor.getByRole('status')).toHaveText('Curation saved locally');assert.equal(fixture.readPersisted().feeds.Fixture[0].rating,8);
      await remote.setViewportSize({width:320,height:900});await remote.addStyleTag({content:'html{font-size:200% !important}'});
      for(const target of await editor.locator('select,button,summary').all()) {
        if(!await target.isVisible())continue;await target.scrollIntoViewIfNeeded();const box=await target.boundingBox();assert(box.width>=44&&box.height>=44&&box.x>=0&&box.x+box.width<=320);
      }
      assert(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth+1));await editor.screenshot({path:path.join(captureDirectory,'compact-editor-new-200.png')});
    } finally {await remote.close();}
  });
  console.log('PASS: compact deck hierarchy, disclosure, selected-photo save and responsive controls');
}

async function runDuplicateCuration(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const first=fixture.collections.Fixture[0], url=first.url;
    fixture.collections.Fixture.push({...first,title:'Same URL, second row',rating:3,custom:{keep:'second'}});
    fixture.collections.Other=[{...first,title:'Same URL, other pool',rating:4,custom:{keep:'other'}}];
    const saved={feeds:structuredClone(fixture.collections),settings:{keep:['fixture']},privatePhotoComments:{entries:{other:'private'}}};
    fixture.writePersistedFixture(saved);
    const remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const editor=remote.locator('.image-feeds-rating').getByRole('region',{name:'Single-image curation',exact:true});
      await expect(editor.getByRole('status')).toHaveText('Curation saved locally');
      await editor.locator('summary').first().press('Enter');
      const score=editor.getByLabel('Saved score',{exact:true});
      await expect(score).toHaveValue('unchanged');
      await editor.getByText(/Saving updates all local copies with this URL/).waitFor();
      await score.selectOption('6');
      fixture.persistence.afterRename=true;
      await editor.getByRole('button',{name:'Save curation',exact:true}).click();
      await expect(editor.getByRole('status')).toHaveText('Curation not confirmed');
      await expect(score).toBeDisabled();
      const disk=fixture.readPersisted();
      const expected=structuredClone(saved);
      for(const rows of Object.values(expected.feeds)) for(const row of rows) if(row.url===url) row.rating=6;
      assert.deepEqual(disk,expected,'only the requested fields change in the saved file');
      assert.equal(fixture.collections.Fixture[0].rating,10,'uncertain rename has not yet published runtime');
      fixture.persistence.fail=true; // Identical retry must reconcile without another rename.
      await editor.getByRole('button',{name:'Save curation',exact:true}).click();
      await expect(editor.getByRole('status')).toHaveText('Curation saved locally');
      assert.equal(fixture.collections.Fixture.at(-1).rating,6);
      assert.equal(fixture.collections.Other[0].rating,6);
      const reloaded=fixture.readReconstructed();
      assert.deepEqual(reloaded.Fixture.filter(row=>row.url===url).map(row=>row.rating),[6,6]);
      assert.equal(reloaded.Other[0].rating,6);
      assert.deepEqual(fixture.readPersisted(),expected);
      fixture.persistence.fail=false;
      await score.selectOption('1');
      await editor.getByRole('button',{name:'Save curation',exact:true}).click();
      await expect.poll(()=>fixture.state.activePhoto?.url).not.toBe(url);
      for(const rows of Object.values(expected.feeds)) for(const row of rows) if(row.url===url) row.rating=1;
      assert.deepEqual(fixture.readPersisted(),expected,'ban preserves the same durable metadata and all occurrences');
    } finally {fixture.persistence.fail=false;await remote.close();}
  });
  console.log('PASS: duplicate URL curation through editor, file and uncertain-rename reconciliation');
}

async function runOccurrenceEditor(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const first=fixture.collections.Fixture[0], url=first.url;
    fixture.collections.Fixture.push({...first,title:'Other copy',rating:3});
    const saved={feeds:structuredClone(fixture.collections),settings:{preserved:true},privatePhotoComments:{entries:{keep:'private'}}};
    fixture.writePersistedFixture(saved);
    const remote=await page.context().newPage();
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      const editor=remote.locator('.image-feeds-rating').getByRole('region',{name:'Single-image curation',exact:true});
      await expect(editor.getByRole('status')).toHaveText('Curation saved locally');
      await editor.getByText('Edit one observed local row',{exact:true}).click();
      const row=editor.getByLabel('Select observed row'), score=editor.getByLabel('Row score');
      await remote.route('**/api/admin/photo-occurrence?*',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({url,editable:true,count:1,reason:'',occurrences:[{pool:'Fixture',index:0,expected:'bad'}]})}));
      await editor.getByRole('button',{name:'Load / review individual rows'}).click();
      await expect(editor.getByText('Invalid occurrence response.')).toBeVisible();await expect(row).toBeDisabled();
      await remote.unroute('**/api/admin/photo-occurrence?*');
      await editor.getByRole('button',{name:'Load / review individual rows'}).click();
      await expect(row).toBeEnabled(); await row.selectOption('1'); await score.selectOption('7');
      await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await editor.getByText('Edit one observed local row',{exact:true}).click();
      await expect(row).toHaveValue('1');await expect(score).toHaveValue('7');
      await editor.getByRole('button',{name:'Save this row'}).click();
      await expect.poll(()=>fixture.readPersisted().feeds.Fixture.at(-1).rating).toBe(7);
      assert.equal(fixture.readPersisted().feeds.Fixture[0].rating,10);
      assert.deepEqual(fixture.readPersisted().privatePhotoComments,saved.privatePhotoComments);
      const view=await (await remote.request.get(fixture.url+'/api/admin/photo-occurrence?url='+encodeURIComponent(url))).json();
      const selected=view.occurrences[1], before=fixture.readPersisted();
      fixture.curationExternal.push({...first});
      const mixed=await remote.request.patch(fixture.url+'/api/admin/photo-occurrence',{data:{url,pool:selected.pool,index:selected.index,expected:selected.expected,savedExpected:selected.savedExpected,patch:{rating:2}}});
      assert.equal(mixed.status(),409);assert.deepEqual(fixture.readPersisted(),before);fixture.curationExternal.length=0;
      const changed=structuredClone(before);changed.feeds.Fixture.reverse();fixture.writePersistedFixture(changed);
      const stale=await remote.request.patch(fixture.url+'/api/admin/photo-occurrence',{data:{url,pool:selected.pool,index:selected.index,expected:selected.expected,savedExpected:selected.savedExpected,patch:{rating:2}}});
      assert.equal(stale.status(),409);assert.deepEqual(fixture.readPersisted(),changed);fixture.writePersistedFixture(before);
      await editor.getByRole('button',{name:'Load / review individual rows'}).click();
      await expect(row).toBeEnabled(); await row.selectOption('1'); await score.selectOption('8');
      await remote.route('**/api/admin/photo-occurrence',async route=>{
        if(route.request().method()!=='PATCH')return route.continue();
        await route.fetch(); await route.fulfill({status:503,body:'unconfirmed'});
      });
      await editor.getByRole('button',{name:'Save this row'}).click();
      await expect(editor.getByText(/Save not confirmed/)).toBeVisible();
      await expect(score).toBeDisabled(); assert.equal(fixture.readPersisted().feeds.Fixture.at(-1).rating,8);
      await remote.unroute('**/api/admin/photo-occurrence');
      await editor.getByRole('button',{name:'Load / review individual rows'}).click();
      await expect(editor.getByText(/draft is retained/)).toBeVisible();
      await editor.getByRole('button',{name:'Discard row draft'}).click(); await expect(row).toBeDisabled();
      await editor.getByRole('button',{name:'Load / review individual rows'}).click(); await expect(row).toBeEnabled();
    } finally {await remote.close();}
  });
  console.log('PASS: observed-row editor preserves unrelated rows and handles a lost response');
}

async function runRatingDeckCuration(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(),generic=[];
    let release,held;
    const deck=remote.locator('.image-feeds-rating'),editor=deck.getByRole('region',{name:'Single-image curation',exact:true});
    const score=editor.getByLabel('Saved score',{exact:true}),member=editor.getByLabel('Permanent membership',{exact:true});
    const expand=async()=>{if(!await editor.locator('details').first().evaluate(e=>e.open))await editor.locator('summary').first().press('Enter');await expect(score).toBeEnabled();};
    const save=()=>editor.getByRole('button',{name:'Save curation',exact:true}).click();
    const done=()=>expect(editor.getByRole('status')).toHaveText('Curation saved locally');
    const otherSave=async(url,rating)=>{
      const observed=await(await remote.request.get(fixture.url+'/api/admin/photo-curation?url='+encodeURIComponent(url))).json();
      const response=await remote.request.patch(fixture.url+'/api/admin/photo-curation',{data:{url,capability:'curated-fields-v1',expected:observed.expected,patch:{rating}}});
      assert.equal(response.status(),200);
    };
    remote.on('request',r=>{if(r.method()==='PATCH'&&new URL(r.url()).pathname==='/api/photos')generic.push(JSON.parse(r.postData()));});
    try {
      const first=fixture.collections.Fixture[0],second=fixture.collections.Fixture[1];
      fixture.commentStore.write(first,'Fixture retained private note','');
      const actualState = await (await remote.request.get(fixture.url + '/api/state')).json();
      assert.equal(actualState.photosList.length, 3);
      assert.equal(Object.hasOwn(actualState.photosList[0], 'id'), false);
      assert.equal(Object.hasOwn(actualState.photosList[0], 'queryKeyword'), false);
      await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await expect.poll(() => remote.evaluate(() => Array.isArray(window.__state?.photosList)
        && window.__state.photosList.length === 3
        && !Object.hasOwn(window.__state.photosList[0], 'id')
        && !Object.hasOwn(window.__state.photosList[0], 'queryKeyword'))).toBe(true);
      await done();await expand();await score.selectOption('8');await member.selectOption('false');await save();await done();
      assert.equal(fixture.readPersisted().feeds.Fixture[0].rating,8);assert.equal(fixture.readReconstructed().Fixture[0].loved,false);
      assert.equal(fixture.commentStore.read(first).comment,'Fixture retained private note');
      await expand();await score.selectOption('7');
      await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
      await expect(remote.getByRole('region',{name:'Single-image curation',exact:true})).toHaveCount(0);
      await expect(remote.getByRole('group',{name:/^Photo rating/})).toBeVisible();
      await expect(remote.getByRole('group',{name:/^Photo rating/}).getByText('8 / 10',{exact:true})).toBeVisible();
      await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
      await remote.getByRole('button',{name:'Gallery',exact:true}).click();await expect(editor).toHaveCount(0);
      const gallery=remote.locator('.permanent-gallery');await gallery.getByLabel('Library').selectOption('local:Fixture');
      await gallery.getByRole('button',{name:'Open '+first.title,exact:true}).click();
      const ge=remote.getByRole('dialog').getByRole('region',{name:'Single-image curation',exact:true});
      if(!await ge.locator('details').first().evaluate(e=>e.open))await ge.locator('summary').first().press('Enter');
      await expect(ge.getByLabel('Saved score',{exact:true})).toHaveValue('7');await ge.getByLabel('Saved score',{exact:true}).selectOption('6');
      await remote.keyboard.press('Escape');await remote.getByRole('button',{name:'Gallery',exact:true}).click();
      await expand();await expect(score).toHaveValue('6');
      await otherSave(first.url,5);await expect(editor.getByRole('status')).toContainText('conflict');await expect(score).toHaveValue('6');await expect(score).toBeDisabled();
      await editor.getByRole('button',{name:'Keep curation draft against latest',exact:true}).click();await save();await done();
      fixture.persistence.fail=true;await expand();await score.selectOption('4');await save();await expect(editor.getByRole('status')).toHaveText('Curation not confirmed');
      assert.equal(fixture.readPersisted().feeds.Fixture[0].rating,6);assert.equal(await deck.getByText('Legacy external controls · best effort',{exact:true}).count(),0);
      fixture.persistence.fail=false;await save();await done();
      let lose=true;await remote.route('**/api/admin/photo-curation',async route=>{
        if(route.request().method()!=='PATCH'||!lose)return route.continue();lose=false;await route.fetch();return route.fulfill({status:503,contentType:'application/json',body:'{"error":"Fixture lost deck ack"}'});
      });
      await expand();await score.selectOption('8');await save();await expect(editor.getByRole('status')).toHaveText('Curation not confirmed');
      assert.equal(fixture.readPersisted().feeds.Fixture[0].rating,8);await expect(score).toBeDisabled();await expect(member).toBeDisabled();await expect(editor.getByText(/Fields are locked/)).toBeVisible();
      fixture.persistence.fail=true;await save();await done();fixture.persistence.fail=false;await remote.unroute('**/api/admin/photo-curation');
      // A failed acknowledgement must also permit deliberate reload and reconciliation.
      await remote.route('**/api/admin/photo-curation',route=>route.request().method()==='PATCH'?route.fulfill({status:503,body:'unconfirmed'}):route.continue());
      await expand();await score.selectOption('4');await save();await expect(editor.getByRole('status')).toHaveText('Curation not confirmed');await expect(score).toBeDisabled();
      await editor.getByRole('button',{name:'Reload saved curation',exact:true}).click();
      await expect(editor.getByText('Observed after an unconfirmed save:',{exact:true})).toBeVisible();await expect(score).toBeDisabled();
      await editor.getByRole('button',{name:'Keep curation draft against latest',exact:true}).click();await expect(score).toBeEnabled();await expect(score).toHaveValue('4');
      await remote.unroute('**/api/admin/photo-curation');await save();await done();assert.equal(fixture.readPersisted().feeds.Fixture[0].rating,4);
      await remote.route('**/api/admin/photo-curation',async route=>{
        if(route.request().method()!=='PATCH')return route.continue();const response=await route.fetch();await new Promise(resolve=>{release=resolve;});await route.fulfill({response});
      });
      await expand();await score.selectOption('9');await save();await expect.poll(()=>typeof release).toBe('function');
      await deck.getByRole('button',{name:'Next',exact:true}).click();await expect(deck.locator('.direct-curation-context')).toContainText(second.title);await expand();await score.selectOption('3');
      await otherSave(first.url,7);release();release=null;
      await expect(score).toHaveValue('3');await expect(editor.getByRole('status')).toHaveText('Unsaved curation');await expect(deck.locator('.direct-curation-context')).toContainText(second.title);
      await remote.unroute('**/api/admin/photo-curation');await deck.getByRole('button',{name:'Previous',exact:true}).click();
      await expect(editor.getByRole('status')).toContainText('conflict');await editor.getByRole('button',{name:'Use latest curation',exact:true}).click();await expand();await expect(score).toHaveValue('7');
      await remote.route('**/api/admin/photo-curation?*',route=>new URL(route.request().url()).searchParams.get('url')===second.url?(held=route):route.continue());
      await deck.getByRole('button',{name:'Next',exact:true}).click();await expect.poll(()=>Boolean(held)).toBe(true);await expect(score).toBeDisabled();
      await deck.getByRole('button',{name:'Next',exact:true}).click();await expand();const third=fixture.collections.Fixture[2];
      await held.continue();held=null;await expect(deck.locator('.direct-curation-context')).toContainText(third.title);await expect(score).toHaveValue('10');await remote.unroute('**/api/admin/photo-curation?*');
      await remote.route('**/api/admin/photo-curation?*',route=>route.fulfill({status:200,contentType:'application/json',body:'{"editable":true}'}));
      await editor.getByRole('button',{name:'Reload saved curation',exact:true}).click();await expect(editor.getByRole('status')).toHaveText('Curation not confirmed');await expect(score).toBeDisabled();await expect(deck.getByText('Legacy external controls · best effort',{exact:true})).toHaveCount(0);
      await remote.unroute('**/api/admin/photo-curation?*');await editor.getByRole('button',{name:'Retry loading curation',exact:true}).click();await expand();
      fixture.curationExternal.push({...third});await editor.getByRole('button',{name:'Reload saved curation',exact:true}).click();await expect(score).toBeDisabled();await expect(editor.getByRole('status')).toContainText('Mixed local/external');await expect(deck.getByText('Legacy external controls · best effort',{exact:true})).toHaveCount(0);fixture.curationExternal.length=0;
      await editor.getByRole('button',{name:'Reload saved curation',exact:true}).click();await expand();
      // Independent preview actions remain their existing, separately scoped paths.
      await deck.getByRole('button',{name:'Cast to TV',exact:false}).click();await expect.poll(()=>fixture.state.activePhoto.url).toBe(third.url);await expect(deck.locator('.direct-curation-context')).toContainText(third.title);
      const crop=deck.locator('input[type="range"]');await crop.fill('65');await crop.dispatchEvent('input');await remote.clock.runFor(40);await expect.poll(()=>fixture.collections.Fixture[2].cropPercent).toBe(65);
      const pairing=deck.getByRole('switch',{name:'Allow Side-by-Side Pairing (Rating Deck)',exact:true});await pairing.click();await expect.poll(()=>fixture.collections.Fixture[2].preventPairing).toBe(true);
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:900});assert(await deck.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        for(const target of await editor.locator('select,button,summary').all()){const box=await target.boundingBox();assert(box.width>=44&&box.height>=44);}
        for(const name of ['Previous','Next','Cast to TV']){const target=deck.getByRole('button',{name,exact:name!=='Cast to TV'});const box=await target.boundingBox();assert(box.width>=44&&box.height>=44);}
        await deck.screenshot({path:path.join(captureDirectory,'deck-curation-'+width+'.png')});
      }
      assert(generic.every(p=>!Object.hasOwn(p,'rating')&&!Object.hasOwn(p,'loved')&&!Object.hasOwn(p,'isBroken')),'supported local editing never uses generic human-field writes');
      const external={...photo('external-deck'),title:'External deck fixture',rating:6,loved:false};
      fixture.curationExternal.push(external);fixture.state.photosList=[external];fixture.state.splitPortrait=false;fixture.broadcastStateSync();
      await expect(deck.locator('.direct-curation-context')).toContainText(external.title);
      const legacy=deck.getByText('Legacy external controls · best effort',{exact:true});await expect(legacy).toBeVisible();await legacy.press('Enter');
      await deck.getByRole('button',{name:'Set rating 5 for '+external.title,exact:true}).click();await expect(legacy.locator('..').getByRole('status')).toContainText('persistence not confirmed');
      await expect.poll(()=>generic.some(p=>p.url===external.url&&p.rating===5)).toBe(true);await expect(editor.getByRole('status').first()).not.toHaveText('Curation saved locally');
    } finally {
      release?.();if(held)await held.continue().catch(()=>{});await remote.close();
    }
  },portraitPhotos().filter(p=>!p.url.includes('broken')).map(p=>({...p,loved:true,cropPercent:17,id:'fixture-id',queryKeyword:'fixture-query'})),{actualStateRoute:true});
  console.log('PASS: Rating Deck shared conditional drafts/disk/reconstruction, conflict/held-ack/read isolation, capability boundaries and preview controls');
}

async function runDirectQuickRating(browser) {
  await withFixture(browser,async({page,fixture})=>{
    const remote=await page.context().newPage(),uiCurationReads=[],patches=[];
    remote.on('request',r=>{const url=new URL(r.url());if(url.pathname==='/api/admin/photo-curation')uiCurationReads.push(r.method());if(url.pathname==='/api/photos'&&r.method()==='PATCH')patches.push(r.postDataJSON());});
    const rating=remote.getByRole('group',{name:/^Photo rating/});
    const observed=async url=>(await remote.request.get(fixture.url+'/api/admin/photo-curation?url='+encodeURIComponent(url))).json();
    const action=async(url,patch,click)=>{
      const response=remote.waitForResponse(r=>new URL(r.url()).pathname==='/api/photos'&&r.request().method()==='PATCH'
        &&r.request().postDataJSON().url===url&&Object.entries(patch).every(([k,v])=>r.request().postDataJSON()[k]===v));
      await click();assert.equal((await response).status(),200);
      await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(p=>p.url===url)).toMatchObject(patch);
      assert(Object.entries(patch).every(([k,v])=>fixture.readReconstructed().Fixture.find(p=>p.url===url)[k]===v));
    };
    try {
      await remote.goto(fixture.url+'/?mode=remote');
      await expect(rating).toBeVisible();await expect(rating.getByRole('button',{name:/^Set rating /})).toHaveCount(10);
      await expect(remote.getByRole('region',{name:'Single-image curation',exact:true})).toHaveCount(0);
      await expect(remote.getByText('Edit score / permanent membership',{exact:true})).toHaveCount(0);
      await expect(remote.getByText('Legacy external controls · best effort',{exact:true})).toHaveCount(0);
      const left=fixture.state.activePhoto.url,right=fixture.state.activeSecondPhoto.url,untouched=fixture.collections.Fixture.find(p=>p.url!==left&&p.url!==right).url;
      await expect(rating).toHaveAccessibleName('Photo rating (Left Photo)');
      await action(left,{rating:8},()=>rating.getByRole('button',{name:/^Set rating 8 for /}).click());
      assert.equal((await observed(left)).occurrences[0].savedScore,8);assert.equal(fixture.readPersisted().feeds.Fixture.find(p=>p.url===right).rating,'7');
      await remote.getByRole('button',{name:'Select right photo',exact:true}).press('Enter');await expect(rating).toHaveAccessibleName('Photo rating (Right Photo)');
      await expect(rating.getByText('Legacy rating: 7',{exact:true})).toBeVisible();
      await action(right,{rating:6},()=>rating.getByRole('button',{name:/^Set rating 6 for /}).press('Space'));
      assert.equal((await observed(right)).occurrences[0].savedScore,6);
      const membership=remote.getByRole('switch',{name:/^Permanent collection/});await expect(membership).toHaveAttribute('aria-checked','false');
      await action(right,{loved:true},()=>membership.press('Space'));await expect(membership).toHaveAttribute('aria-checked','true');
      assert.equal((await observed(right)).occurrences[0].membership,'true');assert.equal(fixture.readPersisted().feeds.Fixture.find(p=>p.url===left).loved,false);
      await action(right,{rating:null},()=>rating.getByRole('button',{name:'Reset to unrated',exact:true}).press('Enter'));
      await expect(rating.getByText('Unrated',{exact:true})).toBeVisible();assert.equal((await observed(right)).occurrences[0].scoreState,'unrated');
      assert.equal(fixture.readPersisted().feeds.Fixture.find(p=>p.url===untouched).rating,'7','no migration of untouched legacy scores');
      for(const width of [320,375,1280]){
        await remote.setViewportSize({width,height:900});const card=remote.locator('.remote-card').first();assert(await card.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        for(const target of [...await rating.locator('button').all(),membership]){const box=await target.boundingBox();assert(box.width>=44&&box.height>=44);}
        await card.screenshot({path:path.join(captureDirectory,'quick-rating-'+width+'.png')});
      }
      await openComment(remote);await remote.getByRole('textbox',{name:'Private photo comment',exact:true}).fill('Fixture quick note');
      await remote.getByRole('button',{name:'Save comment',exact:true}).click();await expect(remote.getByRole('region',{name:'Private photo comment',exact:true}).getByRole('status')).toHaveText('Comment saved');
      assert.equal(fixture.commentStore.read({url:right}).comment,'Fixture quick note');
      await remote.getByRole('button',{name:'Select left photo',exact:true}).press('Space');
      const crop=remote.locator('input[type="range"]').first();await crop.fill('65');await crop.dispatchEvent('input');await remote.clock.runFor(40);
      await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(p=>p.url===left).cropPercent).toBe(65);
      const pairing=remote.getByRole('switch',{name:/^Allow Side-by-Side Pairing/});
      await pairing.click();await expect.poll(()=>fixture.readPersisted().feeds.Fixture.find(p=>p.url===left).preventPairing).toBe(true);assert.equal(fixture.state.activePhoto.url,left);
      await action(left,{rating:1},()=>rating.getByRole('button',{name:/^Set rating 1 for /}).press('Enter'));
      await expect.poll(()=>fixture.state.photosList.some(p=>p.url===left)).toBe(false);
      assert.equal(fixture.commentStore.read({url:right}).comment,'Fixture quick note');assert.deepEqual(uiCurationReads,[],'Direct has no ownership/capability gate or escape menu');
      fs.writeFileSync(path.join(captureDirectory,'quick-rating.json'),JSON.stringify({patches,immediatelyVisible:true,legacyAndOrdinaryInputs:true,untouchedLegacyNotMigrated:true,selectedSideOnly:true,actualDiskHttpAndReconstruction:true,membershipKeyboard:true,commentsCropPairingAndBanPreserved:true,noConditionalUiOrReads:true},null,2));
    } finally {await remote.close();}
  },portraitPhotos().filter(p=>!p.url.includes('broken')).map((p,i)=>({...p,rating:i?'7':4,loved:false})));
  console.log('PASS: Direct Control immediate ordinary rating and permanent membership, selected-side keyboard/legacy/disk reads and adjacent controls');
}

async function runPendingCurationRefresh(browser) {
  const results=[];
  for(const mode of ['local','mixed-gallery','lost-ack-newer','rename-remount']) {
    await withFixture(browser,async({page,fixture})=>{
      const remote=await page.context().newPage();let release,heldRead,holdRead=false;
      const url=fixture.state.activePhoto.url,requests=[];
      let editor=remote.getByRole('region',{name:'Single-image curation',exact:true});
      const score=()=>editor.getByLabel('Saved score',{exact:true}),status=()=>editor.getByRole('status');
      const expand=async()=>{if(!await editor.locator('details').first().evaluate(el=>el.open))await editor.locator('summary').first().press('Enter');};
      try {
        await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await expect(status()).toHaveText('Curation saved locally');await expand();
        await remote.route('**/api/admin/photo-curation?*',route=>holdRead?(heldRead=route):route.continue());
        await remote.route('**/api/admin/photo-curation',async route=>{
          if(route.request().method()!=='PATCH')return route.continue();
          requests.push(route.request().postDataJSON());const response=await route.fetch();
          if(requests.length!==1)return route.fulfill({response});
          await new Promise(resolve=>{release=resolve;});
          return mode==='lost-ack-newer'?route.fulfill({status:503,contentType:'application/json',body:'{"error":"Uncertain fixture acknowledgement"}'}):route.fulfill({response});
        });
        if(mode==='rename-remount')fixture.persistence.afterRename=true;
        await score().selectOption('8');await editor.getByRole('button',{name:'Save curation',exact:true}).click();
        await expect.poll(()=>typeof release).toBe('function');
        assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.url===url).rating,8);
        if(mode!=='rename-remount'){
          const observed=await (await remote.request.get(fixture.url+'/api/admin/photo-curation?url='+encodeURIComponent(url))).json();
          assert.equal((await remote.request.patch(fixture.url+'/api/admin/photo-curation',{data:{url,capability:'curated-fields-v1',expected:observed.expected,patch:{rating:9}}})).status(),200);
          fixture.state.photosList=fixture.state.photosList.map(row=>row.url===url?{...row,title:'Delivered canonical nine'}:row);fixture.broadcastStateSync();
          await expect(remote.locator('.direct-curation-context')).toContainText('Delivered canonical nine');
        }
        if(mode==='mixed-gallery'){
          fixture.curationExternal.push({...fixture.collections.Fixture.find(row=>row.url===url)});
          await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
          await remote.getByRole('button',{name:'Gallery',exact:true}).click();
          await remote.getByRole('button',{name:'Open '+fixture.collections.Fixture.find(row=>row.url===url).title,exact:true}).click();
          editor=remote.getByRole('dialog').getByRole('region',{name:'Single-image curation',exact:true});
        }
        if(mode==='rename-remount'){
          await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
          await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();
        }
        await expect(status()).toHaveText('Saving curation…');
        holdRead=true;release();
        await expect.poll(()=>Boolean(heldRead)).toBe(true);
        await expect(score()).toBeDisabled();await expect(status()).toHaveText('Loading saved curation…');
        holdRead=false;await heldRead.continue();await expand();
        if(mode==='lost-ack-newer'||mode==='rename-remount'){
          await expect(status()).toHaveText('Curation not confirmed');await expect(score()).toBeDisabled();await expect(score()).toHaveValue('8');
          const original=requests[0];
          if(mode==='rename-remount')fixture.persistence.fail=true; // No rewrite allowed during actual committed-rename recovery.
          await editor.getByRole('button',{name:'Save curation',exact:true}).click();
          await expect.poll(()=>requests.length).toBe(2);
          assert.deepEqual(requests[1],original,'uncertain retry preserves exact original precondition and draft');
          if(mode==='rename-remount'){
            await expect(status()).toHaveText('Curation saved locally');await expect(score()).toHaveValue('8');await expect(score()).toBeEnabled();
            assert.equal(fixture.collections.Fixture.find(row=>row.url===url).rating,8);
          }else{
            await expect(status()).toContainText('conflict');await expect(score()).toBeDisabled();
            assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.url===url).rating,9);
          }
        }else{
          await expect(status()).toContainText('conflict');await expect(score()).toBeDisabled();await expect(score()).toHaveValue('8');
          await expect(editor.locator('.photo-comment-conflict')).toContainText('score 9');
          assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.url===url).rating,9);
          if(mode==='mixed-gallery'){
            await expect(editor.locator('.photo-comment-conflict')).toContainText('Mixed local/external');
            await expect(editor.getByRole('button',{name:'Keep curation draft against latest',exact:true})).toBeDisabled();
          }else{
            await editor.getByRole('button',{name:'Use latest curation',exact:true}).click();await expect(score()).toHaveValue('9');await expect(score()).toBeEnabled();
          }
        }
        assert.equal(await editor.getByText('Legacy external controls · best effort',{exact:true}).count(),0);
        results.push({mode,settlementReadBeforeEditability:true,actualHttpAndDisk:true,originalRequestPreserved:requests.length===2,noLegacyFallback:true});
      } finally {release?.();if(holdRead&&heldRead)await heldRead.abort().catch(()=>{});await remote.close();}
    },portraitPhotos().filter(row=>!row.url.includes('broken')).map(row=>({...row,loved:true})));
  }
  fs.writeFileSync(path.join(captureDirectory,'pending-curation-refresh.json'),JSON.stringify(results,null,2));
  console.log('PASS: pending curation invalidation reobserved before confirmation, mixed-owner refusal and original uncertain retry across remount');
}

async function runCurationReconciliationGuards(browser) {
  const results=[],cases=[['read','use'],['read','keep'],['retry','use'],['retry','keep'],['read','mixed']];
  for(const [phase,choice]of cases.filter(([kind])=>!process.env.LUMINA_RECONCILE_CASE||kind===process.env.LUMINA_RECONCILE_CASE)){
    await withFixture(browser,async({page,fixture})=>{
      const remote=await page.context().newPage(),held=[];let release,holdRead=false;
      const requests=[],editor=remote.getByRole('region',{name:'Single-image curation',exact:true});
      const score=editor.getByLabel('Saved score',{exact:true}),status=editor.getByRole('status');
      const use=editor.getByRole('button',{name:'Use latest curation',exact:true}),keep=editor.getByRole('button',{name:'Keep curation draft against latest',exact:true});
      const url=fixture.state.activePhoto.url;
      const marker=async text=>{fixture.state.photosList=fixture.state.photosList.map(row=>row.url===url?{...row,title:text}:row);fixture.broadcastStateSync();await expect(remote.locator('.direct-curation-context')).toContainText(text);};
      const busy=async(expected,allowAbsent=false)=>{
        await expect(status).toHaveText(expected);await expect(score).toBeDisabled();
        for(const control of [use,keep,editor.getByRole('button',{name:'Cancel curation edits',exact:true}),editor.getByRole('button',{name:'Reload saved curation',exact:true})]){
          if(!await control.count()){assert(allowAbsent,'reconciliation controls must exist in this uncertainty phase');continue;}
          await expect(control).toBeDisabled();
          await control.evaluate(button=>{button.disabled=false;button.click();button.disabled=true;});
          await expect(status).toHaveText(expected);await expect(score).toBeDisabled();
        }
      };
      try{
        await remote.goto(fixture.url+'/?mode=remote');await remote.getByRole('button',{name:'Image Feeds',exact:true}).click();await expect(status).toHaveText('Curation saved locally');await editor.getByText('Edit score / permanent membership', {exact:true}).press('Enter');
        await remote.route('**/api/admin/photo-curation?*',route=>holdRead?held.push(route):route.continue());
        await remote.route('**/api/admin/photo-curation',async route=>{
          requests.push(route.request().postDataJSON());const response=await route.fetch();
          await new Promise(resolve=>{release=resolve;});const first=requests.length===1;
          return first?route.fulfill({status:503,contentType:'application/json',body:'{"error":"Uncertain original save"}'}):route.fulfill({response});
        });
        await score.selectOption('8');await editor.getByRole('button',{name:'Save curation',exact:true}).click();await expect.poll(()=>typeof release).toBe('function');
        assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.url===url).rating,8);await marker('Observed committed eight');
        release();release=undefined;await expect(status).toHaveText('Curation not confirmed');await expect(editor.locator('.photo-comment-conflict')).toContainText('score 8');
        if(phase==='retry'){
          await editor.getByRole('button',{name:'Save curation',exact:true}).click();await expect.poll(()=>typeof release).toBe('function');
          assert.deepEqual(requests[1],requests[0]);await busy('Saving curation…');
        }
        holdRead=true;
        const observed=await(await remote.request.get(fixture.url+'/api/admin/photo-curation?url='+encodeURIComponent(url))).json();
        const second=await remote.request.patch(fixture.url+'/api/admin/photo-curation',{data:{url,capability:'curated-fields-v1',expected:observed.expected,patch:{rating:9}}});assert.equal(second.status(),200);
        await marker('Observed newer nine');
        if(phase==='retry'){await busy('Saving curation…');release();release=undefined;}
        await expect.poll(()=>held.length).toBe(1);await busy('Loading saved curation…',phase==='retry');
        if(choice==='mixed')fixture.curationExternal.push({...fixture.collections.Fixture.find(row=>row.url===url)});
        holdRead=false;await held.shift().continue();
        await expect(status).toHaveText(phase==='retry'?'Curation conflict · draft retained':'Curation not confirmed');
        await expect(editor.locator('.photo-comment-conflict')).toContainText('score 9');
        assert.equal(fixture.readPersisted().feeds.Fixture.find(row=>row.url===url).rating,9);
        await remote.unroute('**/api/admin/photo-curation'); // Further deliberate saves no longer held.
        if(choice==='mixed'){
          await expect(keep).toBeDisabled();await keep.evaluate(button=>{button.disabled=false;button.click();button.disabled=true;});
          await expect(status).toHaveText('Curation not confirmed');await use.click();await expect(score).toBeDisabled();await expect(status).toContainText('Mixed local/external');
        }else if(choice==='keep'){
          await expect(keep).toBeEnabled();await keep.click();await expect(score).toHaveValue('8');await expect(status).toHaveText('Unsaved curation');
          await editor.getByRole('button',{name:'Save curation',exact:true}).click();await expect(status).toHaveText('Curation saved locally');
          assert.equal(fixture.readReconstructed().Fixture.find(row=>row.url===url).rating,8);
        }else{
          await expect(use).toBeEnabled();await use.click();await expect(score).toHaveValue('9');await expect(score).toBeEnabled();await expect(status).toHaveText('Curation saved locally');
        }
        assert.equal(await editor.getByText('Legacy external controls · best effort',{exact:true}).count(),0);
        await remote.screenshot({path:path.join(captureDirectory,'reconcile-'+phase+'-'+choice+'.png'),fullPage:true});
        results.push({phase,choice,busyUseKeepCancelReloadRefused:true,forcedDomCannotEscape:true,settledReconciliationOnly:true,originalRetryPreserved:phase==='retry',actualHttpDisk:true});
      }finally{release?.();for(const route of held)await route.abort().catch(()=>{});await remote.close();}
    },portraitPhotos().filter(row=>!row.url.includes('broken')).map(row=>({...row,loved:true})));
  }
  fs.writeFileSync(path.join(captureDirectory,'curation-reconcile-guards.json'),JSON.stringify(results,null,2));
  console.log('PASS: curation Use/Keep/cancel/reload cannot escape pending read or original retry; settled editable reconciliation only');
}

const nextConsentRevision = revision => {
  const [epoch, sequence] = revision.split(':');
  return `${epoch}:${BigInt(sequence) + 1n}`;
};

async function runDashboardFallbackAccess(browser) {
  await withFixture(browser, async ({fixture, page}) => {
    const patches = [];
    page.on('request', req => { if (req.method() === 'PATCH' && new URL(req.url()).pathname === '/api/vision/fallback-consent') patches.push(req.postDataJSON()); });
    fixture.state.alignWeather = false;
    fixture.state.allowOpenAiFallback = false;
    fixture.broadcastStateSync();
    const drawer = page.locator('.desktop-settings-drawer');
    const hiddenControl = drawer.locator('button[role=switch][aria-label="Allow Vision Fallback"]');
    await expect(drawer).toHaveAttribute('inert', '');
    await hiddenControl.focus();
    assert.equal(await hiddenControl.evaluate(el => document.activeElement === el), false);
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    await expect(drawer).not.toHaveAttribute('inert', '');
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control).toHaveAccessibleDescription(/Fallback enabling is unavailable.*photos may otherwise be sent/i);
    await expect(control).toHaveAccessibleDescription(/Fallback API URL: default \(OpenAI\)/i);
    fixture.state.visionConfig = { fallbackUrl: 'https://synthetic.invalid/v1' };
    fixture.broadcastStateSync();
    await expect(control).toHaveAccessibleDescription(/Fallback API URL: configured locally/i);
    await expect(control).toBeDisabled();
    await control.evaluate(button => button.click());
    assert.equal(patches.length, 0, 'disabled off switch cannot enable fallback');
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    const snapshot = await page.evaluate(() => window.__state);
    delete snapshot.visionConfig.hasFallbackUrl;
    fixture.emitJob('state-sync', snapshot);
    await expect(control).toHaveAccessibleDescription(/Fallback API URL: status unavailable/i);
    fixture.broadcastStateSync();
    await expect(control).toHaveAccessibleDescription(/Fallback API URL: configured locally/i);
    const revision = fixture.state.fallbackConsentRevision;
    fixture.state.fallbackConsentRevision = undefined;
    await page.evaluate(() => { window.__socket.disconnect(); window.__socket.connect(); });
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Unavailable until connected and settings are refreshed/i);
    fixture.broadcastStateSync();
    await expect(control).toHaveAccessibleDescription(/Unavailable until connected and settings are refreshed/i);
    fixture.state.fallbackConsentRevision = 'not-a-revision';
    fixture.broadcastStateSync();
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Unavailable until connected and settings are refreshed/i);
    assert.equal(patches.length, 0);
    fixture.state.fallbackConsentRevision = revision;
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    await control.focus();
    await page.keyboard.press('Space');
    await expect.poll(() => patches.length).toBe(1);
    assert.equal(patches[0].enabled, false);
    assert.equal(typeof patches[0].expectedRevision, 'string');
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control).toBeDisabled();
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    // A disconnected consent click must never be buffered for replay.
    await page.evaluate(() => window.__socket.disconnect());
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Unavailable until connected and settings are refreshed/i);
    await control.evaluate(button => button.click());
    assert.equal(await page.evaluate(() => window.__socket.sendBuffer.length), 0);
    fixture.holdInitialSync(true);
    await page.evaluate(() => window.__socket.connect());
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await expect(control).toBeDisabled();
    await control.evaluate(button => button.click());
    assert.equal(patches.length, 1);
    fixture.holdInitialSync(false);
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    assert.equal(patches.length, 1);
    // Hold a request before it reaches the server; no second intent is admitted.
    let releasePending;
    await page.route('**/api/vision/fallback-consent', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await new Promise(resolve => { releasePending = resolve; });
      await route.continue();
    });
    await control.click();
    await expect.poll(() => typeof releasePending).toBe('function');
    await expect(control).toBeDisabled();
    await control.evaluate(button => button.click());
    assert.equal(patches.length, 2);
    releasePending();
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control).toBeDisabled();
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    await page.unroute('**/api/vision/fallback-consent');

    // The server may apply a request whose response is lost. Never replay it.
    await page.route('**/api/vision/fallback-consent', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await route.fetch();
      await route.abort();
    });
    await control.click();
    await expect.poll(() => patches.length).toBe(3);
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Change not confirmed; it may still apply/i);
    assert.equal(fixture.state.allowOpenAiFallback, false);
    await page.evaluate(() => { window.__socket.disconnect(); window.__socket.connect(); });
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await control.evaluate(button => button.click());
    assert.equal(patches.length, 3);
    await page.unroute('**/api/vision/fallback-consent');
    // Test the final responsive layout, not an intermediate CSS animation frame.
    // The fixture clock is paused, so make this local geometry check deterministic.
    await drawer.evaluate(el => { el.style.transition = 'none'; });
    await page.setViewportSize({width: 320, height: 700});
    await page.clock.runFor(1000);
    await expect.poll(() => drawer.evaluate(el => getComputedStyle(el).transform)).toBe('matrix(1, 0, 0, 1, 0, 0)');
    await control.scrollIntoViewIfNeeded();
    const bounds = await control.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320, 'switch must fit narrow viewport');
    await control.screenshot({path: path.join(captureDirectory, 'dashboard-fallback-320.png')});
    const closeSettings = page.getByRole('button', { name: 'Close Quick Settings', exact: true });
    await expect(closeSettings).toBeVisible();
    await closeSettings.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.desktop-settings-btn')).toBeFocused();
    await expect(drawer).toHaveAttribute('inert', '');
    await hiddenControl.focus();
    assert.equal(await hiddenControl.evaluate(el => document.activeElement === el), false);
    await page.reload();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const afterReload = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(afterReload).toBeDisabled();
    await expect(afterReload).toHaveAccessibleDescription(/Change not confirmed; it may still apply/i);
    await afterReload.evaluate(button => button.click());
    assert.equal(patches.length, 3, 'reload must not replay or admit a new consent request');
    const unlock = page.getByRole('button', { name: 'Turn off fallback and unlock this switch' });
    await expect(unlock).toBeEnabled();
    // Even an uncertain recovery must not use a snapshot without a valid revision.
    const beforeMissingRevision = fixture.state.fallbackConsentRevision;
    fixture.state.fallbackConsentRevision = undefined;
    await page.evaluate(() => { window.__socket.disconnect(); window.__socket.connect(); });
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await expect(unlock).toBeDisabled();
    assert.equal(patches.length, 3, 'missing revision must not admit a consent request');
    const [consentEpoch, consentSequence] = beforeMissingRevision.split(':');
    assert.ok(BigInt(consentSequence) > 1n, 'fixture must have a prior same-epoch revision');
    const stale = await page.evaluate(() => window.__state);
    stale.fallbackConsentRevision = `${consentEpoch}:${BigInt(consentSequence) - 1n}`;
    stale.allowOpenAiFallback = true;
    stale.theme = 'Synthetic stale snapshot';
    fixture.emitJob('state-sync', stale);
    await expect.poll(() => page.evaluate(() => window.__state.theme)).toBe('Synthetic stale snapshot');
    assert.equal(await page.evaluate(() => window.__state.allowOpenAiFallback), false, 'stale consent must not replace the newer result');
    await expect(unlock).toBeDisabled();
    fixture.state.fallbackConsentRevision = beforeMissingRevision;
    fixture.broadcastStateSync();
    await expect(unlock).toBeEnabled();
    await page.route('**/api/state', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await route.fetch();
      await route.abort();
    });
    await unlock.click();
    await expect(afterReload).toBeDisabled();
    await expect(unlock).toBeEnabled();
    await page.unroute('**/api/state');
    await unlock.click();
    await expect(unlock).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending'))).toBe(null);
    await expect(afterReload).toBeDisabled();
    await expect(afterReload).toHaveAttribute('aria-checked', 'false');
    assert.equal(fixture.state.allowOpenAiFallback, false);
    const delayed = await page.request.patch(fixture.url + '/api/vision/fallback-consent', {
      data: { enabled: false, expectedRevision: patches[2].expectedRevision }
    });
    assert.equal(delayed.status(), 409, 'recovery revoke fences the delayed Dashboard request');
    assert.equal(fixture.state.allowOpenAiFallback, false);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    let requests = 0;
    await page.route('**/api/vision/fallback-consent', route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      requests++;
      return route.abort();
    });
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect.poll(() => requests).toBe(1);
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Change not confirmed; it may still apply/i);
    assert.equal(fixture.state.allowOpenAiFallback, true, 'aborted revoke did not reach server');
    await control.evaluate(button => button.click());
    assert.equal(requests, 1, 'unconfirmed request is never retried');
  }, landscapePhotos(), { actualStateRoute: true });
  // A later explicit legacy revoke fences a delayed Dashboard revoke.
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    let release, status;
    await page.route('**/api/vision/fallback-consent', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await new Promise(resolve => { release = resolve; });
      const response = await route.fetch();
      status = response.status();
      await route.fulfill({ response });
    });
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect.poll(() => typeof release).toBe('function');
    const revoke = await page.request.patch(fixture.url + '/api/state', { data: { allowOpenAiFallback: false } });
    assert.equal(revoke.status(), 200);
    release();
    await expect.poll(() => status).toBe(409);
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Settings changed; review the current setting and try again/i);
    assert.equal(fixture.state.allowOpenAiFallback, false);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    let requests = 0;
    page.on('request', req => { if (new URL(req.url()).pathname === '/api/vision/fallback-consent') requests++; });
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('storage unavailable'); }; });
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Change not confirmed/i);
    assert.equal(requests, 0, 'unavailable storage must fail closed before mutation');
    assert.equal(fixture.state.allowOpenAiFallback, true);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    let releaseOriginal, originalSettled = false;
    await page.route('**/api/vision/fallback-consent', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch();
      await new Promise(resolve => { releaseOriginal = resolve; });
      await route.fulfill({ response });
      originalSettled = true;
    });
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect.poll(() => typeof releaseOriginal).toBe('function');
    assert.equal(fixture.state.allowOpenAiFallback, false, 'original revoke was applied before its response was held');
    await expect(control).toBeDisabled();
    await page.getByRole('button', { name: 'Turn off fallback and unlock this switch' }).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending'))).toBe(null);
    await expect(control).toBeDisabled();
    await expect(control).toHaveAttribute('aria-checked', 'false');
    assert.equal(fixture.state.allowOpenAiFallback, false);
    releaseOriginal();
    await expect.poll(() => originalSettled).toBe(true);
    await page.unroute('**/api/vision/fallback-consent');
    await expect(control).toBeDisabled();
    await expect(control).toHaveAttribute('aria-checked', 'false');
    assert.equal(fixture.state.allowOpenAiFallback, false, 'late success must not supersede the revoke');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending')), null);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    let requests = 0;
    await page.route('**/api/vision/fallback-consent', route => {
      requests++;
      return route.fulfill({ status: 409, contentType: 'application/json',
        body: JSON.stringify({ code: 'STALE_CONSENT_REVISION', state: { allowOpenAiFallback: false, fallbackConsentRevision: 'not-a-revision' } }) });
    });
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Change not confirmed/i);
    assert.equal(requests, 1, 'malformed conflict must fail closed without retry');
    assert.equal(fixture.state.allowOpenAiFallback, true);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    let requests = 0;
    await page.route('**/api/vision/fallback-consent', route => {
      requests++;
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ allowOpenAiFallback: false, fallbackConsentRevision: 'not-a-revision' }) });
    });
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Change not confirmed/i);
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await expect(control).toBeDisabled();
    assert.equal(requests, 1, 'malformed success must fail closed without retry');
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    const before = await page.evaluate(() => JSON.stringify(window.__state.widgets));
    const [epoch, sequence] = fixture.state.fallbackConsentRevision.split(':');
    const partialRevision = `${epoch}:${BigInt(sequence) + 1n}`;
    await page.route('**/api/vision/fallback-consent', route => route.fulfill({
      status: 409, contentType: 'application/json',
      body: JSON.stringify({ code: 'STALE_CONSENT_REVISION',
        state: { allowOpenAiFallback: false, fallbackConsentRevision: partialRevision } })
    }));
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await control.click();
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/Settings changed; review/i);
    assert.equal(await page.evaluate(() => JSON.stringify(window.__state.widgets)), before,
      'partial conflict snapshots must not erase unrelated live state');
    assert.equal(await page.evaluate(() => window.__state.fallbackConsentRevision), partialRevision);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.evaluate(() => sessionStorage.setItem('lumina.dashboard.fallback-consent.pending', '1'));
    await page.reload();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeDisabled();
    let releaseRevoke, revokeSettled = false;
    await page.route('**/api/state', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch();
      await new Promise(resolve => { releaseRevoke = resolve; });
      await route.fulfill({ response });
      revokeSettled = true;
    });
    await page.getByRole('button', { name: 'Turn off fallback and unlock this switch' }).click();
    await expect.poll(() => typeof releaseRevoke).toBe('function');
    assert.equal(fixture.state.allowOpenAiFallback, false);
    fixture.state.allowOpenAiFallback = true;
    fixture.state.fallbackConsentRevision = nextConsentRevision(fixture.state.fallbackConsentRevision);
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.allowOpenAiFallback)).toBe(true);
    releaseRevoke();
    await expect.poll(() => revokeSettled).toBe(true);
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    assert.equal(fixture.state.allowOpenAiFallback, true, 'late revoke response must not hide newer consent');
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    // Advance only the fixture revision so the client sends a stale guarded revoke.
    fixture.state.fallbackConsentRevision = nextConsentRevision(fixture.state.fallbackConsentRevision);
    let releaseConflict, conflictSettled = false, requests = 0;
    await page.route('**/api/vision/fallback-consent', async route => {
      requests++;
      const response = await route.fetch();
      assert.equal(response.status(), 409);
      await new Promise(resolve => { releaseConflict = resolve; });
      await route.fulfill({ response });
      conflictSettled = true;
    });
    await control.click();
    await expect.poll(() => typeof releaseConflict).toBe('function');
    fixture.state.allowOpenAiFallback = true;
    fixture.state.fallbackConsentRevision = nextConsentRevision(fixture.state.fallbackConsentRevision);
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.allowOpenAiFallback)).toBe(true);
    releaseConflict();
    await expect.poll(() => conflictSettled).toBe(true);
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    assert.equal(requests, 1, 'a conflict response must not cause an automatic retry');
    assert.equal(fixture.state.allowOpenAiFallback, true);
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await page.evaluate(() => {
      const socket = window.__socket, handlers = [...socket.listeners('state-sync')];
      window.__heldConsentStates = [];
      socket.off('state-sync');
      socket.on('state-sync', snapshot => window.__heldConsentStates.push(snapshot));
      window.__deliverHeldConsent = () => handlers.forEach(handler => handler(window.__heldConsentStates.shift()));
    });
    let releaseGuard;
    await page.route('**/api/vision/fallback-consent', async route => {
      await new Promise(resolve => { releaseGuard = resolve; });
      await route.continue();
    });
    await control.click();
    await expect.poll(() => typeof releaseGuard).toBe('function');
    assert.equal((await page.request.patch(fixture.url + '/api/state', { data: { allowOpenAiFallback: false } })).status(), 200);
    fixture.broadcastStateSync(); // older OFF snapshot, deliberately held in transport
    await expect.poll(() => page.evaluate(() => window.__heldConsentStates.length)).toBeGreaterThanOrEqual(1);
    fixture.state.allowOpenAiFallback = true;
    fixture.state.fallbackConsentRevision = nextConsentRevision(fixture.state.fallbackConsentRevision);
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__heldConsentStates.length)).toBeGreaterThanOrEqual(2);
    releaseGuard(); // guarded request gets the newer ON state over HTTP
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await page.evaluate(() => window.__deliverHeldConsent()); // deliver older OFF after newer HTTP
    await expect(control).toHaveAttribute('aria-checked', 'true');
    assert.equal(fixture.state.allowOpenAiFallback, true, 'late older socket event must not display false OFF');
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    const oldRevision = fixture.state.fallbackConsentRevision;
    fixture.state.fallbackConsentRevision = nextConsentRevision(oldRevision);
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__state.fallbackConsentRevision)).toBe(fixture.state.fallbackConsentRevision);
    fixture.state.fallbackConsentRevision = '00000000-0000-4000-8000-000000000000:1';
    assert.notEqual(fixture.state.fallbackConsentRevision, oldRevision);
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(/displayed setting may be out of date/i);
    fixture.state.fallbackConsentRevision = undefined;
    await page.evaluate(() => window.__socket.disconnect());
    await page.evaluate(() => window.__socket.connect());
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await expect(control).toBeDisabled();
    const stalePreviousEpoch = await page.evaluate(() => window.__state);
    stalePreviousEpoch.fallbackConsentRevision = oldRevision;
    stalePreviousEpoch.theme = 'Stale prior epoch';
    fixture.emitJob('state-sync', stalePreviousEpoch);
    await expect.poll(() => page.evaluate(() => window.__state.theme)).toBe('Stale prior epoch');
    await expect(control).toBeDisabled();
    fixture.state.fallbackConsentRevision = '00000000-0000-4000-8000-000000000000:1';
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    assert.equal(await page.evaluate(() => window.__state.fallbackConsentRevision),
      '00000000-0000-4000-8000-000000000000:1', 'first valid reconnect snapshot must admit the new server epoch');
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toHaveAttribute('aria-checked', 'true');
    let releaseGuard;
    await page.route('**/api/vision/fallback-consent', async route => {
      await new Promise(resolve => { releaseGuard = resolve; });
      await route.continue();
    });
    await control.click();
    await expect.poll(() => typeof releaseGuard).toBe('function');
    assert.equal((await page.request.patch(fixture.url + '/api/state', { data: { allowOpenAiFallback: false } })).status(), 200);
    await expect.poll(() => page.evaluate(() => window.__state.allowOpenAiFallback)).toBe(false);
    await page.evaluate(() => {
      const socket = window.__socket, handlers = [...socket.listeners('state-sync')];
      window.__heldNewerConsentStates = [];
      socket.off('state-sync');
      socket.on('state-sync', snapshot => window.__heldNewerConsentStates.push(snapshot));
      window.__restoreConsentHandler = () => {
        socket.off('state-sync');
        handlers.forEach(handler => socket.on('state-sync', handler));
      };
    });
    fixture.state.allowOpenAiFallback = true;
    fixture.state.fallbackConsentRevision = nextConsentRevision(fixture.state.fallbackConsentRevision);
    fixture.broadcastStateSync();
    await expect.poll(() => page.evaluate(() => window.__heldNewerConsentStates.length)).toBeGreaterThanOrEqual(1);
    releaseGuard(); // 409 contains newer ON; its socket event is still held.
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    assert.equal(fixture.state.allowOpenAiFallback, true, 'newer HTTP state must beat middle socket state');
    await page.evaluate(() => window.__restoreConsentHandler());
  }, landscapePhotos(), { actualStateRoute: true });
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const control = page.getByRole('switch', { name: 'Allow Vision Fallback' });
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    const [epoch, sequence] = fixture.state.fallbackConsentRevision.split(':');
    fixture.emitJob('state-sync', { ...fixture.state, allowOpenAiFallback: 'not-a-boolean',
      fallbackConsentRevision: `${epoch}:${BigInt(sequence) + 1n}` });
    await expect(control).toBeDisabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await expect(control).toHaveAccessibleDescription(/displayed setting may be out of date/i);
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    await expect(control).toHaveAttribute('aria-checked', 'true');
  }, landscapePhotos(), { actualStateRoute: true });
  console.log('PASS: Dashboard fallback keyboard, real HTTP mutation and uncertain response');
}

async function runSplitSyncCurrent(browser) {
  const photos=[...portraitPhotos().filter(row=>!row.url.includes('broken')),{...photo('landscape'),height:480}];
  await withFixture(browser,async({fixture,page})=>{
    const remote=await page.context().newPage();
    try {
      await remote.setViewportSize({width:320,height:850});
      await remote.goto(fixture.url+'/?mode=remote');
      const preview=async url=>{
        const status=await remote.evaluate(async url=>(await fetch('/api/photos/preview',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url})
        })).status,url);
        assert.equal(status,200);
      };
      await preview(photos[1].url);
      await expect.poll(()=>page.evaluate(()=>window.__state?.activePhoto?.url)).toBe(photos[1].url);
      await expect.poll(()=>remote.evaluate(()=>window.__state?.activePhoto?.url)).toBe(photos[1].url);
      const secondary=await page.evaluate(()=>window.__state?.activeSecondPhoto?.url);
      assert.ok(secondary && secondary!==photos[1].url,'portrait selects a distinct second photo');
      await expect.poll(()=>remote.evaluate(()=>window.__state?.activeSecondPhoto?.url)).toBe(secondary);
      await expect(page.locator('.slide.active .slide-half-image')).toHaveCount(2);
      const first=page.locator('.slide.active .slide-half-image').first();
      const before=await first.evaluate(element=>getComputedStyle(element).backgroundSize);
      await remote.getByRole('button',{name:'System',exact:true}).click();
      const area=remote.locator('.remote-card').filter({has:remote.getByText('Display Layout & Scaling',{exact:true})});
      const slider=area.getByRole('slider',{name:'Split Crop/Zoom Balance',exact:true});
      await slider.fill('80');
      await area.getByRole('button',{name:'Save crop/zoom balance',exact:true}).click();
      await expect.poll(()=>fixture.state.splitCropPercent).toBe(80);
      await expect.poll(()=>page.evaluate(()=>window.__state?.splitCropPercent)).toBe(80);
      await expect.poll(()=>first.evaluate(element=>getComputedStyle(element).backgroundSize)).not.toBe(before);
      await preview(photos.at(-1).url);
      await expect.poll(()=>page.evaluate(()=>window.__state?.activePhoto?.url)).toBe(photos.at(-1).url);
      await expect.poll(()=>remote.evaluate(()=>window.__state?.activePhoto?.url)).toBe(photos.at(-1).url);
      const single=page.locator('.slide.active .single-slide-image');
      await expect(single).toHaveCount(1);
      const landscapeBefore=await single.evaluate(element=>getComputedStyle(element).backgroundSize);
      await remote.getByRole('button',{name:'Direct Control',exact:true}).click();
      const photoCrop=remote.getByRole('slider',{name:'Photo crop/zoom',exact:true});
      await photoCrop.fill('15');await remote.clock.runFor(40);
      await expect.poll(()=>fixture.state.activePhoto?.cropPercent).toBe(15);
      await expect.poll(()=>page.evaluate(()=>window.__state?.activePhoto?.cropPercent)).toBe(15);
      await expect.poll(()=>single.evaluate(element=>getComputedStyle(element).backgroundSize)).not.toBe(landscapeBefore);
    } finally {await remote.close();}
  },photos,{actualStateRoute:true});
  console.log('PASS: current REST preview and TV/Remote split crop synchronization');
}

async function runSplitCropSave(browser) {
  for (const mode of ['remote','tv']) {
    await withFixture(browser, async ({fixture,page}) => {
      fixture.state.splitPortrait=true;fixture.state.splitCropPercent=50;fixture.broadcastStateSync();
      const saved=fixture.readPersisted();saved.splitPortrait=true;saved.splitCropPercent=50;fixture.writePersistedFixture(saved);
      const view=mode==='tv'?page:await page.context().newPage();
      try {
        if(mode==='remote') {
          await view.setViewportSize({width:320,height:850});
          await view.goto(fixture.url+'/?mode=remote');
          await view.getByRole('button',{name:'System',exact:true}).click();
        } else await view.locator('.desktop-settings-btn').evaluate(button=>button.click());
        const area=mode==='tv'?view.locator('.desktop-settings-drawer')
          :view.locator('.remote-card').filter({has:view.getByText('Display Layout & Scaling',{exact:true})});
        const range=area.getByRole('slider',{name:'Split Crop/Zoom Balance',exact:true});
        const save=area.getByRole('button',{name:'Save crop/zoom balance',exact:true});
        await expect(range).toHaveValue('50');
        const beforeWrites=fixture.persistence.collections.length;
        await range.focus();await view.keyboard.press('Home');
        await expect(range).toHaveValue('0');
        await new Promise(resolve=>setTimeout(resolve,500));
        assert.equal(fixture.persistence.collections.length,beforeWrites,'moving the slider must not write');
        assert.equal(fixture.state.splitCropPercent,50,'draft does not change playback');
        await expect(area.getByText(/Draft — not saved/)).toBeVisible();
        const bounds=await save.boundingBox();assert(bounds.width>=44 && bounds.height>=44);
        await save.focus();await view.keyboard.press('Enter');
        await expect.poll(()=>fixture.readPersisted().splitCropPercent).toBe(0);
        await expect(area.getByText(/Draft — not saved/)).toHaveCount(0);

        const clean=fixture.readPersisted(),duplicate=structuredClone(clean);
        duplicate.feeds.Other=[{...duplicate.feeds.Fixture[0]}];fixture.writePersistedFixture(duplicate);
        await range.focus();await view.keyboard.press('End');await save.click();
        await expect(area.getByRole('alert')).toContainText('Save not confirmed');
        assert.equal(fixture.state.splitCropPercent,100,'failure may already change memory');
        assert.deepEqual(fixture.readPersisted(),duplicate);
        await expect(range).toHaveValue('100');
        fixture.writePersistedFixture(clean); // Fixture-only conflict resolution.
        await area.getByRole('button',{name:'Retry display save',exact:true}).click();
        await expect(area.getByRole('alert')).toHaveCount(0);
        assert.equal(fixture.readPersisted().splitCropPercent,100);

        let release,entered,attempts=0;
        const held=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
        try {
          await view.route('**/api/state',async route=>{
            if(route.request().method()!=='PATCH') return route.continue();
            attempts++;const response=await route.fetch();entered();await held;await route.fulfill({response});
          });
          await range.fill('60');await save.click();await started;
          await range.fill('70');await save.evaluate(button=>button.click());
          await new Promise(resolve=>setTimeout(resolve,200));
          assert.equal(attempts,1,'a second crop submission cannot overlap the first');
          await fixture.dispatch({type:'patch-state',payload:{splitCropPercent:80}});
          release();
          await expect(save).toHaveAttribute('aria-disabled','false');
          await expect(range).toHaveValue('70');
          await expect(area.getByText(/Draft — not saved/)).toBeVisible();
          assert.equal(fixture.readPersisted().splitCropPercent,80,'newer committed value remains on disk');
        } finally {release();await view.unroute('**/api/state');}
        await save.click();await expect.poll(()=>fixture.readPersisted().splitCropPercent).toBe(70);
        await expect(save).toHaveAttribute('aria-disabled','true');
        await view.route('**/api/state',async route=>{
          if(route.request().method()!=='PATCH') return route.continue();
          await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({splitCropPercent:99})});
        });
        try {
          await range.fill('30');await save.click();
          await expect(area.getByRole('alert')).toContainText('Save not confirmed');
          assert.equal(fixture.readPersisted().splitCropPercent,70,'a wrong acknowledgement did not save');
          await expect(range).toHaveValue('30');
        } finally {await view.unroute('**/api/state');}
        await area.getByRole('button',{name:'Retry display save',exact:true}).click();
        await expect.poll(()=>fixture.readPersisted().splitCropPercent).toBe(30);
        await range.fill('40');
        const split=area.getByRole('switch',{name:'Split Portrait Display',exact:true});
        await split.click();await expect(range).toHaveCount(0);
        await split.click();await expect(range).toHaveValue('40');
        await expect(area.getByText(/Draft — not saved/)).toBeVisible();
        assert.equal(fixture.events.filter(e=>e.event==='change-split-crop').length,0,'no slider socket writes or replay');
      } finally {if(view!==page)await view.close();}
    },landscapePhotos(),{actualStateRoute:true});
  }
  console.log('PASS: split crop draft, durable save, failure and concurrency in both interfaces');
}

async function runDashboardLayoutSave(browser) {
  await withFixture(browser, async ({fixture,page}) => {
    fixture.state.scaleMode='cover';fixture.state.splitPortrait=true;fixture.broadcastStateSync();
    await page.locator('.desktop-settings-btn').evaluate(button=>button.click());
    const drawer=page.locator('.desktop-settings-drawer');
    const fit=drawer.getByRole('switch',{name:'Fit to Screen (Contain)',exact:true});
    const split=drawer.getByRole('switch',{name:'Split Portrait Display',exact:true});
    const before=fixture.readPersisted();
    fixture.persistence.fail=true;
    await fit.focus();await page.keyboard.press('Space');
    await expect.poll(()=>fixture.state.scaleMode).toBe('contain');
    assert.deepEqual(fixture.readPersisted(),before,'failed write preserves fixture bytes');
    await expect(drawer.getByRole('alert')).toContainText('Save not confirmed');
    await expect(fit).toBeFocused();
    fixture.persistence.fail=false;
    const retry=drawer.getByRole('button',{name:'Retry display save',exact:true});
    const box=await retry.boundingBox();assert(box.width>=44 && box.height>=44);
    await retry.focus();await page.keyboard.press('Enter');
    await expect(drawer.getByRole('alert')).toHaveCount(0);
    assert.equal(fixture.readPersisted().scaleMode,'contain');
    await expect(split).toHaveAttribute('aria-disabled','false');
    const clean=fixture.readPersisted(),duplicate=structuredClone(clean);
    duplicate.feeds.Other=[{...duplicate.feeds.Fixture[0]}];fixture.writePersistedFixture(duplicate);
    await split.focus();await page.keyboard.press('Space');
    await expect(drawer.getByRole('alert')).toContainText('Save not confirmed');
    assert.equal(fixture.state.splitPortrait,false);
    assert.deepEqual(fixture.readPersisted(),duplicate);
    fixture.writePersistedFixture(clean);
    await retry.focus();await page.keyboard.press('Enter');
    await expect(drawer.getByRole('alert')).toHaveCount(0);
    assert.equal(fixture.readPersisted().splitPortrait,false);
    await page.evaluate(()=>window.__socket.disconnect());
    await expect.poll(()=>page.evaluate(()=>window.__socket.connected)).toBe(false);
    await fit.click();
    await expect(fit).toHaveAttribute('aria-checked','false');
    assert.equal(fixture.readPersisted().scaleMode,'cover','HTTP success updates the disconnected view');
    await page.evaluate(()=>window.__socket.connect());
    await expect.poll(()=>page.evaluate(()=>window.__socket.connected)).toBe(true);

    let release,entered,attempts=0;
    const held=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
    try {
      await page.route('**/api/state',async route=>{
        if(route.request().method()!=='PATCH') return route.continue();
        attempts++;entered();await held;await route.continue();
      });
      await fit.focus();
      await page.evaluate(()=>{
        document.querySelector('[role="switch"][aria-label="Fit to Screen (Contain)"]').click();
        document.querySelector('[role="switch"][aria-label="Split Portrait Display"]').click();
      });
      await started;
      await expect(fit).toHaveAttribute('aria-disabled','true');
      await expect(fit).toBeFocused();
      await page.keyboard.press('Space');
      await new Promise(resolve=>setTimeout(resolve,500));
      assert.equal(attempts,1,'only one layout request may be in flight');
      release();
      await expect(fit).toHaveAttribute('aria-checked','true');
      await expect(fit).toHaveAttribute('aria-disabled','false');
      await expect(fit).toBeFocused();
    } finally { release();await page.unroute('**/api/state'); }

    let releaseOld,enteredOld;
    const heldOld=new Promise(resolve=>{releaseOld=resolve;}),startedOld=new Promise(resolve=>{enteredOld=resolve;});
    try {
      await page.route('**/api/state',async route=>{
        if(route.request().method()!=='PATCH') return route.continue();
        const response=await route.fetch();enteredOld();await heldOld;await route.fulfill({response});
      });
      await fit.click();await startedOld;
      await expect(fit).toHaveAttribute('aria-checked','false');
      await fixture.dispatch({type:'patch-state',payload:{scaleMode:'contain'}});
      await expect(fit).toHaveAttribute('aria-checked','true');
      releaseOld();
      await expect(fit).toHaveAttribute('aria-disabled','false');
      await expect(fit).toHaveAttribute('aria-checked','true');
      assert.equal(fixture.readPersisted().scaleMode,'contain','late HTTP receipt must not replace a newer socket observation');
    } finally {releaseOld();await page.unroute('**/api/state');}
    assert.equal(fixture.events.filter(e=>e.event==='change-scale-mode'||e.event==='toggle-split-portrait').length,0,'no legacy socket writes or reconnect replay');
  },landscapePhotos(),{actualStateRoute:true});
  console.log('PASS: Dashboard layout failures, duplicate preservation and explicit retry');
}

async function runDashboardControlsAccessibility(browser) {
  await withFixture(browser, async ({ fixture, page }) => {
    Object.assign(fixture.state, { scaleMode: 'cover', splitPortrait: false, alignTimeOfDay: false, alignWeather: false });
    fixture.broadcastStateSync();
    const drawer = page.locator('.desktop-settings-drawer');
    const cases = [
      { name: 'Fit to Screen (Contain)', event: 'change-scale-mode', field: 'scaleMode', on: 'contain', off: 'cover', http: true },
      { name: 'Split Portrait Display', event: 'toggle-split-portrait', field: 'splitPortrait', on: true, off: false, http: true },
      { name: 'Align with Time of Day', event: 'toggle-align-time', field: 'alignTimeOfDay', on: true, off: false, http: true },
      { name: 'Weather & News Alignment', event: 'toggle-align-weather', field: 'alignWeather', on: true, off: false, http: true }
    ];
    await expect(drawer).toHaveAttribute('inert', '');
    for (const item of cases) {
      const hidden = drawer.locator('button[role=switch]').filter({ hasText: item.name });
      await expect(hidden).toHaveCount(1);
      await hidden.focus();
      assert.equal(await hidden.evaluate(el => document.activeElement === el), false, item.name + ' must not focus in closed drawer');
    }
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    await expect(drawer).not.toHaveAttribute('inert', '');
    for (const item of cases) {
      const control = page.getByRole('switch', { name: item.name, exact: true });
      await expect(control).toHaveAttribute('aria-checked', 'false');
      await control.focus();
      const priorWrites=fixture.persistence.collections.length;
      await page.keyboard.press('Space');
      if (item.http) {
        if (!item.field.startsWith('align')) {
          await expect.poll(()=>fixture.persistence.collections.length).toBe(priorWrites+1);
          assert.equal(fixture.readPersisted()[item.field],item.on);
        } else await expect.poll(() => fixture.state[item.field]).toBe(item.on);
        assert.equal(fixture.events.filter(entry=>entry.event===item.event).length,0);
      } else {
        await expect.poll(() => fixture.events.filter(entry => entry.event === item.event).length).toBe(1);
        assert.equal(fixture.events.filter(entry => entry.event === item.event)[0].payload, item.on);
        fixture.state[item.field] = item.on;
        fixture.broadcastStateSync();
      }
      await expect(control).toHaveAttribute('aria-checked', 'true');
      if (item.field === 'splitPortrait') await expect(drawer.getByText('Split Crop/Zoom Balance')).toBeVisible();
      if (item.field === 'alignTimeOfDay') await expect(drawer.getByText('Night/Evening Photo ratio')).toBeVisible();
      if (item.http && ['scaleMode', 'splitPortrait'].includes(item.field)) await expect(control).toHaveAttribute('aria-disabled','false');
      if (item.http && item.field.startsWith('align')) await expect(control).toBeEnabled();
      await control.focus();
      await page.keyboard.press('Enter');
      if (item.http) {
        if (!item.field.startsWith('align')) {
          await expect.poll(()=>fixture.persistence.collections.length).toBe(priorWrites+2);
          assert.equal(fixture.readPersisted()[item.field],item.off);
        } else await expect.poll(() => fixture.state[item.field]).toBe(item.off);
        assert.equal(fixture.events.filter(entry=>entry.event===item.event).length,0);
      } else {
        await expect.poll(() => fixture.events.filter(entry => entry.event === item.event).length).toBe(2);
        assert.equal(fixture.events.filter(entry => entry.event === item.event)[1].payload, item.off);
        fixture.state[item.field] = item.off;
        fixture.broadcastStateSync();
      }
      await expect(control).toHaveAttribute('aria-checked', 'false');
      if (item.field === 'splitPortrait') await expect(drawer.getByText('Split Crop/Zoom Balance')).toHaveCount(0);
      if (item.field === 'alignTimeOfDay') await expect(drawer.getByText('Night/Evening Photo ratio')).toHaveCount(0);
    }
    // Both sliders use explicit HTTP saves.
    Object.assign(fixture.state, { splitPortrait: true, alignTimeOfDay: true, splitCropPercent: 0, nightPercentage: 0 });
    fixture.broadcastStateSync();
    const sliders = [
      { name: 'Split Crop/Zoom Balance', event: 'change-split-crop', field: 'splitCropPercent', http: true },
      { name: 'Night/Evening Photo ratio', event: 'change-night-percentage', field: 'nightPercentage', http: true }
    ];
    for (const item of sliders) {
      const control = drawer.getByRole('slider', { name: item.name, exact: true });
      await expect(control).toHaveValue('0');
      await expect(control.locator('..')).toContainText('0%');
      const prior = fixture.events.filter(entry => entry.event === item.event).length;
      await control.focus(); await page.keyboard.press('End');
      if(item.http) {
        await expect(control).toHaveValue('100');
        assert.equal(fixture.events.filter(entry=>entry.event===item.event).length,prior);
        await drawer.getByRole('button',{name:item.field === 'nightPercentage' ? 'Save night photo ratio' : 'Save crop/zoom balance',exact:true}).click();
        await expect.poll(()=>item.field === 'nightPercentage' ? fixture.state[item.field] : fixture.readPersisted()[item.field]).toBe(100);
        await expect(drawer.getByText('Saving display setting…',{exact:true})).toHaveCount(0);
      } else {
        await expect.poll(() => fixture.events.filter(entry => entry.event === item.event).length).toBe(prior + 1);
        assert.equal(fixture.events.filter(entry => entry.event === item.event).at(-1).payload, 100);
        fixture.state[item.field] = 100; fixture.broadcastStateSync();
      }
      await expect(control).toHaveValue('100');
      await expect(control.locator('..')).toContainText('100%');
      await control.focus(); await page.keyboard.press('Home');
      if(item.http) {
        await expect(control).toHaveValue('0');
        await drawer.getByRole('button',{name:item.field === 'nightPercentage' ? 'Save night photo ratio' : 'Save crop/zoom balance',exact:true}).click();
        await expect.poll(()=>item.field === 'nightPercentage' ? fixture.state[item.field] : fixture.readPersisted()[item.field]).toBe(0);
        await expect(drawer.getByText('Saving display setting…',{exact:true})).toHaveCount(0);
      } else {
        await expect.poll(() => fixture.events.filter(entry => entry.event === item.event).length).toBe(prior + 2);
        assert.equal(fixture.events.filter(entry => entry.event === item.event).at(-1).payload, 0);
        fixture.state[item.field] = 0; fixture.broadcastStateSync();
      }
      await expect(control).toHaveValue('0');
    }
    // Bypass fixture snapshot defaults to exercise browser fallback itself.
    fixture.emitJob('state-sync', { ...fixture.state, nightPercentage: null, splitCropPercent: undefined });
    for (const item of sliders) await expect(drawer.getByRole('slider', { name: item.name, exact: true })).toHaveValue('50');
    fixture.state.nightPercentage = 0; fixture.broadcastStateSync();
    await expect(drawer.getByRole('slider', { name: 'Night/Evening Photo ratio', exact: true })).toHaveValue('0');
    await drawer.evaluate(el => { el.style.transition = 'none'; });
    await page.setViewportSize({ width: 320, height: 700 });
    await page.clock.runFor(1000);
    for (const item of sliders) {
      const control = drawer.getByRole('slider', { name: item.name, exact: true });
      await control.scrollIntoViewIfNeeded(); const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 320 && box.width >= 44 && box.height >= 44, item.name + ' narrow 44px target');
    }
    for (const item of cases) {
      const control = page.getByRole('switch', { name: item.name, exact: true });
      await control.scrollIntoViewIfNeeded();
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 320, item.name + ' must fit the narrow viewport');
      assert.ok(box.width >= 44 && box.height >= 44, item.name + ' must meet the 44px target size');
      await control.screenshot({ path: path.join(captureDirectory, `dashboard-control-${item.event}-320.png`) });
    }
    await page.getByRole('button', { name: 'Close Quick Settings', exact: true }).click();
    await expect(drawer).toHaveAttribute('inert', '');
    await expect(page.locator('.desktop-settings-btn')).toBeFocused();
    for (const item of sliders) { const control = drawer.getByRole('slider', { name: item.name, exact: true, includeHidden: true }); await control.focus(); assert.equal(await control.evaluate(el => document.activeElement === el), false); }
  },landscapePhotos(),{actualStateRoute:true});
  console.log('PASS: Dashboard controls keyboard, HTTP/socket outcomes and narrow layout');
}

async function runQuickSettingRecovery(browser) {
  await withFixture(browser, async ({ fixture, page }) => {
    await page.locator('.desktop-settings-btn').click();
    const drawer = page.locator('.desktop-settings-drawer');
    await expect(drawer.getByText('Theme, slideshow speed, atmospheric alignment and night photo ratio reset when Lumina restarts.')).toBeVisible();
    const requests = [];
    let release;
    await page.route('**/api/state', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const patch = route.request().postDataJSON();
      requests.push(patch);
      if (requests.length === 1) return route.fulfill({ status: 500, json: { error: 'failed' } });
      if (requests.length === 2 || requests.length === 3) return route.fulfill({ status: 200, json: { ...fixture.state, ...patch } });
      await new Promise(resolve => { release = resolve; });
      return route.fulfill({ status: 200, json: { ...fixture.state, ...patch } });
    });
    await drawer.getByRole('button', { name: 'Cosmic Night', exact: true }).click();
    await expect(drawer.getByText(/theme save not confirmed/)).toBeVisible();
    await drawer.getByRole('button', { name: '1m', exact: true }).click();
    await expect.poll(() => requests.length).toBe(2);
    await expect(drawer.getByText(/theme save not confirmed/)).toBeVisible();
    await expect(drawer.getByText(/confirmed save differs/)).toBeVisible();
    await drawer.getByRole('button', { name: 'Retry setting save: theme' }).click();
    await expect.poll(() => requests.length).toBe(3);
    await expect(drawer.getByText(/theme save not confirmed/)).toHaveCount(0);
    assert.deepEqual(requests.slice(0, 3), [{ theme: 'Cosmic Night' }, { slideshowInterval: 60000 }, { theme: 'Cosmic Night' }]);
    await drawer.getByRole('button', { name: '5m', exact: true }).click();
    await expect.poll(() => typeof release).toBe('function');
    await expect(drawer.getByRole('button', { name: '2m', exact: true })).toBeDisabled();
    fixture.state.theme = 'Art Museum';
    fixture.state.slideshowInterval = 120000;
    fixture.broadcastStateSync();
    await expect(drawer.getByRole('button', { name: 'Art Museum', exact: true })).toHaveAttribute('aria-pressed', 'true');
    release();
    await expect(drawer.getByText(/confirmed save differs/)).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Art Museum', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(drawer.getByRole('button', { name: '2m', exact: true })).toHaveClass(/active/);
    assert.deepEqual(requests[3], { slideshowInterval: 300000 });
    fixture.state.theme = 'Cosmic Night'; fixture.state.slideshowInterval = 300000; fixture.broadcastStateSync();
    await expect(drawer.getByText(/confirmed save differs/)).toHaveCount(0);
    await page.waitForTimeout(200);
    fixture.state.theme = 'Art Museum'; fixture.state.slideshowInterval = 120000; fixture.broadcastStateSync();
    await expect(drawer.getByRole('button', { name: 'Art Museum', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(drawer.getByText(/confirmed save differs/)).toHaveCount(0);
    await page.unroute('**/api/state');
    fixture.state.alignTimeOfDay = false; fixture.state.alignWeather = false; fixture.broadcastStateSync();
    const alignmentRequests = [];
    let releaseAlignment;
    await page.route('**/api/state', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const patch = route.request().postDataJSON(); alignmentRequests.push(patch);
      if (alignmentRequests.length === 1) return route.fulfill({ status: 500, json: { error: 'failed' } });
      if (alignmentRequests.length === 3) await new Promise(resolve => { releaseAlignment = resolve; });
      return route.fulfill({ status: 200, json: { ...fixture.state, ...patch } });
    });
    await drawer.getByRole('switch', { name: 'Align with Time of Day' }).click();
    await expect(drawer.getByText(/time alignment save not confirmed/)).toBeVisible();
    await drawer.getByRole('button', { name: 'Retry setting save: time alignment' }).click();
    await expect(drawer.getByText(/time alignment save not confirmed/)).toHaveCount(0);
    fixture.state.alignTimeOfDay = true; fixture.broadcastStateSync();
    await expect(drawer.getByRole('switch', { name: 'Align with Time of Day' })).toHaveAttribute('aria-checked', 'true');
    await drawer.getByRole('switch', { name: 'Weather & News Alignment' }).click();
    await expect.poll(() => typeof releaseAlignment).toBe('function');
    await expect(drawer.getByRole('switch', { name: 'Align with Time of Day' })).toBeDisabled();
    fixture.state.alignWeather = false; fixture.broadcastStateSync();
    releaseAlignment();
    await expect(drawer.getByText(/confirmed save differs/)).toBeVisible();
    await expect(drawer.getByRole('switch', { name: 'Weather & News Alignment' })).toHaveAttribute('aria-checked', 'false');
    assert.deepEqual(alignmentRequests, [{ alignTimeOfDay: true }, { alignTimeOfDay: true }, { alignWeather: true }]);
    assert.equal(fixture.events.filter(e => ['toggle-align-time', 'toggle-align-weather'].includes(e.event)).length, 0);
    fixture.state.alignWeather = true; fixture.broadcastStateSync();
    await expect(drawer.getByText(/confirmed save differs/)).toHaveCount(0);
    await page.unroute('**/api/state');
    let attempts = [];
    await page.route('**/api/state', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const patch = route.request().postDataJSON(); attempts.push(patch);
      return route.fulfill(attempts.length === 1 ? { status: 500, json: {error:'failed'} } : { status: 200, json: {...fixture.state, ...patch} });
    });
    const night = drawer.getByRole('slider', {name:'Night/Evening Photo ratio'});
    await night.focus(); await page.keyboard.press('End');
    await drawer.getByRole('button', {name:'Save night photo ratio'}).click();
    await expect(drawer.getByText(/night photo ratio save not confirmed/)).toBeVisible();
    await drawer.getByRole('button', {name:'Retry setting save: night photo ratio'}).click();
    await expect(drawer.getByText(/night photo ratio save not confirmed/)).toHaveCount(0);
    assert.deepEqual(attempts, [{nightPercentage:100}, {nightPercentage:100}]);
    assert.equal(fixture.events.filter(e => e.event === 'change-night-percentage').length, 0);
    fixture.state.nightPercentage=100; fixture.broadcastStateSync();
    await expect(drawer.getByText(/confirmed save differs/)).toHaveCount(0);
    fixture.state.nightPercentage=0; fixture.broadcastStateSync();
    await expect(night).toHaveValue('0');
    await expect(drawer.getByText(/confirmed save differs/)).toHaveCount(0);
  });
  console.log('PASS: independent retries and honest synchronization warning preserve newer state');
}

async function runDashboardFeedThemeAccessibility(browser) {
  await withFixture(browser, async ({ fixture, page, shown }) => {
    const actualState = await (await page.request.get(fixture.url + '/api/state')).json();
    assert.equal(Object.hasOwn(actualState.photosList[0], 'id'), false);
    assert.equal(Object.hasOwn(actualState.photosList[0], 'queryKeyword'), false);
    assert.equal(actualState.activePhoto.id, 'fixture-id');
    await expect.poll(() => page.evaluate(() => Array.isArray(window.__state?.photosList)
      && !Object.hasOwn(window.__state.photosList[0], 'id')
      && !Object.hasOwn(window.__state.photosList[0], 'queryKeyword'))).toBe(true);
    await fixture.select('b');
    await shown('b');
    fixture.state.searchKeywords = { Fixture: ['fixture'], Other: ['other'], 'Liminal Space': ['alias'] };
    fixture.collections.Other = []; fixture.collections['Liminal Spaces'] = [];
    fixture.broadcastStateSync();
    const drawer = page.locator('.desktop-settings-drawer');
    const requests = [];
    let status = 200;
    await page.route('**/api/state/categories', async route => {
      requests.push(route.request().postDataJSON());
      await route.fulfill({ status, contentType: 'application/json', body: '{}' });
    });
    await expect(drawer).toHaveAttribute('inert', '');
    const hidden = drawer.locator('button').filter({ hasText: 'Fixture Feed' });
    await hidden.focus();
    assert.equal(await hidden.evaluate(el => document.activeElement === el), false);
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    await expect(drawer).not.toHaveAttribute('inert', '');
    const feed = name => drawer.getByRole('button', { name: name + ' Feed', exact: true });
    const theme = name => drawer.getByRole('button', { name, exact: true });
    await expect(feed('Fixture')).toHaveAttribute('aria-pressed', 'true');
    await expect(feed('Other')).toHaveAttribute('aria-pressed', 'false');
    await expect(theme('Zen Retreat')).toHaveAttribute('aria-pressed', 'true');
    await feed('Fixture').focus(); await page.keyboard.press('Space');
    await expect.poll(() => requests.length).toBe(1);
    assert.deepEqual(requests[0], { categories: 'Fixture' });
    await feed('Other').focus(); await page.keyboard.press('Enter');
    await expect.poll(() => requests.length).toBe(2);
    assert.deepEqual(requests[1], { categories: 'Fixture,Other' });
    fixture.state.currentCategory = 'Fixture,Other'; fixture.broadcastStateSync();
    await expect(feed('Other')).toHaveAttribute('aria-pressed', 'true');
    await feed('Fixture').focus(); await page.keyboard.press('Space');
    await expect.poll(() => requests.length).toBe(3);
    assert.deepEqual(requests[2], { categories: 'Other' });
    status = 404;
    await feed('Liminal Space').focus(); await page.keyboard.press('Enter');
    await expect.poll(() => requests.length).toBe(4);
    assert.deepEqual(requests[3], { categories: 'Fixture,Other,Liminal Spaces' });
    await page.waitForTimeout(200);
    assert.equal(fixture.events.filter(e => e.event === 'change-category').length, 0, '404 does not replay via socket');
    status = 500;
    await feed('Other').focus(); await page.keyboard.press('Space');
    await expect.poll(() => requests.length).toBe(5);
    await page.waitForTimeout(200);
    assert.equal(fixture.events.filter(e => e.event === 'change-category').length, 0, '500 does not replay via socket');
    const themeRequest = page.waitForRequest(request => request.method() === 'PATCH' && request.url().endsWith('/api/state') && request.postDataJSON()?.theme === 'Cosmic Night');
    await theme('Cosmic Night').focus(); await page.keyboard.press('Enter');
    await themeRequest;
    assert.equal(fixture.events.filter(e => e.event === 'change-theme').length, 0);
    fixture.state.theme = 'Cosmic Night'; fixture.broadcastStateSync();
    await expect(theme('Cosmic Night')).toHaveAttribute('aria-pressed', 'true');
    await expect(theme('Zen Retreat')).toHaveAttribute('aria-pressed', 'false');
    await drawer.evaluate(el => { el.style.transition = 'none'; });
    await page.setViewportSize({ width: 320, height: 700 });
    for (const control of [feed('Fixture'), feed('Other'), feed('Liminal Space'), theme('Cosmic Night')]) {
      await control.scrollIntoViewIfNeeded();
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 320 && box.width >= 44 && box.height >= 44);
    }
    await page.getByRole('button', { name: 'Close Quick Settings', exact: true }).click();
    await expect(drawer).toHaveAttribute('inert', '');
    await hidden.focus();
    assert.equal(await hidden.evaluate(el => document.activeElement === el), false);
  },landscapePhotos().map(p=>({...p,id:'fixture-id',queryKeyword:'fixture-query'})),{actualStateRoute:true});
  console.log('PASS: Dashboard feed/theme accessibility and transport');
}

async function runRemoteConsentGuardProbe(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    fixture.state.allowOpenAiFallback = true;
    const writes = [];
    page.on('request', req => {
      const url = new URL(req.url());
      if (req.method() === 'PATCH' && (url.pathname === '/api/state' || url.pathname === '/api/vision/fallback-consent'))
        writes.push({path: url.pathname, body: req.postDataJSON()});
    });
    await page.goto(fixture.url + '/?mode=remote');
    await page.getByRole('button', {name:'System',exact:true}).click();
    const control = page.getByRole('switch',{name:'Allow Fallback API',exact:true});
    fixture.state.allowOpenAiFallback = false;
    fixture.broadcastStateSync();
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control).toBeDisabled();
    await control.evaluate(button => button.click());
    assert.equal(writes.length, 0, 'disabled off switch cannot enable fallback');
    fixture.state.allowOpenAiFallback = true;
    fixture.broadcastStateSync();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    const initialRevision = fixture.state.fallbackConsentRevision;
    assert.equal(typeof initialRevision, 'string');
    await expect(control).toBeEnabled();
    await control.focus(); await page.keyboard.press('Space');
    await expect.poll(() => writes.length).toBe(1);
    assert.deepEqual(writes[0], {path:'/api/vision/fallback-consent',body:{enabled:false,expectedRevision:initialRevision}},
      'current remote consent must be revision guarded, not unconditional');
  });
  // Matching older socket state cannot confirm a newer HTTP acknowledgement.
  for (const finalOffset of [2n, 3n]) {
    await withFixture(browser, async ({page, fixture}) => {
      fixture.state.allowOpenAiFallback = true;
      await page.goto(fixture.url + '/?mode=remote');
      await page.getByRole('button', {name:'System', exact:true}).click();
      const control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
      await expect(control).toBeEnabled();
      const initial = fixture.state.fallbackConsentRevision;
      const [epoch, sequence] = initial.split(':');
      const revision = offset => `${epoch}:${BigInt(sequence) + offset}`;
      let releaseResponse;
      let requestCount = 0;
      await page.route('**/api/vision/fallback-consent', async route => {
        if (route.request().method() !== 'PATCH') return route.continue();
        requestCount++;
        assert.deepEqual(route.request().postDataJSON(), {enabled:false, expectedRevision:initial});
        await new Promise(resolve => { releaseResponse = resolve; });
        await route.fulfill({status:200, contentType:'application/json', body:JSON.stringify({
          allowOpenAiFallback:false, fallbackConsentRevision:revision(2n)
        })});
      });
      await control.click();
      await expect.poll(() => typeof releaseResponse).toBe('function');
      await expect(control).toBeDisabled();
      fixture.state.allowOpenAiFallback = false;
      fixture.state.fallbackConsentRevision = revision(1n);
      fixture.broadcastStateSync();
      await expect(control).toHaveAttribute('aria-checked', 'false');
      await expect(control).toBeDisabled();
      const response = page.waitForResponse(r => r.url().endsWith('/api/vision/fallback-consent') && r.request().method() === 'PATCH');
      releaseResponse();
      assert.equal((await response).status(), 200);
      // Allow the delivered response and React effects to run before checking the lock.
      await page.clock.runFor(100);
      await expect(control).toBeDisabled();
      assert.equal(await page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending')), '1');
      await control.evaluate(button => button.click());
      assert.equal(requestCount, 1, 'older matching snapshot must not admit another write');
      fixture.state.fallbackConsentRevision = revision(finalOffset);
      fixture.broadcastStateSync();
      await expect(control).toBeDisabled();
      await expect(control).toHaveAttribute('aria-checked', 'false');
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending'))).toBe(null);
      assert.equal(requestCount, 1);
    });
  }
  // A legacy revoke fences a delayed guarded remote revoke.
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    await page.goto(fixture.url + '/?mode=remote');
    await page.getByRole('button', {name:'System', exact:true}).click();
    const control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(control).toBeEnabled();
    let release, status, requests = 0;
    await page.route('**/api/vision/fallback-consent', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      requests++;
      await new Promise(resolve => { release = resolve; });
      const response = await route.fetch();
      status = response.status();
      await route.fulfill({response});
    });
    await control.click();
    await expect.poll(() => typeof release).toBe('function');
    assert.equal((await page.request.patch(fixture.url + '/api/state', {data:{allowOpenAiFallback:false}})).status(), 200);
    release();
    await expect.poll(() => status).toBe(409);
    await expect(control).toBeDisabled();
    await expect(page.getByText('Settings changed; review the current setting and try again.')).toBeVisible();
    assert.equal(requests, 1);
    assert.equal(fixture.state.allowOpenAiFallback, false);
  }, landscapePhotos(), {actualStateRoute:true});
  // Lost response remains locked across reload; explicit revoke fences the delayed request.
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    await page.goto(fixture.url + '/?mode=remote');
    await page.getByRole('button', {name:'System', exact:true}).click();
    let requests = 0, expectedRevision;
    await page.route('**/api/vision/fallback-consent', route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      requests++;
      expectedRevision = route.request().postDataJSON().expectedRevision;
      return route.abort();
    });
    let control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(control).toBeEnabled();
    await control.click();
    await expect(page.getByText(/Change not confirmed; it may still apply/)).toBeVisible();
    await expect(control).toBeDisabled();
    await page.reload();
    await page.getByRole('button', {name:'System', exact:true}).click();
    control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(control).toBeDisabled();
    await page.getByRole('button', {name:'Turn off fallback and unlock this switch'}).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending'))).toBe(null);
    await expect(control).toBeDisabled();
    assert.equal(fixture.state.allowOpenAiFallback, false);
    assert.equal((await page.request.patch(fixture.url + '/api/vision/fallback-consent', {data:{enabled:false,expectedRevision}})).status(), 409);
    assert.equal(fixture.state.allowOpenAiFallback, false);
    assert.equal(requests, 1, 'uncertain request is not replayed');
  }, landscapePhotos(), {actualStateRoute:true});
  // The server applies the guarded write, but its HTTP response is lost in transit.
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    await page.goto(fixture.url + '/?mode=remote');
    await page.getByRole('button', {name:'System', exact:true}).click();
    let requests = 0, originalRevision;
    page.on('request', req => { if (req.method() === 'PATCH' && new URL(req.url()).pathname === '/api/vision/fallback-consent') requests++; });
    await page.route('**/api/vision/fallback-consent', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      originalRevision = route.request().postDataJSON().expectedRevision;
      const response = await route.fetch();
      assert.equal(response.status(), 200, 'server must apply before response is dropped');
      assert.equal(fixture.state.allowOpenAiFallback, false);
      await route.abort();
    });
    let control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(control).toBeEnabled();
    await control.click();
    await expect(control).toBeDisabled();
    await expect(page.getByRole('button', {name:'Turn off fallback and unlock this switch'})).toBeVisible();
    assert.equal(requests, 1, 'lost response must not trigger an automatic retry');
    await page.unroute('**/api/vision/fallback-consent');
    await page.reload();
    await page.getByRole('button', {name:'System', exact:true}).click();
    control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(control).toBeDisabled();
    await page.getByRole('button', {name:'Turn off fallback and unlock this switch'}).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending'))).toBe(null);
    await expect(control).toBeDisabled();
    assert.equal(fixture.state.allowOpenAiFallback, false);
    assert.equal((await page.request.patch(fixture.url + '/api/vision/fallback-consent', {data:{enabled:false,expectedRevision:originalRevision}})).status(), 409);
    assert.equal(fixture.state.allowOpenAiFallback, false, 'stale revoke must not bypass its precondition');
    assert.equal(requests, 1);
  }, landscapePhotos(), {actualStateRoute:true});
  // Legacy snapshots and disconnected/reconnecting clients must fail closed.
  await withFixture(browser, async ({fixture, page}) => {
    let writes = 0;
    page.on('request', req => { if (req.method() === 'PATCH' && new URL(req.url()).pathname === '/api/vision/fallback-consent') writes++; });
    fixture.state.allowOpenAiFallback = true;
    const revision = fixture.state.fallbackConsentRevision;
    fixture.state.fallbackConsentRevision = undefined;
    await page.goto(fixture.url + '/?mode=remote');
    await page.getByRole('button', {name:'System', exact:true}).click();
    const control = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(control).toBeDisabled();
    await expect(page.getByText(/Unavailable until connected and settings are refreshed/)).toBeVisible();
    fixture.state.fallbackConsentRevision = revision;
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    await page.evaluate(() => window.__socket.disconnect());
    await expect(control).toBeDisabled();
    await control.evaluate(button => button.click());
    assert.equal(await page.evaluate(() => window.__socket.sendBuffer.length), 0);
    fixture.holdInitialSync(true);
    await page.evaluate(() => window.__socket.connect());
    await expect.poll(() => page.evaluate(() => window.__socket.connected)).toBe(true);
    await expect(control).toBeDisabled();
    fixture.holdInitialSync(false);
    fixture.broadcastStateSync();
    await expect(control).toBeEnabled();
    assert.equal(writes, 0, 'offline and legacy states must not trigger writes');
  }, landscapePhotos(), {actualStateRoute:true});
  // The shared owner keeps uncertainty across an in-app Remote-to-Dashboard mode switch.
  await withFixture(browser, async ({fixture, page}) => {
    fixture.state.allowOpenAiFallback = true;
    await page.goto(fixture.url + '/?mode=remote');
    await page.getByRole('button', {name:'System', exact:true}).click();
    let requests = 0;
    await page.route('**/api/vision/fallback-consent', route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      requests++;
      return route.abort();
    });
    const remote = page.getByRole('switch', {name:'Allow Fallback API', exact:true});
    await expect(remote).toBeEnabled();
    await remote.click();
    await expect(page.getByText(/Change not confirmed; it may still apply/)).toBeVisible();
    await page.locator('.device-mode-switch').click();
    await page.locator('.desktop-settings-btn').evaluate(button => button.click());
    const dashboard = page.getByRole('switch', {name:'Allow Vision Fallback'});
    await expect(dashboard).toBeDisabled();
    await page.getByRole('button', {name:'Turn off fallback and unlock this switch'}).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending'))).toBe(null);
    await expect(dashboard).toBeDisabled();
    await expect(dashboard).toHaveAttribute('aria-checked', 'false');
    assert.equal(fixture.state.allowOpenAiFallback, false);
    assert.equal(requests, 1);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('lumina.dashboard.fallback-consent.pending')), null);
  }, landscapePhotos(), {actualStateRoute:true});
  console.log('PASS: remote consent request is revision guarded and waits for the acknowledged snapshot');
}

async function runImageFeedsBlockedStorage(browser) {
  await withFixture(browser, async ({ page, fixture }) => {
    fixture.state.searchKeywords = { Fixture: ['fixture'] };
    await page.addInitScript(() => {
      window.__blockedStorageReads = 0;
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() { window.__blockedStorageReads++; throw new DOMException('Storage blocked', 'SecurityError'); },
      });
    });
    await page.goto(fixture.url + '/?mode=remote');
    await page.evaluate(() => { window.__blockedStorageReads = 0; });
    await page.getByRole('button', { name: 'Image Feeds', exact: true }).click();
    assert(await page.evaluate(() => window.__blockedStorageReads) > 0, 'Image Feeds accessed the throwing storage getter');
    await expect(page.locator('.image-feeds-page')).toBeVisible();
    const panel = page.locator('.image-feeds-categories');
    const body = panel.locator('.image-feeds-panel-body');
    const toggle = panel.locator('button[aria-expanded]');
    await expect(panel).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(body).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(body).toBeVisible();
    const lifecycle = body.locator('.pool-lifecycle-card').filter({ hasText: 'Fixture' });
    await lifecycle.locator('summary').click();
    await expect(lifecycle).toHaveAttribute('open', '');
    await expect(lifecycle.getByRole('spinbutton', { name: 'Crawl size target' })).toBeVisible();
  });
  console.log('PASS: Image Feeds remains usable when localStorage access throws');
}

async function runPhotoBootstrapSafety(browser) {
  const first = {url:'/fixtures/race-a.svg',title:'Race A',category:'Fixture',rating:8};
  const second = {url:'/fixtures/race-b.svg',title:'Race B',category:'Other',rating:8};
  const fixture = await createFixture([first], {observeActivePhoto:true,emptyPlayback:true});
  fixture.collections.Other = [second];
  const context = await browser.newContext(), page = await context.newPage();
  let release, pending = false;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort());
    await page.route('**/api/photos/bootstrap', async route => {
      pending = true;
      await held;
      await route.continue();
    });
    await page.goto(fixture.url+'/?mode=tv');
    await expect.poll(() => pending, {timeout:15000}).toBe(true);
    await fixture.dispatch({type:'select-categories',payload:{categories:['Other']}});
    assert.equal(fixture.state.activePhoto.url, second.url, 'server changed before the held request arrives');
    const delivered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/photos/bootstrap');
    release();
    assert.equal((await delivered).status(), 200);
    assert.equal(fixture.state.activePhoto.url, second.url, 'late bootstrap cannot replace the server selection');
    assert.deepEqual(fixture.errors, []);
  } finally { release(); await context.close(); await fixture.close(); }

  const normal = await createFixture([first], {observeActivePhoto:true,emptyPlayback:true});
  const normalContext = await browser.newContext(), tv = await normalContext.newPage();
  try {
    await normalContext.route('**/*', route => new URL(route.request().url()).origin === normal.url ? route.continue() : route.abort());
    const requested = tv.waitForRequest(request => new URL(request.url()).pathname === '/api/photos/bootstrap');
    await tv.goto(normal.url+'/?mode=tv');
    assert.equal((await requested).method(), 'POST');
    await expect.poll(() => normal.state.activePhoto?.url).toBe(first.url);
    await expect.poll(() => tv.evaluate(activeBackground)).toContain(first.url);
    assert.equal(normal.events.some(event => event.event === 'set-active-photo'), false, 'browser must not nominate a photo');
    assert.deepEqual(normal.errors, []);
  } finally { await normalContext.close(); await normal.close(); }

  const direct = await createFixture([first], {observeActivePhoto:true,emptyPlayback:true});
  direct.collections.Other = [second];
  const api = await browser.newContext();
  try {
    direct.state.currentCategory = 'Other';
    const [a,b] = await Promise.all([api.request.post(direct.url+'/api/photos/bootstrap'), api.request.post(direct.url+'/api/photos/bootstrap')]);
    assert.equal(a.status(), 200); assert.equal(b.status(), 200);
    assert.equal(direct.state.activePhoto.url, second.url, 'bootstrap uses current server feed');
    direct.state.currentCategory = 'Fixture';
    assert.equal((await api.request.post(direct.url+'/api/photos/bootstrap')).status(), 200);
    assert.equal(direct.state.activePhoto.url, second.url, 'existing active photo is not replaced');
  } finally { await api.close(); await direct.close(); }

  const empty = await createFixture([], {observeActivePhoto:true,emptyPlayback:true});
  const emptyContext = await browser.newContext();
  try {
    assert.equal((await emptyContext.request.post(empty.url+'/api/photos/bootstrap')).status(), 200);
    assert.equal(empty.state.activePhoto, null, 'empty feed is a no-op');
  } finally { await emptyContext.close(); await empty.close(); }
  console.log('PASS: server-owned bootstrap preserves newer playback and selects only the current feed');
}

async function runRestOnlyCredentialJourney(browser) {
  await withFixture(browser, async ({page,fixture}) => {
    const admin=await page.context().newPage(), frames=[];
    let connected=false;
    admin.on('console', message => { if(message.text()==='Connected to Lumina Sync Server') connected=true; });
    admin.on('websocket', socket => socket.on('framesent', frame => frames.push(String(frame.payload))));
    let status=404, malformed=false;
    await admin.route('**/api/admin/secrets/**', route => {
      const secret=new URL(route.request().url()).pathname.split('/').at(-1);
      return route.fulfill({status, json:status !== 200 ? {error:'Fixture unavailable'}
        : malformed ? {} : {success:true,secret,configured:true,state:{...fixture.state,
          [secret==='useapi-token'?'hasUseApiToken':'hasTumblrApiKey']:true}}});
    });
    try {
      await admin.goto(fixture.url+'/?mode=remote');
      await expect.poll(()=>connected).toBe(true);
      await expect.poll(()=>frames.length).toBeGreaterThan(0);
      await admin.getByRole('button',{name:'System',exact:true}).click();
      for (const entry of [
        {card:'Midjourney Integration',button:'Update Midjourney Token',value:'fixture-token',
          failure:'Token save not confirmed',success:'Token saved and loaded successfully',connected:'Connected (UseAPI)'},
        {card:'Tumblr API Integration',button:'Update Tumblr API Key',value:'fixture-key',
          failure:'Tumblr key save not confirmed',success:'Tumblr API key saved',connected:'Connected (Tumblr Tags)'}
      ]) {
        const card=admin.locator('.remote-card').filter({hasText:entry.card}),input=card.locator('input');
        const send=async expected=>{
          const observed=admin.waitForResponse(response=>response.request().method()==='POST'
            && new URL(response.url()).pathname.startsWith('/api/admin/secrets/'));
          await card.getByRole('button',{name:entry.button}).click();
          assert.equal((await observed).status(),expected);
        };
        status=404;await input.fill(entry.value);await send(404);
        await expect(card.getByText(entry.failure,{exact:false})).toBeVisible();
        await expect(input).toHaveValue(entry.value);
        status=200;malformed=true;await send(200);
        await expect(card.getByText(entry.failure,{exact:false})).toBeVisible();
        await expect(input).toHaveValue(entry.value);
        malformed=false;await send(200);
        await expect(card.getByText(entry.success,{exact:false})).toBeVisible();
        await expect(input).toHaveValue('');
        await expect(card.getByText(entry.connected,{exact:false})).toBeVisible();
      }
      assert(!frames.some(frame=>/save-useapi-token|save-tumblr-api-key/.test(frame)), 'no legacy credential socket write');
    } finally { await admin.close(); }
  });
  console.log('PASS: credential REST 404 retains draft, success clears it, no legacy socket writes');
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.LUMINA_CHROMIUM_PATH || '/usr/bin/chromium-browser',
    headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  try {
    if (process.env.LUMINA_TEST_ONLY_GOOGLE_REVIEW === '1') {
      const names=new Set(['reviewed Google selection discloses unchecked manual feeds','private Picker review adds new items and explicitly compares overlaps']);
      const selected=galleryCases.filter(([name])=>names.has(name));assert.equal(selected.length,names.size);
      for (const [name,run,photos,options] of selected) {await withFixture(browser,run,photos,options);console.log(`PASS: ${name}`);}
      return;
    }
    if (process.env.LUMINA_SLIDESHOW_CASE) {
      for (const [name, run, photos, options] of [...cases, ...galleryCases].filter(([name]) => name.includes(process.env.LUMINA_SLIDESHOW_CASE))) { await withFixture(browser, run, photos, options); console.log(`PASS: ${name}`); }
      return;
    }
    if(process.env.LUMINA_TEST_ONLY_SLIDE_CASES==='1'){for(const [name,run,photos,options] of cases){await withFixture(browser,run,photos,options);console.log(`PASS: ${name}`);}return;}
    if(process.env.LUMINA_TEST_ONLY_REST_ONLY_CREDENTIALS==='1'){await runRestOnlyCredentialJourney(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_MEDIA_LOG_PRIVACY==='1'){await runMediaLogPrivacy(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_PHOTO_BOOTSTRAP==='1'){await runPhotoBootstrapSafety(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SLIDESHOW_OFFLINE==='1'){await runOfflineSlideshow(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SECONDARY_FAILURE==='1'){
      const [, run, photos] = cases.find(([name]) => name === 'a secondary failure preserves the healthy primary');
      await withFixture(browser, run, photos);
      console.log('PASS: a secondary failure preserves the healthy primary');
      return;
    }
    if(process.env.LUMINA_TEST_ONLY_BROKEN_IMAGE==='1'){
      const [, run, photos] = cases.find(([name]) => name === 'an unavailable selection displays a placeholder without changing curation');
      await withFixture(browser, run, photos); return;
    }
    if(process.env.LUMINA_TEST_ONLY_FEEDS_BLOCKED_STORAGE==='1'){await runImageFeedsBlockedStorage(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_REMOTE_CONSENT==='1'){await runRemoteConsentGuardProbe(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_QUICK_SETTINGS==='1'){await runQuickSettingRecovery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DASHBOARD_FEEDS==='1'){await runDashboardFeedThemeAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DASHBOARD_FALLBACK==='1'){await runDashboardFallbackAccess(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SPLIT_SYNC==='1'){await runSplitSyncCurrent(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SPLIT_CROP_SAVE==='1'){await runSplitCropSave(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DASHBOARD_LAYOUT==='1'){await runDashboardLayoutSave(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DASHBOARD_CONTROLS==='1'){await runDashboardControlsAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_RECRAWL_ORDERING==='1'){await runRecrawlReceiptOrdering(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_RECRAWL==='1'){await runRecrawlFeedback(browser);await runRecrawlReceiptOrdering(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_ENV_ADMIN_ADJACENT==='1'){await runEnvironmentAdminRecovery(browser);await runNewsMoodSettings(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_ENV_ADMIN==='1'){await runEnvironmentAdminRecovery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_POOL_CATALOGUE==='1'){await runPoolCatalogueRecovery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_POOL_CREATE==='1'){await runScenicPoolCreation(browser);await runPoolCatalogueRecovery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_POOL_DELETE==='1'){await runPoolDeletionSafety(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_POOL_SETUP_JOURNEYS==='1'){await runScenicPoolCreation(browser);await runPoolCatalogueRecovery(browser);for(const [name,run] of imageFeedsCases){await withFixture(browser,run);console.log(`PASS: ${name}`);}await runFeedSourceSettlementRaces(browser);await runFeedSourceSetup(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_LOCATION_DRAFT==='1'){await runManualLocationDraftControl(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_VISION_SECRET==='1'){await runVisionSecretPrivacy(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_VISION_TIMEOUT==='1'){await runVisionModelSaveTimeout(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_VISION_RECEIPT==='1'){await runVisionModelReceiptOrdering(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_VISION_SETTINGS==='1'){await runVisionSettingsAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GENERAL_RANGE==='1'){await runGeneralRangeAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DECK_PHOTO_ACCESS==='1'){await runDeckPhotoControlAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_MOOD_CHOICE==='1'){await runMoodChoiceAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DIRECT_PHOTO_ACCESS==='1'){await runDirectPhotoControlAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_ADMIN_NAV==='1'){await runAdminNavigationAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_MANUAL_LOCATION==='1'){await runManualLocationAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GENERAL_SWITCHES==='1'){await runGeneralSwitchAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_BADGE_DUPLICATES==='1'){await runBadgeDuplicateSafety(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_PHOTO_EDIT_SAVE==='1'){await runPhotoEditSaveSafety(browser);await runDeckPhotoControlAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_WEATHER_LOCATION_SAVE==='1'){for(const [name,run,options] of weatherCases){await withFixture(browser,run,landscapePhotos(),options);console.log(`PASS: ${name}`);}await runWeatherLocationSaveSafety(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_WIDGET_SWITCHES==='1'){await runWidgetSwitchAccessibility(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DISPLAY_PREFERENCES==='1'){for(const [name,run] of unratedPlaybackCases){await withFixture(browser,run);console.log(`PASS: ${name}`);}for(const [name,run,photos] of blueLightCases){await withFixture(browser,run,photos);console.log(`PASS: ${name}`);}return;}
    if(process.env.LUMINA_TEST_ONLY_WIDGET_ADJACENT==='1'){for(const [name,run,options] of weatherCases){await withFixture(browser,run,landscapePhotos(),options);console.log(`PASS: ${name}`);}for(const [name,run,photos] of blueLightCases){await withFixture(browser,run,photos);console.log(`PASS: ${name}`);}await runNewsMoodSettings(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_NEWS_MOOD==='1'){await runNewsMoodSettings(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GOOGLE_SETUP==='1'){await runGooglePickerSetupUX(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SCENIC_CATEGORY_LAYOUT==='1'){await runScenicCategoryLayout(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SOURCE_COMPACT==='1'){await runCompactSourceEditors(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SOURCE_DUPLICATES==='1'){await runSourceDuplicateSafety(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SOURCE_SETUP==='1'){await runFeedSourceSettlementRaces(browser);await runFeedSourceSetup(browser);return;}
    if (process.env.LUMINA_TEST_ONLY_ROTATION === '1') {
      for (const [name, run, photos] of cases.slice(0, 6)) { await withFixture(browser, run, photos); console.log(`PASS: ${name}`); }
      return;
    }
    if(process.env.LUMINA_TEST_ONLY_GALLERY_THUMBNAILS==='1'){await runGalleryThumbnails(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_DUPLICATE_LABELS==='1'){await runGalleryDuplicateLabels(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_SOURCE==='1'){await runGallerySourceFilter(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_SOURCE_ENTRY==='1'){await runGallerySourceEntry(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_MATCHING_SELECTION==='1'){await runGalleryMatchingSelection(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_MULTI_LOCAL_APPEND==='1'){await runMultiLocalAppend(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_MULTI_LOCAL_CREATE==='1'){await runMultiLocalCreate(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_LOCAL_MANUAL_FEED==='1'){await runLocalManualFeed(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GOOGLE_MISSING_REPLACEMENT==='1'){await runGoogleMissingReplacement(browser);await runGoogleReplacementSourceGuards(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_MISSING_GOOGLE_CLEANUP==='1'){await runMissingGoogleCleanup(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_MANUAL_FEEDS==='1'){await runGalleryManualFeeds(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_COMMENT_PRESENCE==='1'){await runGalleryCommentPresence(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_SCORE_RANGE==='1'){await runGalleryScoreRange(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_IMAGE_RETRY==='1'){await runGalleryImageRetry(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_INSPECTOR==='1'){await runGalleryInspector(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_RECONCILE_GUARDS==='1'){await runCurationReconciliationGuards(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_PENDING_CURATION==='1'){await runPendingCurationRefresh(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DIRECT_CURATION==='1'){await runDirectQuickRating(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_QUICK_RATING==='1'){await runGalleryQuickRating(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_BATCH_RATING==='1'){await runGalleryBatchRating(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_CURATION_EDIT==='1'){await runGalleryCurationEdit(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_COMMENTS==='1'){await runGalleryComments(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_COMMENTS==='1'){
      for(const [name,run,photos] of commentCases){await withFixture(browser,run,photos||landscapePhotos());console.log(`PASS: ${name}`);}return;
    }
    if(process.env.LUMINA_TEST_ONLY_DECK_COMPACT==='1'){await runDeckCompactHierarchy(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DUPLICATE_CURATION==='1'){await runDuplicateCuration(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_OCCURRENCE_EDITOR==='1'){await runOccurrenceEditor(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DECK==='1'){await runRatingDeckCuration(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_DECK_BASELINE==='1'){await runDeckSelectionAndFailure(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_WEATHER_RACES==='1'){await runWeatherReceiptRaces(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_WEATHER_PANEL==='1'){await runWeatherPanelContinuity(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_POLISH==='1'){await runIndoorPolish(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_REFRESH==='1'){await runIndoorRefresh(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SPARKLINE==='1'){await runIndoorSparkline(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SELECTION==='1'){await runSelectionGallery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_CURATION==='1'){await runCurationGallery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_ORIENTATION==='1'){await runGalleryOrientation(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_ADDED==='1'){await runGalleryAddedSort(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_SCOPES==='1'){await runScopedGallery(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_PERFORMANCE==='1'){await runGalleryLargePerformance(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_BROWSE==='1'){await runGalleryExperience(browser);return;}
    if(process.env.LUMINA_GALLERY_PROTOTYPES==='1'){await runGalleryPrototypes(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_GALLERY_UX==='1'){await runGalleryUx(browser);return;}
    if(process.env.LUMINA_TEST_ONLY_HEADER==='1'){await runHeaderCase(browser);return;}
    if (process.env.LUMINA_TEST_ONLY_NOOP_TIMER === '1') {
      for (const [name, run, photos] of cases.slice(0, 2)) {
        await withFixture(browser, run, photos); console.log(`PASS: ${name}`);
      } return;
    }
    if (process.env.LUMINA_TEST_ONLY_RECONNECT_TIMER === '1') {
      for (const [name, run, photos] of cases.slice(2, 5)) {
        await withFixture(browser, run, photos); console.log(`PASS: ${name}`);
      }
      return;
    }
    const otherFocused = ['OVERLAY','UNRATED','FEEDS','GALLERY','BLUE_LIGHT','TRENDS']
      .some(name => process.env[`LUMINA_TEST_ONLY_${name}`] === '1');
    if (!otherFocused) { await runAdminNavigationAccessibility(browser); await runDirectPhotoControlAccessibility(browser); await runMoodChoiceAccessibility(browser); await runDeckPhotoControlAccessibility(browser); await runGeneralRangeAccessibility(browser); }
    if (!otherFocused || process.env.LUMINA_TEST_ONLY_FORECAST === '1') {
      for(const [name,run,options] of forecastCases){
        await withFixture(browser,run,landscapePhotos(),options());console.log(`PASS: ${name}`);
      }
    }
    if(process.env.LUMINA_TEST_ONLY_FORECAST==='1')return;
    for(const [name,run,photos,options] of overlayCases){
      await withFixture(browser,run,photos,options());console.log(`PASS: ${name}`);
    }
    if(process.env.LUMINA_TEST_ONLY_OVERLAY==='1')return;
    for (const [name, run] of unratedPlaybackCases) {
      await withFixture(browser,run);
      console.log(`PASS: ${name}`);
    }
    if(process.env.LUMINA_TEST_ONLY_UNRATED === '1')return;
    for (const [name, run] of imageFeedsCases) {
      await withFixture(browser, run);
      console.log(`PASS: ${name}`);
    }
    if (process.env.LUMINA_TEST_ONLY_FEEDS === '1') return;
    for (const [name, run, photos, options] of galleryCases) {
      await withFixture(browser, run, photos, options);
      console.log(`PASS: ${name}`);
    }
    if (process.env.LUMINA_TEST_ONLY_GALLERY === '1') return;
    for (const [name,run,photos] of blueLightCases) {
      await withFixture(browser,run,photos);
      console.log(`PASS: ${name}`);
    }
    if (process.env.LUMINA_TEST_ONLY_BLUE_LIGHT === '1') return;
    for (const [name,run,options] of environmentTrendCases) {
      await withFixture(browser,run,landscapePhotos(),options());
      console.log(`PASS: ${name}`);
    }
    if (process.env.LUMINA_TEST_ONLY_TRENDS === '1') return;
    for (const [name, run, photos, options] of cases) {
      await withFixture(browser, run, photos, options);
      console.log(`PASS: ${name}`);
    }
    console.log(`${cases.length} slideshow browser regressions passed.`);
    await runOfflineSlideshow(browser);
    await runMediaLogPrivacy(browser);
    await runPhotoBootstrapSafety(browser);
    for (const [name, run, options] of cursorCases) {
      await withFixture(browser, run, landscapePhotos(), options);
      console.log(`PASS: ${name}`);
    }
    console.log(`${cursorCases.length} cursor browser regressions passed.`);
    for (const [name, run, options] of weatherCases) {
      await withFixture(browser, run, landscapePhotos(), options);
      console.log(`PASS: ${name}`);
    }
    console.log(`${weatherCases.length} weather-location browser regressions passed.`);
    for (const [name, run, photos] of commentCases) {
      await withFixture(browser, run, photos || landscapePhotos());
      console.log(`PASS: ${name}`);
    }
    console.log(`${commentCases.length} private comment browser regressions passed.`);
    for (const [name, run] of policyCases) {
      await withFixture(browser, run);
      console.log(`PASS: ${name}`);
    }
    console.log(`${policyCases.length} pool policy browser regressions passed.`);
    await runHeaderCase(browser);
    await runGalleryUx(browser);
    await runGalleryExperience(browser);
    await runGalleryThumbnails(browser);
    await runGalleryImageRetry(browser);
    await runGalleryInspector(browser);
    await runScenicPoolCreation(browser);
    await runPoolCatalogueRecovery(browser);
    await runEnvironmentAdminRecovery(browser);
    await runRecrawlFeedback(browser);
    await runRemoteConsentGuardProbe(browser);
    await runVisionSettingsAccessibility(browser);
    await runVisionSecretPrivacy(browser);
    await runVisionModelSaveTimeout(browser);
    await runVisionModelReceiptOrdering(browser);
    await runDashboardFallbackAccess(browser);
    await runSplitCropSave(browser);
    await runDashboardLayoutSave(browser);
    await runDashboardControlsAccessibility(browser);
    await runDashboardFeedThemeAccessibility(browser);
    await runBadgeDuplicateSafety(browser);
    await runWeatherLocationSaveSafety(browser);
    await runRecrawlReceiptOrdering(browser);
    await runNewsMoodSettings(browser);
    await runSourceDuplicateSafety(browser);
    await runFeedSourceSettlementRaces(browser);
    await runFeedSourceSetup(browser);
    await runImageFeedsBlockedStorage(browser);
    await runGalleryOrientation(browser);
    await runGoogleMissingReplacement(browser);
    await runGoogleReplacementSourceGuards(browser);
    await runGalleryAddedSort(browser);
    await runScopedGallery(browser);
    await runCurationGallery(browser);
    await runSelectionGallery(browser);
    await runIndoorSparkline(browser);
    await runIndoorRefresh(browser);
    await runIndoorPolish(browser);
    await runWeatherPanelContinuity(browser);
    await runWeatherReceiptRaces(browser);
    await runGalleryComments(browser);
    await runGalleryBatchRating(browser);
    await runGalleryCurationEdit(browser);
    await runDeckSelectionAndFailure(browser,'selection');
    await runDeckSelectionAndFailure(browser,'failure');
    await runRatingDeckCuration(browser);
    await runDirectQuickRating(browser);
    await runPendingCurationRefresh(browser);
    await runCurationReconciliationGuards(browser);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
