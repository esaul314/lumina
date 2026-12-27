// Offline composition/resource-boundary regressions. The primary fixture is
// closed; badge composition below adds only task-owned files/loopback listeners.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const tags = Object.freeze({ isNight: false, isRain: true, isSunny: false, isCloudy: true, isSnowy: false });
const photos = count => Array.from({ length: count }, (_, i) => ({ url: `photo-${i}`, title: `Title ${i}` }));
const quiet = { log() {}, warn() {}, error() {} };
const fixtureStatePublisher = (io, state) => require('./statePublisher.js').createStatePublisher({
  io, readSnapshot: () => require('./domain/snapshot.js').publicSnapshot(state)
});
// ponytail: reuse the existing client projection directly rather than duplicate its logic.
const loadJobStatus = () => import('data:text/javascript,' + encodeURIComponent(
  fs.readFileSync(path.join(__dirname, '../client/src/state/jobStatus.js'), 'utf8')
));

function loadIsolated(filename, dependencies, globals = {}, onImport = () => {}, asMain = false) {
  const module = { exports: {} };
  const requireFixture = request => {
    onImport(request);
    assert.ok(Object.hasOwn(dependencies, request), `Unexpected dependency: ${request}`);
    return dependencies[request];
  };
  requireFixture.main = asMain ? module : undefined;
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', ...Object.keys(globals)], { filename })(
    module, requireFixture, ...Object.values(globals)
  );
  return module.exports;
}
// App is executed with closed fixture imports, fake timers and the actual vision
// job module. No private config load, history DB, provider or service is touched.
function appFixture(mode, { historyEnabled = false, failAt = {}, realTransport = false, port, collectionWriter, weatherService = {}, sentimentService = {}, environmentRefreshFactory, initialState, snapshotLoader, environmentSettings, environmentRead, historyStore, curationCodec = {}, consoleSink = quiet, visionRestriction, realApp = false, realEnvironment = false, initialEcowitt, extraEnv = {}, googleIdentityReader, googleCacheInspector, googleAdapter, routeAdapter, activeCategoriesLoader, activeCategoryWriter, activeCategoryRead, manualDispatch, realPlayback = false, realDispatcher = false, recrawlModule, crawlFn, visionAnalyze, writerOwner = () => {}, envOnConfigImport = {}, dotenvFile, kioskRuntime, kioskFactory, idleFactory, manualStoreAdapter, commentStore } = {}) {
  const captured = {}, timers = [], intervals = [], effects = [], calls = [], imports = [], history = [];
  const hit = name => { calls.push(name); failAt[name]?.(); };
  const state = initialState ?? {};
  const collections = { A: photos(1) };
  const processFixture = { env: { NODE_ENV: mode, ...extraEnv } };
  const vision = loadIsolated(path.join(__dirname, 'jobs/visionAnalysis.js'), {
    './jobService.js': require('./jobs/jobService.js'), '../utils/asyncReduce.js': require('./utils/asyncReduce.js')
  }, { process: processFixture, console: quiet });
  const capture = (name, result) => options => { captured[name] = options; return result; };
  const noop = () => {};
  const express = require('express');
  const fixtureFs = { ...fs, readFileSync: (file, ...args) => {
    if (file !== path.join(__dirname, '../active_categories.json')) return fs.readFileSync(file, ...args);
    if (activeCategoryRead) return activeCategoryRead();
    throw Object.assign(new Error('No saved selection in fixture.'), { code: 'ENOENT' });
  } };
  const app = realApp ? express() : { use: noop };
  let io = { engine: { use: noop }, emit: (...args) => effects.push(['emit', ...args]), close: async () => hit('io.close') };
  const server = realTransport
    ? require('node:http').createServer(realApp ? app : (_request, response) => response.end('fixture'))
    : Object.assign(new (require('node:events').EventEmitter)(), { listening: false });
  const nativeListen = realTransport ? server.listen.bind(server) : null;
  const nativeClose = realTransport ? server.close.bind(server) : null;
  const nativeCloseConnections = realTransport ? server.closeAllConnections.bind(server) : null;
  server.listen = (...args) => {
    hit('listen');
    if (realTransport) return nativeListen(args[0], '127.0.0.1', args.at(-1));
    server.listening = true;
    if (typeof args.at(-1) === 'function') args.at(-1)();
    return server;
  };
  server.close = callback => {
    hit('http.close');
    if (realTransport) return nativeClose(callback);
    server.listening = false; callback?.(); return server;
  };
  server.closeAllConnections = () => { hit('http.connections.close'); nativeCloseConnections?.(); };
  const dispatcher = { dispatchCommand: manualDispatch ?? noop, broadcastStateSync: noop, refreshSnapshot: noop };
  const activeFeed = { getActiveCategories: () => ['A'], refreshActiveFeedIfIncluded: categories => effects.push(['refresh', categories]) };
  const fakeJob = { getLatestJob: () => null };
  const dependencies = {
    express: Object.assign(() => app, { json: realApp ? express.json : noop, static: realApp ? () => (_req, _res, next) => next() : noop }), compression: require('compression'), 'node:zlib': require('node:zlib'), fs: fixtureFs, http: { createServer: () => server },
    'socket.io': { Server: function (_server, options) { if (realTransport) io = new (require('socket.io').Server)(server, options); return io; } }, './accessBoundary.js': require('./accessBoundary.js'), path, os: { networkInterfaces: () => ({}) },
    './config/configLoader.js': { port: port ?? (realTransport ? 0 : undefined), sensorHistory: { enabled: historyEnabled }, ecowitt: initialEcowitt }, './config/env.js': { readEnvVar: () => '', persistEnvVars: entries => effects.push(['persist-env', entries]), declaredOwnerSettings: {} },
    './jobs/recrawl.js': recrawlModule ?? { createRecrawlJobService: capture('recrawl', fakeJob), executeRecrawlPass: capture('recrawlPass', Promise.resolve()) },
    './jobs/jobService.js': require('./jobs/jobService.js'),
    './jobs/visionAnalysis.js': {
      createImageAnalysisRunner: options => { captured.runnerOptions = options; captured.runner = vision.createImageAnalysisRunner({ ...options, analysisRestricted: visionRestriction ?? options.analysisRestricted }); return captured.runner; },
      createVisionAnalysisJobService: capture('manual', fakeJob)
    },
    './services/photoComments.js': { inspectPhotoCommentSource: require('./services/photoComments.js').inspectPhotoCommentSource, createPhotoCommentStore: capture('comments', commentStore ?? { read: () => ({ key: 'url:fixture', comment: '', precondition:'exact-comment-v1', generation:'a'.repeat(64) }), write: (_photo, comment, expected, generation) => { assert.equal(typeof expected,'string'); captured.commentExpected=expected; captured.commentGeneration=generation; return { key: 'url:fixture', comment, generation }; } }) },
    './config/state.js': { screensaverState: state, buildFeedConfigsFromKeywords: () => ({}) },
    './config/collections.js': { defaultCuratedCollections: collections, saveCuratedCollections: collectionWriter ?? ((...args) => effects.push(['persist', ...args])) },
    './config/collectionsCodec.js': { hasDuplicateCollectionUrls:require('./config/collectionsCodec.js').hasDuplicateCollectionUrls,
      ...curationCodec, loadCollectionsSnapshot: snapshotLoader ?? (() => ({ collections, persistedState: { visionConfig: { apiUrl: 'https://vision.example.test' } } })) },
    './config/activeCategories.js': activeCategoryWriter
      ? { ...require('./config/activeCategories.js'), loadActiveCategories: activeCategoriesLoader ?? (() => ['A']), saveActiveCategories: activeCategoryWriter }
      : { loadActiveCategories: activeCategoriesLoader ?? (() => ['A']), normalizeActiveCategories: require('./config/activeCategories.js').normalizeActiveCategories, createActiveCategoryDispatcher: ({ dispatchCommand }) => dispatchCommand },
    './domain/dispatch.js': { createDomainDispatcher: options => {
      captured.domain=options;
      if (realDispatcher) { captured.actualDispatcher=require('./domain/dispatch.js').createDomainDispatcher(options); return captured.actualDispatcher; }
      return dispatcher;
    } },
    './domain/poolRetention.js': { applyPoolPolicy: () => values => values },
    './domain/crawlRebase.js': require('./domain/crawlRebase.js'),
    './domain/selectors.js': realPlayback ? require('./domain/selectors.js') : { selectSmartPhotoFromFeed: options => require('./domain/selectors.js').selectSmartPhotoFromFeed({ ...options, rng: () => 0.3 }), getPhotoByUrl: require('./domain/selectors.js').getPhotoByUrl, buildBalancedFeed: ({ collections: values }) => values.A },
    'node:util': require('node:util'), 'node:crypto': require('node:crypto'),
    './domain/photoCuration.js': require('./domain/photoCuration.js'), './config/atomicFile.js': require('./config/atomicFile.js'),
    './domain/manualFeedIdentity.js': require('./domain/manualFeedIdentity.js'),
    './domain/googlePhotoProxy.js': require('./domain/googlePhotoProxy.js'),
    './domain/occurrenceCuration.js': require('./domain/occurrenceCuration.js'),
    './statePublisher.js': require('./statePublisher.js'),
    './domain/snapshot.js': { syncLegacySnapshot: (...args) => effects.push(['snapshot', ...args]), publicSnapshot: require('./domain/snapshot.js').publicSnapshot },
    './runtime/writerOwnership.js': { acquireWriterOwnership: writerOwner },
    './runtime/occurrencePublication.js': require('./runtime/occurrencePublication.js'),
    './runtime/activeFeed.js': { createActiveFeedRuntime: () => activeFeed, splitCategorySelection: require('./runtime/activeFeed.js').splitCategorySelection },
    './runtime/poolSchedule.js': { createPoolScheduleRuntime: () => ({ start: () => hit('pool.start'), stop: () => hit('pool.stop') }) },
    './runtime/environmentRefresh.js': { createEnvironmentRefreshRuntime: options => {
      captured.daily = options;
      return environmentRefreshFactory ? environmentRefreshFactory(options)
        : { updateFeedsDaily: async () => {}, updateServerWeather: noop, updateNewsSentiment: noop };
    } },
    './runtime/idleDaemon.js': { createIdleDaemonRuntime: options => idleFactory?.(options) ?? ({ notifyActivity: noop, start: () => hit('idle.start'), stop: () => hit('idle.stop') }) },
    './runtime/kioskControl.js': { createKioskControlRuntime: options => kioskFactory?.(options) ?? kioskRuntime ?? ({ getRuntimeContext: () => ({}), killKioskBrowser: () => hit('kiosk.stop') }) },
    './services/system.js': {}, './services/weather.js': weatherService, './services/googlePhotos.js': googleAdapter ?? { isGooglePhotoProxyUrl:value=>Boolean(require('./services/googlePhotosCache.js').getGooglePhotoMediaItemId(value)), getCachedMediaItems: options => { captured.googleReadOptions=options; failAt.googleCacheRead?.(); return []; }, getCachedMediaItemsForIdentity: googleIdentityReader, inspectLocalMedia: googleCacheInspector },
    './services/sentiment.js': sentimentService, './services/ecowitt.js': { createEcowittRuntime: capture('ecowitt', {}) }, './services/sensorHistory.js': { ...require('./services/sensorHistory.js'), createSensorHistoryStore: options => { hit('history.open'); history.push(options); return historyStore ?? { close: () => hit('history.close'), record: () => hit('history.record') }; } },
    './config/localSettings.js': { saveLocalConfigPatch: options => effects.push(['config.save', options.patch]) },
    './services/sensorPlatform.js': { createSensorPlatform: () => ({
      read: async () => environmentRead?.(), start: () => hit('sensor.start'), stop: () => hit('sensor.stop'),
      describe: () => [{ id: 'ecowitt-local-http' }], validateSettings: () => ({ valid: true }),
      updateSettings: (_adapter, settings) => { effects.push(['sensor.update', settings]); return { valid: true }; }
    }) },
    './domain/environmentSettings.js': realEnvironment ? require('./domain/environmentSettings.js')
      : { normalizeEnvironmentSettings: () => environmentSettings ?? ({}), toRuntimeSettings: () => ({}) },
    './services/crawler.js': { crawlAllCollections: crawlFn }, './utils/fn.js': require('./utils/fn.js'),
    './services/vision.js': { analyzeImageContent: visionAnalyze ?? (async (...args) => { effects.push(['analyze', ...args]); return tags; }) },
    './routes.js': routeAdapter ?? (realEnvironment && realApp
      ? options => { captured.routes = options; return require('./routes.js')(options); }
      : capture('routes')), './sockets.js': capture('sockets'),
    './services/manualFeedStore.js': manualStoreAdapter ?? require('./services/manualFeedStore.js'),
    './services/manualFeedService.js': require('./services/manualFeedService.js'),
    './manualFeedRoutes.js': require('./manualFeedRoutes.js')
  };
  // The direct-dotenv cases load the real environment owner against only a disposable file.
  if (dotenvFile) {
    const envPath = path.join(__dirname, 'config/env.js');
    const dotenv = { config: options => {
      assert.equal(path.resolve(options.path), path.resolve(dotenvFile), 'environment module uses the disposable project');
      return require('dotenv').config({ ...options, processEnv: processFixture.env });
    } };
    dependencies['./config/env.js'] = loadIsolated(envPath, { fs, path, dotenv }, {
      __dirname: path.join(path.dirname(dotenvFile), 'server/config'), process: processFixture
    });
  }
  const exports = loadIsolated(path.join(__dirname, 'app.js'), dependencies, {
    process: processFixture, console: consoleSink, __dirname,
    setTimeout: (fn, delay) => { const handle = { fn, delay }; timers.push(handle); return handle; },
    setInterval: (fn, delay) => { const handle = { fn, delay }; intervals.push(handle); return handle; },
    clearTimeout: handle => { hit('timeout.clear'); handle.cleared = true; },
    clearInterval: handle => { hit('interval.clear'); handle.cleared = true; }
  }, request => {
    imports.push(request);
    if (request === './config/configLoader.js' || request === './config/env.js') {
      if (dotenvFile) require('dotenv').config({ path: dotenvFile, processEnv: processFixture.env, quiet: true });
      Object.entries(envOnConfigImport).forEach(([key, value]) => { processFixture.env[key] ??= value; });
    }
  });
  return { exports, captured, timers, intervals, effects, state, calls, imports, history };
}

test('sensor catalogue rejects flat updates before runtime or persistence and retains loaded settings', () => {
  const h = appFixture('test', { realEnvironment: true, initialEcowitt: {
    enabled: true, baseUrl: 'http://fixture.local', units: { temperature: 'F' }
  } });
  h.exports.createApplication();
  const { getEnvironmentSettings, updateEnvironmentSettings } = h.captured.routes;
  const before = getEnvironmentSettings();
  assert.equal(before.devices[0].baseUrl, 'http://fixture.local');
  assert.equal(before.units.temperature, 'F');
  for (const payload of [{ enabled: false }, { devices: null, activeDeviceId: null }, { devices: [] },
    { devices: [null], activeDeviceId: null }, { ...before, activeDeviceId: 'missing' },
    { ...before, units: { temperature: { x: 1 } } }]) {
    const result = updateEnvironmentSettings(payload);
    assert.equal(result.valid, false);
    assert.deepEqual(getEnvironmentSettings(), before);
    assert.deepEqual(h.effects, []);
  }
  const next = { ...before, activeDeviceId: null, units: { ...before.units, temperature: 'C' } };
  assert.equal(updateEnvironmentSettings(next).valid, true);
  assert.equal(getEnvironmentSettings().activeDeviceId, null);
  assert.equal(getEnvironmentSettings().devices[0].baseUrl, 'http://fixture.local');
  assert.equal(getEnvironmentSettings().units.temperature, 'C');
  assert.deepEqual(h.effects.map(([type]) => type), ['sensor.update', 'config.save']);
});

test('real HTTP rejects flat sensor update without changing runtime or persisted config', async () => {
  const h = appFixture('test', { realEnvironment: true, realApp: true, realTransport: true, port: 0,
    initialEcowitt: { enabled: true, baseUrl: 'http://fixture.local', units: { temperature: 'F' } } });
  const application = h.exports.createApplication();
  await new Promise(resolve => application.server.listen(0, resolve));
  try {
    const base = `http://127.0.0.1:${application.server.address().port}`;
    const headers = { Origin: base, 'Content-Type': 'application/json' };
    const before = await (await fetch(`${base}/api/environment/settings`, { headers })).json();
    for (const payload of [{ enabled: false }, { devices: [null], activeDeviceId: null },
      { ...before, activeDeviceId: 'missing' }, { ...before, units: { temperature: null } }]) {
      const invalid = await fetch(`${base}/api/environment/settings`, { method: 'POST', headers,
        body: JSON.stringify(payload) });
      assert.equal(invalid.status, 400);
      assert.deepEqual(await (await fetch(`${base}/api/environment/settings`, { headers })).json(), before);
      assert.deepEqual(h.effects, []);
    }
    const updated = await fetch(`${base}/api/environment/settings`, { method: 'POST', headers,
      body: JSON.stringify({ ...before, activeDeviceId: null }) });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).settings.activeDeviceId, null);
    assert.deepEqual(h.effects.map(([type]) => type), ['sensor.update', 'config.save']);
  } finally {
    application.server.closeAllConnections();
    await new Promise(resolve => application.server.close(resolve));
  }
});

test('app binds and exports the same runner for daily, recrawl and manual callbacks and reads config live', async () => {
  const { exports, captured, timers, effects, state } = appFixture('test');
  const trigger = exports.createApplication().triggerImageAnalysisBackground;
  assert.equal(trigger, captured.runner);
  for (const caller of ['daily', 'recrawl', 'manual']) assert.equal(captured[caller].triggerImageAnalysisBackground, trigger);
  await captured.domain.runCrawler({ categories: ['A'] });
  assert.equal(captured.recrawlPass.triggerImageAnalysisBackground, trigger);
  const replacement = { apiUrl: 'https://replacement.example.test' };
  state.visionConfig = replacement;
  assert.equal(captured.runnerOptions.getVisionConfig(), replacement);
  Object.defineProperty(state, 'visionConfig', { get() { throw new Error('Test guard must precede config reads'); } });
  assert.equal(await trigger({ requireConfigured: true }), undefined);
  assert.equal(await trigger(), undefined);
  assert.deepEqual(timers, []);
  assert.deepEqual(effects, [], 'NODE_ENV=test must suppress real analysis and every downstream effect');
});

test('bootstrap analysis is restricted before any provider or persistence effect', async () => {
  const { exports, timers, effects } = appFixture('production');
  exports.createApplication().startServer();
  const startup = timers.filter(({ delay }) => delay === 10000);
  assert.equal(startup.length, 1);
  startup[0].fn();
  await new Promise(setImmediate);
  assert.deepEqual(effects, []);
});

test('startup background analysis failure logs no exception details', async () => {
  const errors = [];
  const h = appFixture('production', {
    collectionWriter: () => { throw new Error('https://fixture.invalid/photo?token=SYNTHETIC_SECRET'); },
    consoleSink: { ...quiet, error: (...args) => errors.push(args) }, visionRestriction: false
  });
  const app = h.exports.createApplication();
  try {
    app.startServer();
    h.timers.find(({ delay }) => delay === 10000).fn();
    await new Promise(setImmediate);
    assert.deepEqual(errors, [['Error in initial background image analysis.']]);
  } finally {
    await app.stopServer();
  }
});

test('malformed collections do not disclose parse details at startup or daily timestamp check', () => {
  const malformed = '{"key":SECRET42}';
  let parseError;
  try { JSON.parse(malformed); } catch (error) { parseError = error; }
  assert.match(parseError.message, /SECRET42/);
  const errors = [], warnings = [];
  appFixture('test', {
    snapshotLoader: () => ({ collections: { A: photos(1) }, persistedState: {}, parseError }),
    consoleSink: { ...quiet, error: (...args) => errors.push(args) }
  }).exports.createApplication();
  const { readLastUpdatedTimestamp } = require('./runtime/environmentRefresh.js');
  assert.equal(readLastUpdatedTimestamp({ jsonPath: 'fixture', fsImpl: {
    existsSync: () => true, readFileSync: () => malformed
  }, log: { warn: (...args) => warnings.push(args) } }), 0);
  assert.equal(errors.length, 1);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify([errors, warnings]), /SECRET42/);
});


test('app module exposes only an explicit factory without construction', () => {
  const imports = [];
  const api = loadIsolated(path.join(__dirname, 'app.js'), {}, {}, name => imports.push(name));
  assert.deepEqual(Object.keys(api), ['createApplication']);
  assert.equal(typeof api.createApplication, 'function');
  assert.deepEqual(imports, [], 'bare import must not construct an application');
});

test('explicit construction defers owned history, daemon schedules and listening until start', () => {
  const h = appFixture('production', { historyEnabled: true });
  assert.deepEqual(h.imports, [], 'the bare app module is effect-free');
  const application = h.exports.createApplication();
  assert.ok(h.imports.includes('./services/googlePhotos.js'), 'source adapters are constructed explicitly, not advertised as pure');
  assert.equal(application.server.listening, false);
  assert.deepEqual(h.timers, []);
  assert.deepEqual(h.intervals, []);
  assert.deepEqual(h.history, []);
  assert.deepEqual(h.calls, []);
  application.startServer();
  assert.equal(h.history.length, 1);
  assert.deepEqual(h.timers.map(({ delay }) => delay), [3000, 5000, 5000, 10000]);
  assert.deepEqual(h.intervals.map(({ delay }) => delay), [900000, 1800000, 14400000]);
  assert.deepEqual(h.calls, ['listen', 'history.open', 'idle.start', 'pool.start', 'sensor.start']);
  assert.equal(application.server.listening, true);
});

test('test-mode start still creates no owned timer, history store, poller or listener', () => {
  const h = appFixture('test', { historyEnabled: true });
  const application = h.exports.createApplication();
  application.startServer();
  assert.deepEqual([h.timers, h.intervals, h.history, h.calls], [[], [], [], []]);
  assert.equal(application.server.listening, false);
});

test('native executable constructs exactly one explicit application', () => {
  const calls = [], signals = [];
  let constructed = 0;
  const application = { server: { on: name => calls.push('server:' + name) },
    startServer: () => calls.push('start'), stopServer: async () => {} };
  const api = { ...application, createApplication: () => { constructed++; return application; } };
  loadIsolated(path.join(__dirname, '../server.js'), { './server/app.js': api },
    { process: { once: name => signals.push(name) }, console: quiet }, () => {}, true);
  assert.equal(constructed, 1, 'direct execution uses one explicit application');
  assert.deepEqual(signals, ['SIGTERM', 'SIGINT']);
  assert.deepEqual(calls, ['server:error', 'start']);
});

test('server executable import is inert', () => {
  const imports = [], calls = [], signals = [];
  const app = { startServer: () => calls.push('start'), stopServer: async () => {},
    server: { on: () => calls.push('server-listener') } };
  const value = loadIsolated(path.join(__dirname, '../server.js'), { './server/app.js': app },
    { process: { once: name => signals.push(name) }, console: quiet }, name => imports.push(name));
  assert.deepEqual(imports, [], 'an import must not load the application');
  assert.deepEqual(calls, [], 'an import must not start or attach to a server');
  assert.deepEqual(signals, [], 'an import must not register process handlers');
  assert.deepEqual(value, {}, 'the executable is not an application facade');
});

test('typed consumers retain concrete explicit application contracts', () => {
  const ts = require('typescript');
  const filename = path.resolve(__dirname, '../facade-consumer.fixture.ts');
  const source = [
    "import app = require('./server/app.js');",
    'const factory = app.createApplication;',
    'const instance = factory();',
    'const start: () => void = instance.startServer;',
    'const stop: () => Promise<void> = instance.stopServer;',
    'const tag = instance.tagPhotosWithKeywords;',
    '// @ts-expect-error The zero-argument start contract must not degrade to any.',
    "instance.startServer('unexpected');",
    '// @ts-expect-error The module no longer exposes a singleton start function.',
    'app.startServer();'
  ].join('\n');
  const options = { allowJs: true, checkJs: false, strict: true, noEmit: true, skipLibCheck: true,
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16 };
  const host = ts.createCompilerHost(options), read = host.readFile.bind(host), exists = host.fileExists.bind(host);
  host.readFile = name => path.resolve(name) === filename ? source : read(name);
  host.fileExists = name => path.resolve(name) === filename || exists(name);
  const program = ts.createProgram([filename], options, host);
  const allDiagnostics = ts.getPreEmitDiagnostics(program);
  assert.deepEqual(allDiagnostics.filter(error => !error.file).map(error => ts.flattenDiagnosticMessageText(error.messageText, ' ')), []);
  const diagnostics = allDiagnostics.filter(error => error.file && path.resolve(error.file.fileName) === filename);
  assert.deepEqual(diagnostics.map(error => ts.flattenDiagnosticMessageText(error.messageText, ' ')), []);
});


const flush = () => new Promise(setImmediate);
const sourceEntrypoint = (h, process) => {
  let application;
  loadIsolated(path.join(__dirname, '../server.js'), {
    './server/app.js': { createApplication: () => (application = h.exports.createApplication()) }
  }, { process, console: quiet }, () => {}, true);
  return application;
};

test('start is idempotent and concurrent stop joins unconditional owned teardown', async () => {
  const h = appFixture('production', { historyEnabled: true }), app = h.exports.createApplication();
  app.startServer(); app.startServer();
  for (const name of ['history.open', 'idle.start', 'pool.start', 'sensor.start', 'listen']) {
    assert.equal(h.calls.filter(call => call === name).length, 1, name);
  }
  assert.equal(h.timers.length, 4); assert.equal(h.intervals.length, 3);
  const one = app.stopServer(), two = app.stopServer(); assert.equal(one, two); await one;
  assert.ok([...h.timers, ...h.intervals].every(handle => handle.cleared));
  assert.equal(app.server.listening, false);
  for (const name of ['idle.stop', 'pool.stop', 'sensor.stop', 'kiosk.stop', 'history.close', 'io.close', 'http.close']) {
    assert.equal(h.calls.includes(name), true, name);
  }
  await app.stopServer();
  assert.equal(h.calls.filter(call => call === 'history.close').length, 1);
});

test('stop before start never acquires resources and disposal stays terminal without a restart controller', async () => {
  const h = appFixture('production', { historyEnabled: true }), app = h.exports.createApplication();
  await app.stopServer(); await app.stopServer();
  assert.deepEqual([h.timers, h.intervals, h.history], [[], [], []]);
  assert.throws(() => app.startServer(), /stopped.*fresh lifetime/);
  assert.equal(h.calls.includes('listen'), false);
});

for (const stage of ['history.open', 'idle.start', 'pool.start', 'sensor.start', 'listen']) {
  test(`partial startup failure at ${stage} still tears down every owned boundary`, async () => {
    const failure = new Error(stage), h = appFixture('production', { historyEnabled: true,
      failAt: { [stage]: () => { throw failure; } } });
    const app = h.exports.createApplication();
    if (stage === 'listen') assert.throws(() => app.startServer(), error => error === failure);
    else app.startServer(); // Bound callback failures use the shared asynchronous error/cleanup path.
    await app.stopServer();
    assert.ok([...h.timers, ...h.intervals].every(handle => handle.cleared));
    assert.equal(app.server.listening, false);
    for (const name of ['idle.stop', 'pool.stop', 'sensor.stop', 'kiosk.stop', 'io.close', 'http.close']) {
      assert.equal(h.calls.includes(name), true, name);
    }
    assert.equal(h.calls.includes('history.close'), !['listen','history.open'].includes(stage));
  });
}

test('cleanup failures cannot skip sibling teardown and remaining resources can be retried', async () => {
  const failed = new Set(), h = appFixture('production', { historyEnabled: true,
    failAt: Object.fromEntries(['interval.clear', 'sensor.stop', 'history.close'].map(name => [name, () => {
      if (!failed.has(name)) { failed.add(name); throw new Error(name); }
    }])) });
  const app = h.exports.createApplication(); app.startServer();
  await assert.rejects(app.stopServer(), error => error instanceof AggregateError && error.errors.length === 3);
  for (const name of ['io.close', 'http.close', 'kiosk.stop', 'idle.stop', 'pool.stop']) assert.equal(h.calls.includes(name), true);
  assert.equal(h.intervals.filter(handle => !handle.cleared).length, 1);
  await app.stopServer();
  assert.ok([...h.timers, ...h.intervals].every(handle => handle.cleared));
  assert.equal(h.calls.filter(name => name === 'history.close').length, 2);
});

test('queued schedules cannot restart an application after a server error', async () => {
  const h = appFixture('production'), app = h.exports.createApplication(); app.startServer();
  const errorHandler = app.server.listeners('error')[0];
  app.server.emit('error', Object.assign(new Error('busy'), { code: 'EADDRINUSE' }));
  await app.stopServer();
  const calls = [...h.calls], count = h.timers.length;
  [...h.timers, ...h.intervals].forEach(({ fn }) => fn());
  errorHandler(Object.assign(new Error('late'), { code: 'EADDRINUSE' }));
  await flush();
  assert.deepEqual(h.calls, calls);
  assert.equal(h.timers.length, count);
  assert.equal(h.timers.some(({ delay }) => delay === 1000), false);
});

test('late sensor callbacks cannot write an already closed history resource', async () => {
  const h = appFixture('production', { historyEnabled: true }), app = h.exports.createApplication();
  app.startServer(); await app.stopServer();
  h.captured.ecowitt.onReading({ indoor: null });
  assert.equal(h.calls.includes('history.record'), false);
});

test('real listener binds before any owned background work begins', async () => {
  const h = appFixture('production', {realTransport:true, historyEnabled:true}), app = h.exports.createApplication();
  try {
    app.startServer();
    assert.deepEqual([h.timers,h.intervals,h.history], [[],[],[]]);
    assert.deepEqual(h.calls, ['listen']);
    await new Promise(resolve => app.server.once('listening', resolve));
    assert.equal(h.calls.includes('history.open'), true);
    for (const name of ['idle.start','pool.start','sensor.start']) assert.equal(h.calls.includes(name), true);
  } finally { await app.stopServer(); }
});

test('real loopback HTTP and Engine.IO handles close idempotently, including keepalive clients', async () => {
  const h = appFixture('production', { realTransport: true, historyEnabled: true }), app = h.exports.createApplication();
  try {
    app.startServer();
    if (!app.server.listening) await new Promise(resolve => app.server.once('listening', resolve));
    const origin = `http://127.0.0.1:${app.server.address().port}`;
    assert.equal(await (await fetch(origin, { signal: AbortSignal.timeout(1000) })).text(), 'fixture');
    const handshake = await fetch(origin + '/socket.io/?EIO=4&transport=polling', { signal: AbortSignal.timeout(1000) });
    assert.match(await handshake.text(), /^0\{/);
    await app.stopServer(); await app.stopServer();
    assert.equal(app.server.listening, false);
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(1000) }));
  } finally { await app.stopServer(); }
});

test('real transport can be stopped immediately during listen startup without leaving a late listener', async () => {
  const h = appFixture('production', { realTransport: true }), app = h.exports.createApplication();
  try {
    app.startServer(); await app.stopServer(); await flush();
    assert.equal(app.server.listening, false);
  } finally { await app.stopServer(); }
});

test('native entrypoint owns signal shutdown', async () => {
  const h = appFixture('production'), signals = new Map(), exits = [];
  const application = sourceEntrypoint(h, { once: (name, fn) => signals.set(name, fn), exit: code => exits.push(code) });
  assert.deepEqual([...signals.keys()], ['SIGTERM', 'SIGINT']);
  signals.get('SIGTERM')(); await flush();
  assert.deepEqual(exits, [0]);
  assert.equal(application.server.listening, false);
  assert.equal(h.calls.includes('io.close'), true);
});

test('native entrypoint exits failed startup only after owned cleanup', async () => {
  const h = appFixture('production', { failAt: { listen: () => { throw new Error('listen failed'); } } }), exits = [];
  sourceEntrypoint(h, { once() {}, exit: code => exits.push([code, h.calls.includes('io.close')]) });
  await flush(); assert.deepEqual(exits, [[1, true]]);
});

test('a fatal asynchronous server error exits through the same native cleanup owner', async () => {
  const h = appFixture('production'), exits = [];
  const application = sourceEntrypoint(h, { once() {}, exit: code => exits.push(code) });
  application.server.emit('error', Object.assign(new Error('fatal'), { code: 'EACCES' }));
  await flush(); assert.deepEqual(exits, [1]); assert.equal(h.calls.includes('io.close'), true);
});

test('a real occupied loopback port refuses a second writer before starting background work', async () => {
  const occupied = require('node:http').createServer((_request, response) => response.end('incumbent'));
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  const h = appFixture('production', { realTransport: true, historyEnabled: true, port: occupied.address().port });
  const app = h.exports.createApplication();
  try {
    const failure = new Promise(resolve => app.server.once('error', resolve));
    app.startServer(); assert.equal((await failure).code, 'EADDRINUSE');
    await app.stopServer(); await flush();
    assert.equal(app.server.listening, false);
    assert.equal(h.calls.filter(name => name === 'listen').length, 1);
    assert.deepEqual([h.timers, h.intervals, h.history], [[], [], []]);
    for (const name of ['history.open','idle.start','pool.start','sensor.start']) assert(!h.calls.includes(name));
    const origin = `http://127.0.0.1:${occupied.address().port}`;
    assert.equal(await (await fetch(origin)).text(), 'incumbent');
  } finally {
    await app.stopServer();
    occupied.closeAllConnections();
    await new Promise(resolve => occupied.close(resolve));
  }
});

test('collection startup distinguishes unreadable files from a genuinely missing file', () => {
  const {loadCollectionsSnapshot} = require('./config/collectionsCodec.js');
  const denied = Object.assign(new Error('synthetic access failure'), {code:'EACCES'});
  const absent = Object.assign(new Error('synthetic missing file'), {code:'ENOENT'});
  const load = fsImpl => loadCollectionsSnapshot({jsonPath:'/synthetic/collection.json',
    defaultCollections:{}, defaultState:{}, buildFeedConfigsFromKeywords:()=>({}), fsImpl});
  const inaccessible = load({readFileSync(){throw denied;}});
  assert.equal(inaccessible.parseError, denied);
  assert.equal(inaccessible.needsInitialFile, undefined);
  const missing = load({readFileSync(){throw absent;}, lstatSync(){throw absent;}});
  assert.equal(missing.needsInitialFile, true);
  assert.equal(missing.parseError, undefined);
  const brokenLink = load({readFileSync(){throw absent;}, lstatSync(){return {};}});
  assert.equal(brokenLink.parseError, absent);
  assert.equal(brokenLink.needsInitialFile, undefined);
});

test('initial collections are created only by a bound owner and reload from disk', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lumina-start-initial-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath = path.join(dir,'collections.json'), codec = require('./config/collectionsCodec.js');
  const occupied = require('node:http').createServer();
  await new Promise(resolve => occupied.listen(0,'127.0.0.1',resolve));
  const options = port => ({realTransport:true, port,
    snapshotLoader: values => codec.loadCollectionsSnapshot({...values,jsonPath}),
    curationCodec:{createInitialCollectionsSnapshot: (_path,snapshot) => codec.createInitialCollectionsSnapshot(jsonPath,snapshot)}});
  const h = appFixture('production',options(occupied.address().port)), app = h.exports.createApplication();
  try {
    assert.equal(fs.existsSync(jsonPath),false,'constructing an app must not create a file');
    const error = new Promise(resolve=>app.server.once('error',resolve));
    app.startServer(); assert.equal((await error).code,'EADDRINUSE');
    await app.stopServer(); assert.equal(fs.existsSync(jsonPath),false,'a rejected listener must not create a file');
  } finally {
    await app.stopServer(); occupied.closeAllConnections(); await new Promise(resolve=>occupied.close(resolve));
  }
  const next = appFixture('production',options(0)), owner = next.exports.createApplication();
  try {
    owner.startServer(); await new Promise(resolve=>owner.server.once('listening',resolve));
    assert.equal(JSON.parse(fs.readFileSync(jsonPath,'utf8')).feeds.A[0].url,'photo-0');
    assert.equal(fs.statSync(jsonPath).mode & 0o777,0o600);
  } finally { await owner.stopServer(); }
  const loaded = codec.loadCollectionsSnapshot({jsonPath,defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
  assert.equal(loaded.needsInitialFile,undefined);
  assert.equal(loaded.collections.A[0].url,'photo-0');
  assert.deepEqual(fs.readdirSync(dir),['collections.json']);
});

test('a competing initial creator stops startup without overwriting or starting workers', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lumina-start-race-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'), codec=require('./config/collectionsCodec.js');
  const h=appFixture('production',{realTransport:true,historyEnabled:true,port:0,
    snapshotLoader: values=>codec.loadCollectionsSnapshot({...values,jsonPath}),
    curationCodec:{createInitialCollectionsSnapshot:(_path,snapshot)=>codec.createInitialCollectionsSnapshot(jsonPath,snapshot)}});
  const app=h.exports.createApplication(), winner=JSON.stringify({feeds:{A:[{url:'winner'}]}});
  fs.writeFileSync(jsonPath,winner,{flag:'wx'});
  try {
    const error=new Promise(resolve=>app.server.once('error',resolve));
    app.startServer(); assert.equal((await error).code,'EEXIST');
    await app.stopServer();
    assert.equal(fs.readFileSync(jsonPath,'utf8'),winner);
    assert.deepEqual([h.timers,h.intervals,h.history],[[],[],[]]);
    for (const name of ['idle.start','pool.start','sensor.start']) assert(!h.calls.includes(name));
    assert.deepEqual(fs.readdirSync(dir),['collections.json']);
    const recovery=appFixture('production',{realTransport:true,port:0,
      snapshotLoader:values=>codec.loadCollectionsSnapshot({...values,jsonPath})}).exports.createApplication();
    try {
      assert.equal(recovery.curatedCollections.A[0].url,'winner');
      recovery.startServer(); await new Promise(resolve=>recovery.server.once('listening',resolve));
      assert.equal(fs.readFileSync(jsonPath,'utf8'),winner);
    } finally { await recovery.stopServer(); }
  } finally { await app.stopServer(); }
});

test('native entrypoint exits nonzero on a port collision after cleanup', async () => {
  const h = appFixture('production'), exits = [];
  const application = sourceEntrypoint(h, { once() {}, exit: code => exits.push([code, h.calls.includes('io.close')]) });
  application.server.emit('error', Object.assign(new Error('busy'), { code:'EADDRINUSE' }));
  await flush(); assert.deepEqual(exits, [[1, true]]);
  assert.equal(h.timers.some(({ delay }) => delay === 1000), false);
});

test('null startup failures still close the bound listener and exit', async () => {
  const h = appFixture('production', {failAt:{'sensor.start':()=>{throw null;}}}), exits = [];
  const application = sourceEntrypoint(h, {once() {}, exit:code=>exits.push(code)});
  await flush(); assert.deepEqual(exits, [1]);
  assert.equal(application.server.listening, false);
});

test('failure during real-listener startup closes that listener without an unhandled error', async () => {
  const h = appFixture('production', {realTransport:true, failAt:{'sensor.start':()=>{throw new Error('sensor failure');}}});
  const app = h.exports.createApplication();
  try {
    const failure = new Promise(resolve => app.server.once('error', resolve));
    app.startServer(); assert.match((await failure).message, /sensor failure/);
    await app.stopServer();
    assert.equal(app.server.listening, false);
    assert.ok([...h.timers,...h.intervals].every(handle => handle.cleared));
  } finally { await app.stopServer(); }
});


test('startup warns that retained duplicate URLs prevent saves', () => {
  for (const duplicatesDetected of [true, false]) {
    const warnings = [];
    const h = appFixture('test', {
      snapshotLoader: ({ defaultCollections }) => ({ collections: defaultCollections,
        persistedState: { visionConfig: { apiUrl: 'https://vision.example.test' } }, duplicatesDetected }),
      consoleSink: { ...quiet, warn: (...args) => warnings.push(args.join(' ')) }
    });
    h.exports.createApplication();
    assert.equal(warnings.length, duplicatesDetected ? 1 : 0);
    if (duplicatesDetected) assert.match(warnings[0], /retained in memory.*saves are refused/i);
  }
});

test('composition supplies the real existing collection and environment writers to the dispatcher', () => {
  const h = appFixture('test'), app = h.exports.createApplication(), entries = Object.freeze({ FIXTURE_KEY: 'fixture' });
  h.captured.domain.persistCollections(app.curatedCollections, h.state);
  h.captured.domain.persistPoolPolicy(app.curatedCollections, h.state);
  h.captured.domain.persistPhotoMetadata(app.curatedCollections, h.state);
  h.captured.domain.persistEnvVars(entries);
  const normalizeFeeds = h.effects[1][3].normalizeFeeds;
  assert.equal(typeof normalizeFeeds, 'function');
  const observations = { previousCollections: app.curatedCollections,
    defaultCollections: app.curatedCollections, normalizeFeeds };
  assert.deepEqual(h.effects, [
    ['persist', app.curatedCollections, h.state, {}],
    ['persist', app.curatedCollections, h.state, { throwOnError: true, rejectDuplicateUrls: true, ...observations }],
    ['persist', app.curatedCollections, h.state, { rejectDuplicateUrls: true, throwOnPhotoConflict: true,
      reportStatus: true, ...observations }],
    ['persist-env', entries]
  ]);
});


test('composition binds private comments to the existing file and known-photo effect only', () => {
  const h = appFixture('test');
  h.exports.createApplication();
  assert.equal(h.captured.comments.jsonPath, path.join(__dirname, '../curated_collections.json'));
  const generation='a'.repeat(64);
  assert.deepEqual(h.captured.domain.savePhotoComment({ url: 'photo-0', comment: 'Note', expected: '', generation }), { key: 'url:fixture', comment: 'Note', generation });
  assert.throws(() => h.captured.domain.savePhotoComment({ url: 'photo-0', comment: 'Note', expected: '' }), /Reload the comment/);
  assert.throws(() => h.captured.domain.savePhotoComment({ url: 'unknown', comment: 'Note', expected:'', generation }), /identity no longer available/);
  assert.deepEqual(h.captured.routes.readPhotoComment({ url: 'photo-0' }), { key: 'url:fixture', comment: '', precondition:'exact-comment-v1', generation });
  assert.equal(h.captured.commentExpected,'');assert.equal(h.captured.commentGeneration,generation);assert.deepEqual(h.captured.googleReadOptions,{readOnly:true,includeUnavailable:true});
  assert.deepEqual(h.effects, []);
});

for (const issue of ['duplicate', 'unavailable', 'unique']) {
  test('direct comment command checks Google owner: ' + issue, async t => {
    const os = require('node:os'), { createPhotoCommentStore } = require('./services/photoComments.js');
    const { normalizeCachedMediaItem } = require('./services/googlePhotosCache.js');
    const { getMutationGeneration } = require('./config/atomicFile.js');
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-direct-note-owner-'));
    const jsonPath=path.join(directory,'collections.json'), id='synthetic-google-note';
    const row=normalizeCachedMediaItem({id,googleBaseUrl:'https://fixture.invalid/source-a'}), url=row.url;
    const original=JSON.stringify({feeds:{A:photos(1)},privatePhotoComments:{version:1,entries:{['google:'+id]:'Original note'}}});
    fs.writeFileSync(jsonPath,original);
    let app, identityReads=0;
    t.after(async()=>{try { if (app) await app.stopServer(); } finally { fs.rmSync(directory,{recursive:true,force:true}); }});
    const google={
      isGooglePhotoProxyUrl:value=>Boolean(require('./domain/googlePhotoProxy.js').getGooglePhotoMediaItemId(value)),
      getCachedMediaItems:()=>[row],
      getCachedMediaItemsForIdentity:()=>{
        identityReads++;
        if (issue==='unavailable') throw new Error('Synthetic identity unavailable');
        return issue==='unique' ? [row] : [row,{...row,googleBaseUrl:'https://fixture.invalid/source-b'}];
      }
    };
    const h=appFixture('test',{realDispatcher:true,googleAdapter:google,commentStore:createPhotoCommentStore({jsonPath})});
    app=h.exports.createApplication();
    const events=h.effects.filter(([kind])=>kind==='emit').length;
    const command={type:'set-photo-comment',payload:{url,comment:'Synthetic replacement',expected:'Original note',generation:getMutationGeneration()}};
    if (issue==='unique') {
      const result=await h.captured.actualDispatcher.dispatchCommand(command);
      assert.equal(result.effectResults[0].value.comment,'Synthetic replacement');
      assert.equal(JSON.parse(fs.readFileSync(jsonPath,'utf8')).privatePhotoComments.entries['google:'+id],'Synthetic replacement');
    } else {
      await assert.rejects(h.captured.actualDispatcher.dispatchCommand(command),/identity|unavailable|ambiguous/i);
      assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
    }
    assert.equal(h.effects.filter(([kind])=>kind==='emit').length,events);
    assert.ok(identityReads>0,'the direct writer consults the strict identity owner');
  });
}

test('Google comment owner is rechecked between HTTP admission and the write effect', async t => {
  const os=require('node:os'), {createPhotoCommentStore}=require('./services/photoComments.js');
  const {normalizeCachedMediaItem}=require('./services/googlePhotosCache.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-note-recheck-'));
  const jsonPath=path.join(directory,'collections.json'), id='synthetic-recheck';
  const row=normalizeCachedMediaItem({id,googleBaseUrl:'https://fixture.invalid/source-a'}), url=row.url;
  const original=JSON.stringify({feeds:{A:photos(1)},privatePhotoComments:{version:1,entries:{['google:'+id]:'Original note'}}});
  fs.writeFileSync(jsonPath,original);
  let app, changing=false, identityReads=0;
  t.after(async()=>{try { if (app) await app.stopServer(); } finally { fs.rmSync(directory,{recursive:true,force:true}); }});
  const google={
    isGooglePhotoProxyUrl:value=>Boolean(require('./domain/googlePhotoProxy.js').getGooglePhotoMediaItemId(value)),
    getCachedMediaItems:()=>[row],
    getCachedMediaItemsForIdentity:()=>{
      identityReads++;
      return changing && identityReads===2 ? [row,{...row,googleBaseUrl:'https://fixture.invalid/source-b'}] : [row];
    }
  };
  const routeFile=path.join(__dirname,'routes.js'), routeNative=createRequire(routeFile), routeModule={exports:{}};
  compileFunction(fs.readFileSync(routeFile,'utf8'),['module','require'],{filename:routeFile})(
    routeModule,name=>name==='./services/googlePhotos.js'?google:name==='./services/weather.js'?{}:routeNative(name));
  const h=appFixture('test',{realTransport:true,realApp:true,realDispatcher:true,realPlayback:true,port:0,
    googleAdapter:google,commentStore:createPhotoCommentStore({jsonPath}),routeAdapter:options=>routeModule.exports(options)});
  app=h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const read=await fetch(origin+'/api/admin/photo-comment?url='+encodeURIComponent(url),{headers:{Origin:origin}});
  assert.equal(read.status,200);const observed=await read.json();
  changing=true;identityReads=0;
  const response=await fetch(origin+'/api/admin/photo-comment',{method:'PUT',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({url,comment:'Synthetic replacement',expected:observed.comment,generation:observed.generation})});
  assert.equal(response.status,500);assert.equal(identityReads,2);
  assert.doesNotMatch(await response.text(),/Original note|Synthetic replacement/);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
});

test('local comment save survives an unrelated unavailable Google cache through the real app', async t => {
  const os = require('node:os'), { createPhotoCommentStore } = require('./services/photoComments.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-note-owner-'));
  const jsonPath = path.join(directory,'collections.json'), initial = photos(1), collections = {A:initial};
  const original = {feeds:structuredClone(collections), extension:{keep:'fixture'}};
  fs.writeFileSync(jsonPath, JSON.stringify(original));
  let unavailable = false, reads = 0, app;
  const google = {
    isGooglePhotoProxyUrl: url => Boolean(require('./domain/googlePhotoProxy.js').getGooglePhotoMediaItemId(url)),
    getCachedMediaItems: () => { reads++; if (unavailable) throw new Error('Synthetic Google cache unavailable'); return []; },
    getCachedMediaItemsForIdentity: () => { if (unavailable) throw new Error('Synthetic Google cache unavailable'); return []; }
  };
  const routeFile = path.join(__dirname,'routes.js'), routeNative = createRequire(routeFile), routeModule = {exports:{}};
  compileFunction(fs.readFileSync(routeFile,'utf8'),['module','require'],{filename:routeFile})(
    routeModule, name => name === './services/googlePhotos.js' ? google : name === './services/weather.js' ? {} : routeNative(name));
  const state = {currentCategory:'A', photosList:initial, activePhoto:initial[0], widgets:{}, searchKeywords:{A:[]},
    feedConfigs:{}, poolPolicies:{}, excludedKeywords:[], manualLocation:{}};
  const h = appFixture('test',{realTransport:true,realApp:true,realDispatcher:true,realPlayback:true,port:0,initialState:state,
    snapshotLoader:()=>({collections,persistedState:{}}),commentStore:createPhotoCommentStore({jsonPath}),
    googleAdapter:google,routeAdapter:options=>routeModule.exports(options)});
  app = h.exports.createApplication();
  t.after(async () => { try { await app.stopServer(); } finally { fs.rmSync(directory,{recursive:true,force:true}); } });
  await new Promise(resolve => app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const stateBefore=structuredClone(h.state), collectionsBefore=structuredClone(app.curatedCollections);
  const eventsBefore=h.effects.filter(([kind])=>kind==='emit').length, readsBefore=reads;
  unavailable = true;
  const read=await fetch(origin+'/api/admin/photo-comment?url=photo-0',{headers:{Origin:origin}});
  assert.equal(read.status,200); const observed=await read.json();
  const write=await fetch(origin+'/api/admin/photo-comment',{method:'PUT',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({url:'photo-0',comment:'Synthetic note',expected:observed.comment,generation:observed.generation})});
  assert.equal(write.status,200); assert.equal((await write.json()).comment,'Synthetic note');
  const saved=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.equal(saved.privatePhotoComments.entries['url:photo-0'],'Synthetic note');
  assert.deepEqual(saved.feeds,original.feeds); assert.deepEqual(saved.extension,original.extension);
  assert.deepEqual(h.state,stateBefore); assert.deepEqual(app.curatedCollections,collectionsBefore);
  assert.equal(h.effects.filter(([kind])=>kind==='emit').length,eventsBefore);
  assert.equal(reads,readsBefore,'local note reads and writes do not consult the Google cache');
});

// Reuse real composition adapters, command decoder/reducer and route registration.
// Only the codec sink is injected; no filesystem, provider or listener is opened.
test('strict policy and rating failures retry; unchanged widget patch retains legacy behavior', async () => {
  const { createRequire } = require('node:module');
  let unavailable = true, durable = null, writes = 0;
  const writerFile = path.join(__dirname, 'config/collections.js');
  const writerRequire = createRequire(writerFile), writerModule = { exports: {} };
  compileFunction(fs.readFileSync(writerFile, 'utf8'), ['module', 'require', 'process', '__dirname', 'console'], { filename: writerFile })(
    writerModule, name => name === './collectionsCodec.js' ? { saveCollectionsSnapshot: ({ state }) => {
      writes += 1;
      if (unavailable) throw new Error('Fixture disk unavailable');
      durable = structuredClone(state);
    } } : writerRequire(name), { env: { NODE_ENV: 'isolated-fixture' } }, path.dirname(writerFile), quiet
  );
  // Bind the exact production adapters to the real writer and closed codec sink.
  const h = appFixture('test', { collectionWriter: writerModule.exports.saveCuratedCollections });
  const app = h.exports.createApplication();
  Object.assign(h.state, { currentCategory: 'A', photosList: app.curatedCollections.A,
    activePhoto: app.curatedCollections.A[0], widgets: { showWeather: true },
    searchKeywords: { A: ['forest'] }, feedConfigs: {}, poolPolicies: {}, excludedKeywords: [] });
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher({
    ...h.captured.domain,
    refreshActiveFeed() {}
  });
  const routeFile = path.join(__dirname, 'routes.js'), nativeRequire = createRequire(routeFile), routeModule = { exports: {} };
  compileFunction(fs.readFileSync(routeFile, 'utf8'), ['module', 'require'], { filename: routeFile })(
    routeModule, name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] }
      : name === './services/weather.js' ? {} : nativeRequire(name)
  );
  const routes = new Map();
  const fakeApp = Object.fromEntries(['get', 'head', 'post', 'put', 'patch', 'delete'].map(method => [method, (url, handler) => routes.set(method + url, handler)]));
  routeModule.exports({ ...h.captured.routes, app: fakeApp, state: h.state, collections: app.curatedCollections,
    dispatchCommand: dispatcher.dispatchCommand, broadcastStateSync: dispatcher.broadcastStateSync });
  const invoke = async (url, body, params = {}) => {
    const result = { status: 200 };
    const res = { status(code) { result.status = code; return res; }, json(value) { result.body = value; return res; } };
    await routes.get('patch' + url)({ body, params }, res);
    return result;
  };
  assert.equal((await invoke('/api/state', { widgets: { showWeather: false } })).status, 200);
  assert.equal(writes, 1); assert.equal(h.state.widgets.showWeather, false); assert.equal(durable, null);
  unavailable = false;
  assert.equal((await invoke('/api/state', { widgets: { showWeather: false } })).status, 200);
  assert.equal(writes, 1, 'no-op patch keeps legacy behavior, not a new durability guarantee');
  unavailable = true;
  const rating = { type: 'rate-photo', payload: { url: 'photo-0', rating: 4 } };
  await assert.rejects(dispatcher.dispatchCommand(rating), /saving could not be confirmed/);
  assert.equal(writes, 2);
  unavailable = false;
  assert.ok((await dispatcher.dispatchCommand(rating)).reducerResult.effects.some(effect => effect.type === 'persist'));
  assert.equal(writes, 3, 'identical rating retry confirms durability');
  unavailable = true;
  const policy = { policy: { maxPhotos: 500 } };
  const failed = await invoke('/api/pools/:name', policy, { name: 'A' });
  assert.equal(failed.status, 500); assert.match(failed.body.error, /saving could not be confirmed/);
  assert.equal(h.state.poolPolicies.A.maxPhotos, 500); assert.equal(writes, 4); assert.equal(durable.poolPolicies.A, undefined);
  unavailable = false;
  const retried = await invoke('/api/pools/:name', policy, { name: 'A' });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(writes, 5); assert.equal(durable.poolPolicies.A.maxPhotos, 500);
});

test('socket registration forwards photo metadata but not retired consent commands', async () => {
  const filename = path.join(__dirname, 'sockets.js'), fixture = { exports: {} };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'console'], { filename })(
    fixture, createRequire(filename), quiet);
  const listeners = new Map(), dispatched = [], broadcasts = [];
  let connect;
  const state = {}, io = { on: (_event, handler) => { connect = handler; }, emit() {} };
  fixture.exports({
    io, state, statePublisher: fixtureStatePublisher(io, state),
    broadcastStateSync: () => broadcasts.push('state-sync'),
    getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: command => { dispatched.push(command); }
  });
  connect({ id: 'fixture', on: (event, handler) => listeners.set(event, handler), emit() {} });
  const { SOCKET_COMMAND_LISTENER_SPECS: specs } = require('./domain/commands.js');
  assert.deepEqual(specs.map(({event}) => event), ['report-photo-metadata']);
  assert.deepEqual(specs.map(({event}) => event).filter(event => !listeners.has(event)), []);
  assert.equal(listeners.has('toggle-allow-openai-fallback'), false);
  await listeners.get('report-photo-metadata')({ url: '/fixture/photo', orientation: 'landscape', width: 800, height: 600 });
  assert.deepEqual(dispatched, [
    { type: 'report-photo-metadata', payload: { url: '/fixture/photo', orientation: 'landscape', width: 800, height: 600 } }
  ]);
  assert.deepEqual(broadcasts, []);
});

test('actual socket registration contains ignored listener promises; old boundary exits Node', () => {
  const { spawnSync } = require('node:child_process');
  const script = String.raw`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const { compileFunction } = require('node:vm');
    const { createRequire } = require('node:module');
    const filename = path.resolve('server/sockets.js'), nativeRequire = createRequire(filename);
    const commands = nativeRequire('./domain/commands.js');
    const policySpec = commands.SOCKET_COMMAND_LISTENER_SPECS.find(spec => spec.event === 'report-photo-metadata');
    assert.ok(policySpec);
    const failure = new Error('Fixture socket failure'), logs = [], emitted = [], broadcasts = [], listeners = new Map();
    const mode = process.argv[1], negative = process.argv[2] === 'old';
    const spec = { ...policySpec,
      ...(mode === 'decode' ? { decode: () => { throw failure; } } : {}),
      ...(mode === 'callback' ? { afterDispatch: () => { throw failure; }, onError: () => { throw failure; } } : {})
    };
    let source = fs.readFileSync(filename, 'utf8');
    if (negative) source = source.replace(/socket.on\(event, \(payload\) => Promise.resolve\(\)[\s\S]*?\.catch\(buildSocketErrorLogger\(event\)\)\);/, 'socket.on(event, handler);');
    const moduleFixture = { exports: {} };
    compileFunction(source, ['module', 'require', 'console'], { filename })(moduleFixture, name =>
      name === './domain/commands.js' ? { ...commands, SOCKET_COMMAND_LISTENER_SPECS: [spec] }
      : ['./services/googlePhotos.js', './services/system.js'].includes(name)
        ? {} : nativeRequire(name),
      { log() {}, error: (...args) => logs.push(args) });
    const state = {}, io = { on: (_event, connected) => connected({ id: 'fixture', on: (event, handler) => listeners.set(event, handler), emit: (...args) => emitted.push(args) }) };
    const statePublisher = nativeRequire('./statePublisher.js').createStatePublisher({
      io, readSnapshot: () => nativeRequire('./domain/snapshot.js').publicSnapshot(state)
    });
    moduleFixture.exports({
      io, state, statePublisher, broadcastStateSync: () => broadcasts.push('state-sync'),
      collections: {}, getLocalIpAddresses: () => [], port: 0,
      dispatchCommand: () => mode === 'null' ? Promise.reject(null) : mode === 'dispatch' ? Promise.reject(failure) : Promise.resolve({})
    });
    // Deliberately ignore the promise, just like Socket.IO/EventEmitter.
    listeners.get('report-photo-metadata')({ url: 'fixture-photo', orientation: 'landscape', width: 640, height: 480 });
    setTimeout(() => {
      assert.equal(logs.length, 1);
      assert.match(logs[0][0], /report-photo-metadata/);
      assert.equal(logs[0][1], mode === 'null' ? 'null' : failure.message);
      assert.equal(emitted.some(([event]) => event === 'state-sync'), true, 'initial sync only');
      assert.equal(emitted.length, 2, 'no success emitted after failure');
      assert.deepEqual(broadcasts, []);
      process.stdout.write('survived');
    }, 25);
  `;
  for (const mode of ['dispatch', 'null', 'decode', 'callback']) {
    const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', script, mode, 'new'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, 'survived');
  }
  const negative = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', script, 'dispatch', 'old'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000 });
  assert.equal(negative.status, 1); assert.match(negative.stderr, /Fixture socket failure/);
  assert.equal(negative.stdout, '', 'old registration demonstrably fails the survival oracle');
});

test('actual weather composition retains periodic cache, cold HTTP fails/retries, and location edits discard obsolete work', async t => {
  const { createRequire } = require('node:module');
  const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
  const locationA = { lat: 12, lon: 34, city: 'Fixture A', regionName: 'Region', country: 'Country' };
  const locationB = { ...locationA, lat: 13, city: 'Fixture B' };
  const forecast = { current: { temperature_2m: 22.4, weather_code: 61 }, daily: { weather_code: [61] } };
  let respond = async () => ({ ok: true, json: async () => forecast });
  const weatherService = loadIsolated(path.join(__dirname, 'services/weather.js'),
    { '../config/configLoader.js': { location: locationA } },
    { fetch: (...args) => respond(...args), AbortController, setTimeout, clearTimeout, console: quiet });
  const h = appFixture('test', { weatherService, environmentRefreshFactory: createEnvironmentRefreshRuntime });
  const app = h.exports.createApplication();
  Object.assign(h.state, { autoLocation: false, manualLocation: locationA });
  await app.updateServerWeather();
  const prior = h.captured.routes.getWeatherData(), physical = h.state.physicalWeather;
  const broadcasts = () => h.effects.filter(([kind, event]) => kind === 'emit' && event === 'state-sync').length;
  const count = broadcasts();
  respond = async () => { throw null; };
  assert.equal(await app.updateServerWeather(), null);
  assert.equal(h.captured.routes.getWeatherData(), prior);
  assert.equal(h.state.physicalWeather, physical);
  assert.equal(broadcasts(), count);

  // Actual registered route on a private loopback Express fixture, no production listener.
  const file = path.join(__dirname, 'routes.js'), nativeRequire = createRequire(file), moduleFixture = { exports: {} };
  compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'require', 'console'], { filename: file })(
    moduleFixture, name => name === './services/weather.js' ? weatherService
      : name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] } : nativeRequire(name), quiet);
  const express = require('express'), http = require('node:http'), routeApp = express();
  moduleFixture.exports({ ...h.captured.routes, app: routeApp });
  const server = http.createServer(routeApp);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closed; });
  const request = () => fetch('http://127.0.0.1:' + server.address().port + '/api/weather');
  // A populated cache never fetches, even during provider outage.
  assert.deepEqual(await (await request()).json(), prior);
  h.captured.routes.setWeatherData(null);
  const failed = await request();
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).error, 'Failed to fetch weather data');
  assert.equal(h.captured.routes.getWeatherData(), null);
  let releaseBody, bodyEntered, requestSignal;
  const bodyStarted = new Promise(resolve => { bodyEntered = resolve; });
  const stalledBody = new Promise(resolve => { releaseBody = resolve; });
  respond = async (_url, { signal }) => {
    requestSignal = signal;
    return { ok: true, json: () => { bodyEntered(); return stalledBody; } };
  };
  const stalledHttp = request(); await bodyStarted;
  const began = Date.now();
  const timedOut = await stalledHttp;
  assert.equal(timedOut.status, 500);
  assert.match((await timedOut.json()).message, /forecast deadline exceeded/);
  assert.ok(Date.now() - began < 8000, 'cold HTTP completes within finite forecast budget plus scheduling allowance');
  assert.equal(requestSignal.aborted, true);
  assert.equal(h.captured.routes.getWeatherData(), null);
  releaseBody(forecast); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.captured.routes.getWeatherData(), null, 'late body cannot poison cache');
  for (const invalid of [
    { ok: false, status: 503 },
    { ok: true, json: async () => { throw new SyntaxError('Fixture invalid JSON'); } },
    { ok: true, json: async () => ({ current: { temperature_2m: null, weather_code: 61 } }) }
  ]) {
    respond = async () => invalid;
    assert.equal((await request()).status, 500);
    assert.equal(h.captured.routes.getWeatherData(), null);
    assert.equal(h.state.physicalWeather, physical);
    assert.equal(broadcasts(), count);
  }
  respond = async () => ({ ok: true, json: async () => forecast });
  assert.equal((await request()).status, 200);
  assert.equal(h.captured.routes.getWeatherData().location.city, locationA.city);

  // Hold an old periodic refresh, invalidate through the actual location trigger,
  // and recover B before releasing A. A must not overwrite B or broadcast success.
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  respond = async () => { entered(); await held; return { ok: true, json: async () => forecast }; };
  const old = app.updateServerWeather(); await started;
  h.state.manualLocation = locationB;
  respond = async () => { throw new Error('Fixture unavailable'); };
  await h.captured.domain.triggerWeatherUpdate();
  assert.equal(h.captured.routes.getWeatherData(), null, 'location edits invalidate old cache even if refresh fails');
  respond = async () => ({ ok: true, json: async () => forecast });
  await app.updateServerWeather();
  const fresh = h.captured.routes.getWeatherData(), beforeLate = broadcasts();
  release(); assert.equal(await old, null);
  assert.equal(h.captured.routes.getWeatherData(), fresh);
  assert.equal(fresh.location.city, locationB.city);
  assert.equal(broadcasts(), beforeLate);

  // The cold route has the same stale-selection boundary as periodic refresh.
  h.captured.routes.setWeatherData(null);
  h.state.manualLocation = locationA;
  let routeEntered, routeRelease;
  const routeStarted = new Promise(resolve => { routeEntered = resolve; });
  const routeHeld = new Promise(resolve => { routeRelease = resolve; });
  respond = async () => { routeEntered(); await routeHeld; return { ok: true, json: async () => forecast }; };
  const oldHttp = request(); await routeStarted;
  h.state.manualLocation = locationB;
  respond = async () => ({ ok: true, json: async () => forecast });
  await h.captured.domain.triggerWeatherUpdate();
  const latest = h.captured.routes.getWeatherData();
  routeRelease();
  const obsolete = await oldHttp;
  assert.equal(obsolete.status, 500);
  assert.match((await obsolete.json()).message, /location changed/);
  assert.equal(h.captured.routes.getWeatherData(), latest);
  assert.equal(latest.location.city, locationB.city);
});

// Badge contract: actual app adapters, REST/socket registration and codec, with
// only task-owned paths. No daemon, private configuration or provider is opened.
async function withBadgeFixture(run, { raw, rawText, disabledWriter = false, oldCodec = false, oldDefault = false, oldWeight = false, disableConsentGuard = false, disabledMetadataGuard = false, sharedDir, socketConsole = quiet, googleIdentityReader = () => [], googleAdapter, admitBatch = false, manualFeeds = false } = {}) {
  const os = require('node:os'), http = require('node:http');
  const { createRequire } = require('node:module');
  const dir = sharedDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-badge-'));
  let server;
  try {
  const jsonPath = path.join(dir, 'collections.json');
  const codecFile = path.join(__dirname, 'config/collectionsCodec.js');
  const codecModule = { exports: {} }, writerModule = { exports: {} };
  let failWrite = false, writes = 0, afterWrite = null;
  const source = fs.readFileSync(codecFile, 'utf8');
  // Disable only the badge serialization seam to reproduce the old weather-only writer.
  // No Git history/HEAD dependency: the negative control must survive candidate commits.
  let code = oldWeight ? source.replace('unratedPlaybackWeight: normalizeUnratedPlaybackWeight(unratedPlaybackWeight),', '')
    : oldCodec ? source.replace(', qrcode: widgets.qrcode === true', '') : source;
  if (disabledMetadataGuard) {
    // Recreate both old layers: legacy adapter and codec without the disk guard.
    const currentGuard = 'dedupeCollections(current.feeds ?? {}).duplicatesRemoved';
    assert(code.includes(currentGuard), 'negative control must find disk guard');
    code = code.replace(currentGuard, 'false');
    // The current codec also rejects duplicate proposed collections.
    // Disable both guards only in this old-writer negative control.
    const proposedGuard = 'dedupeCollections(collections ?? {}).duplicatesRemoved';
    assert(code.includes(proposedGuard), 'negative control must find proposed guard');
    code = code.replace(proposedGuard, 'false');
  }
  if (oldWeight) assert.notEqual(code, source);
  if (oldCodec) assert.notEqual(code, source, 'negative control must disable the writer field');
  compileFunction(code, ['module', 'require', 'process'], { filename: codecFile })(
    codecModule, createRequire(codecFile), { env: { NODE_ENV: 'isolated-fixture' } }
  );
  const codec = codecModule.exports;
  const writerFile = path.join(__dirname, 'config/collections.js');
  compileFunction(fs.readFileSync(writerFile, 'utf8'), ['module', 'require', 'process', '__dirname', 'console'], { filename: writerFile })(
    writerModule, name => name === './collectionsCodec.js' ? { saveCollectionsSnapshot: options => {
      writes += 1;
      if (failWrite) throw new Error('Fixture disk unavailable');
      if (!disabledWriter) {
        codec.saveCollectionsSnapshot({ ...options, jsonPath });
        afterWrite?.(writes);
      }
    } } : createRequire(writerFile)(name), { env: { NODE_ENV: 'isolated-fixture' } }, path.dirname(writerFile), quiet
  );
  const defaultState = () => {
    const defaults = loadIsolated(path.join(__dirname, 'config/state.js'), {
      './configLoader.js': { location: {} }, '../utils/keywordSpecs.js': require('./utils/keywordSpecs.js'), 'node:crypto': require('node:crypto')
    }).screensaverState;
    if (oldDefault) defaults.widgets.qrcode = true;
    return defaults;
  };
  const reconstruct = () => {
    const h = appFixture('test', { googleIdentityReader, googleAdapter, extraEnv:{...(admitBatch || manualFeeds ? {LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'} : {}), ...(manualFeeds ? {LUMINA_MANUAL_FEEDS_DIR:dir} : {})}, initialState: defaultState(), collectionWriter: writerModule.exports.saveCuratedCollections,
      snapshotLoader: options => codec.loadCollectionsSnapshot({ ...options, jsonPath }),
      curationCodec:{readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
        occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds,
        commitOccurrenceCuration:(options,payload)=>codec.commitOccurrenceCuration({...options,jsonPath},payload),
        commitPhotoCuration:(options,payload)=>{if(failWrite)throw new Error('Fixture curation disk unavailable');return codec.commitPhotoCuration({...options,jsonPath},payload);}} });
    h.exports.createApplication();
    return h;
  };
  if (rawText !== undefined) fs.writeFileSync(jsonPath, rawText);
  else if (raw !== undefined) fs.writeFileSync(jsonPath, JSON.stringify(raw));
  else {
    // The fixture models an already-started owner; production creates this only after bind.
    const initial = codec.loadCollectionsSnapshot({jsonPath,defaultCollections:{A:photos(1)},
      defaultState:defaultState(),buildFeedConfigsFromKeywords:()=>({})});
    codec.createInitialCollectionsSnapshot(jsonPath,initial);
  }
  if (manualFeeds) { const store=require('./services/manualFeedStore.js').openPrivateManualFeedStore(dir); store.close(); }
  const h = reconstruct();
  // Recreate the pre-guard composition for a retained negative control.
  if (disabledMetadataGuard) h.captured.domain.persistPhotoMetadata = h.captured.domain.persistCollections;
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher(h.captured.domain);
  const express = require('express'), app = express(); app.use(express.json());
  const routesFile = path.join(__dirname, 'routes.js'), routes = { exports: {} };
  const routeSource = fs.readFileSync(routesFile, 'utf8');
  const fixtureRouteSource = disableConsentGuard
    ? routeSource.replace('if (expectedRevision !== state.fallbackConsentRevision) {', 'if (false) {')
    : routeSource;
  if (disableConsentGuard) assert.notEqual(fixtureRouteSource, routeSource, 'negative control must disable the consent guard');
  compileFunction(fixtureRouteSource, ['module', 'require'], { filename: routesFile })(routes,
    name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] }
      : name === './services/weather.js' ? {} : createRequire(routesFile)(name));
  routes.exports({ ...h.captured.routes, app, dispatchCommand: dispatcher.dispatchCommand, broadcastStateSync: dispatcher.broadcastStateSync });
  const socketsFile = path.join(__dirname, 'sockets.js'), sockets = { exports: {} };
  compileFunction(fs.readFileSync(socketsFile, 'utf8'), ['module', 'require', 'console'], { filename: socketsFile })(sockets,
    name => ['./services/googlePhotos.js', './services/system.js'].includes(name) ? {} : createRequire(socketsFile)(name), socketConsole);
  let connection;
  const listeners = new Map(), socketEvents = [];
  const io = { on: (_event, callback) => { connection = callback; }, emit() {} };
  sockets.exports({ ...h.captured.sockets, io, statePublisher: fixtureStatePublisher(io, h.state),
    dispatchCommand: dispatcher.dispatchCommand, broadcastStateSync: dispatcher.broadcastStateSync });
  connection({ id: 'badge-fixture', on: (event, listener) => listeners.set(event, listener), emit: (...args) => socketEvents.push(args) });
  server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const patch = async body => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const policy = async (body, name = 'A') => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pools/${encodeURIComponent(name)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const sourcePatch = async (body, name = 'A', src = 'unsplash') => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/pools/${encodeURIComponent(name)}/feed-sources/${encodeURIComponent(src)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const keyword = async body => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/config/keywords`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const consent = async body => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/vision/fallback-consent`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const model = async (field, value, expectedRevision = h.state.visionModelRevision) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/vision/model`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ field, value, expectedRevision })
      });
      return { status: response.status, body: await response.json() };
    };
    await run({ h, patch, policy, keyword, sourcePatch, consent, model, reconstruct, jsonPath, listeners, socketEvents, defaultState, dir, baseUrl: `http://127.0.0.1:${server.address().port}`,
      disk: () => JSON.parse(fs.readFileSync(jsonPath, 'utf8')), writes: () => writes,
      fail: value => { failWrite = value; }, onWrite: callback => { afterWrite = callback; } });
  } finally {
    try {
      server?.closeAllConnections();
      if (server?.listening) await new Promise(resolve => server.close(resolve));
    } finally {
      if (!sharedDir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

test('startup collection failure protects a repaired file until a fresh app loads it',()=>withBadgeFixture(async f=>{
  const {createDomainDispatcher}=require('./domain/dispatch.js');
  const dispatcher=createDomainDispatcher(f.h.captured.domain);
  dispatcher.refreshSnapshot();
  const initial=await (await fetch(f.baseUrl+'/api/state')).json();
  assert.equal(initial.collectionLoadFailed,true);
  assert.equal(initial.runtime.collectionLoadFailed,true);
  const repaired=JSON.stringify({feeds:{A:[{url:'fixture:recovered',rating:9,loved:true}]},
    privatePhotoComments:{entries:{'fixture:recovered':'synthetic private note'}}});
  fs.writeFileSync(f.jsonPath,repaired);
  assert.throws(()=>f.h.captured.domain.persistCollections(f.h.captured.domain.collections,f.h.state),/restart/i);
  assert.throws(()=>f.h.captured.domain.persistPhotoMetadata(f.h.captured.domain.collections,f.h.state),/restart/i);
  assert.throws(()=>f.h.captured.routes.readOccurrenceCuration('fixture:recovered'),/restart/i);
  assert.throws(()=>f.h.captured.domain.savePhotoComment({url:'fixture:recovered',comment:'new note',expected:'fixture'}),/restart/i);
  assert.equal((await f.patch({scaleMode:'contain'})).status,500,'the strict REST path cannot report a saved setting');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),repaired,'no fallback snapshot replaced the recovered file');
  const healthy=f.reconstruct(), healthyDispatcher=createDomainDispatcher(healthy.captured.domain);
  healthyDispatcher.refreshSnapshot();
  assert.equal(healthy.state.collectionLoadFailed,false,'a new app lifetime can recover normally');
  healthy.captured.domain.persistCollections(healthy.captured.domain.collections,healthy.state);
  const saved=f.disk();
  assert.equal(saved.feeds.A[0].url,'fixture:recovered');
  assert.equal(saved.feeds.A[0].rating,9);
  assert.equal(saved.privatePhotoComments.entries['fixture:recovered'],'synthetic private note');
},{rawText:'{synthetic-invalid'}));

for (const value of [undefined, false, true]) {
  test(`badge cold startup and fresh reconstruction preserve ${String(value)}`, () => withBadgeFixture(async f => {
    assert.equal(f.defaultState().widgets.qrcode, false);
    assert.equal(f.h.state.widgets.qrcode, value === true);
    assert.equal(f.reconstruct().state.widgets.qrcode, value === true);
  }, value === undefined ? {} : { raw: { widgets: { qrcode: value, weatherLocation: false, clock: false } } }));
}

test('fallback consent allows revocation and rejects remote enable', () => withBadgeFixture(async f => {
  f.h.state.allowOpenAiFallback = true;
  assert.equal((await f.patch({ allowOpenAiFallback: false })).status, 200);
  assert.equal((await f.patch({ allowOpenAiFallback: true })).status, 500);
  assert.equal((await f.consent({ enabled: true, expectedRevision: f.h.state.fallbackConsentRevision })).status, 403);
  assert.equal(f.h.state.allowOpenAiFallback, false);
}));

test('retired consent socket is ignored while unconditional REST revoke remains available', () => withBadgeFixture(async f => {
  const http = require('node:http'), { Server } = require('socket.io');
  const { io: connect } = require('../client/node_modules/socket.io-client');
  const socketFile = path.join(__dirname, 'sockets.js'), sockets = { exports: {} };
  compileFunction(fs.readFileSync(socketFile, 'utf8'), ['module', 'require', 'console'], { filename: socketFile })(
    sockets, name => name === './services/system.js' ? {} : require('node:module').createRequire(socketFile)(name), quiet);
  const server = http.createServer(), io = new Server(server);
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  sockets.exports({ ...f.h.captured.sockets, io, statePublisher: fixtureStatePublisher(io, f.h.state), dispatchCommand: dispatcher.dispatchCommand,
    broadcastStateSync: dispatcher.broadcastStateSync });
  io.on('connection', socket => socket.on('fixture-barrier', ack => setImmediate(ack)));
  let client;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    client = connect(`http://127.0.0.1:${server.address().port}`, { transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => { client.once('state-sync', resolve); client.once('connect_error', reject); });
    const sendOld = async value => {
      client.emit('toggle-allow-openai-fallback', value);
      await new Promise(resolve => client.emit('fixture-barrier', resolve));
    };
    f.h.state.allowOpenAiFallback = true;
    const revision = f.h.state.fallbackConsentRevision;
    await sendOld(false);
    assert.equal(f.h.state.allowOpenAiFallback, true, 'retired socket must not change consent');
    assert.equal(f.h.state.fallbackConsentRevision, revision, 'ignored socket must not consume a revision');
    const revoked = await f.patch({ allowOpenAiFallback: false });
    assert.equal(revoked.status, 200, 'unconditional REST revoke remains available');
    assert.equal(f.h.state.allowOpenAiFallback, false);
    const after = f.h.state.fallbackConsentRevision;
    assert.notEqual(after, revision);
    await sendOld(true);
    assert.equal(f.h.state.allowOpenAiFallback, false, 'retired socket cannot re-enable fallback');
    assert.equal(f.h.state.fallbackConsentRevision, after);
    assert.equal((await f.patch({ allowOpenAiFallback: true })).status, 500);
    assert.equal(f.h.state.allowOpenAiFallback, false);
    assert.equal(f.listeners.has('toggle-allow-openai-fallback'), false);
  } finally {
    client?.disconnect();
    await new Promise(resolve => io.close(resolve));
  }
}));

test('retired Vision socket update is ignored while guarded REST model remains usable', () => withBadgeFixture(async f => {
  assert.equal(f.listeners.has('update-vision-config'), false);
  assert.equal(f.listeners.has('toggle-allow-openai-fallback'), false, 'retired consent event stays unavailable');
  const http = require('node:http'), { Server } = require('socket.io');
  const { io: connect } = require('../client/node_modules/socket.io-client');
  const socketFile = path.join(__dirname, 'sockets.js'), sockets = { exports: {} };
  compileFunction(fs.readFileSync(socketFile, 'utf8'), ['module', 'require', 'console'], { filename: socketFile })(
    sockets, name => name === './services/system.js' ? {} : require('node:module').createRequire(socketFile)(name), quiet);
  const server = http.createServer(), io = new Server(server);
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  sockets.exports({ ...f.h.captured.sockets, io, statePublisher: fixtureStatePublisher(io, f.h.state), dispatchCommand: dispatcher.dispatchCommand,
    broadcastStateSync: dispatcher.broadcastStateSync });
  io.on('connection', socket => socket.on('fixture-barrier', ack => setImmediate(ack)));
  let client;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    client = connect(`http://127.0.0.1:${server.address().port}`, { transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => { client.once('state-sync', resolve); client.once('connect_error', reject); });
    const before = structuredClone(f.h.state.visionConfig);
    client.emit('update-vision-config', { extra: 'synthetic-drift' });
    await new Promise(resolve => client.emit('fixture-barrier', resolve));
    assert.deepEqual(f.h.state.visionConfig, before);
    assert.equal((await f.model('model', 'fixture-model')).status, 200);
    assert.equal(f.h.state.visionConfig.model, 'fixture-model');
  } finally {
    client?.disconnect();
    await new Promise(resolve => io.close(resolve));
  }
}));

test('guarded Vision model writes reject delayed mutations and consume no-op revisions', () => withBadgeFixture(async f => {
  const model = f.model;
  for (const field of ['model', 'fallbackModel']) {
    const revision = f.h.state.visionModelRevision;
    let release;
    const delayed = new Promise(resolve => { release = () => resolve(model(field, 'older', revision)); });
    const newer = await model(field, 'newer', revision);
    assert.equal(newer.status, 200);
    release();
    assert.equal((await delayed).status, 409);
    assert.equal(f.h.state.visionConfig[field], 'newer');
    assert.equal(f.disk().visionConfig[field], 'newer');
    const beforeNoop = f.h.state.visionModelRevision;
    assert.equal((await model(field, 'newer', beforeNoop)).status, 200);
    assert.notEqual(f.h.state.visionModelRevision, beforeNoop);
    assert.equal((await model(field, 'older', beforeNoop)).status, 409);
  }
  const revision = f.h.state.visionModelRevision;
  assert.equal(f.listeners.has('update-vision-config'), false);
  assert.equal(f.h.state.visionModelRevision, revision);
  assert.equal((await model('apiKey', 'SYNTHETIC', f.h.state.visionModelRevision)).status, 400);
  assert.equal((await model('model', 'stale', '')).status, 400);
  const beforeRestart = f.h.state.visionModelRevision;
  require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  assert.notEqual(f.h.state.visionModelRevision, beforeRestart);
  assert.equal((await model('model', 'stale', beforeRestart)).status, 409);
}));

test('unguarded delayed and old-tab model writes preserve guarded models and other settings', () => withBadgeFixture(async f => {
  f.h.state.visionConfig = { ...f.h.state.visionConfig, extra: 'retained' };
  for (const field of ['model', 'fallbackModel']) {
    const other = field === 'model' ? 'fallbackModel' : 'model';
    const delayed = { [field]: 'stale', [other]: '' };
    assert.equal((await f.model(other, `saved-${other}`)).status, 200);
    assert.equal((await f.model(field, `saved-${field}`)).status, 200);
    const revision = f.h.state.visionModelRevision;
    assert.equal((await f.patch({ theme: 'legacy-theme', visionConfig: { ...delayed, extra: 'retained' } })).status, 200);
    for (const key of ['model', 'fallbackModel']) {
      assert.equal(f.h.state.visionConfig[key], `saved-${key}`);
      assert.equal(f.disk().visionConfig[key], `saved-${key}`);
    }
    assert.equal(f.h.state.visionModelRevision, revision);
    assert.equal(f.h.state.theme, 'legacy-theme');
    assert.equal(f.h.state.visionConfig.extra, 'retained');
    const oldTab = { ...delayed, apiUrl: '', apiKey: '', fallbackUrl: '', fallbackApiKey: '' };
    assert.equal((await f.patch({ theme: 'refused', visionConfig: oldTab })).status, 500);
    assert.equal(f.h.state.theme, 'legacy-theme');
    for (const key of ['model', 'fallbackModel']) {
      assert.equal(f.h.state.visionConfig[key], `saved-${key}`);
      assert.equal(f.disk().visionConfig[key], `saved-${key}`);
    }
  }
}, { raw: { feeds: { A: [{ url: 'fixture' }] } } }));

test('consent revisions fence stale revokes after an unconditional REST no-op revoke', () => withBadgeFixture(async f => {
  const old = f.h.state.fallbackConsentRevision;
  assert.equal((await f.patch({ allowOpenAiFallback: false })).status, 200);
  const current = f.h.state.fallbackConsentRevision;
  assert.notEqual(current, old);
  const stale = await f.consent({ enabled: false, expectedRevision: old });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'STALE_CONSENT_REVISION');
  assert.equal((await f.consent({ enabled: false, expectedRevision: current })).status, 200);
  assert.equal(f.h.state.allowOpenAiFallback, false);
}));



test('consent revisions change on dispatcher restart', () => withBadgeFixture(async f => {
  const previousBoot = f.h.state.fallbackConsentRevision;
  require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  assert.notEqual(f.h.state.fallbackConsentRevision.split(':')[0], previousBoot.split(':')[0]);
  assert.equal((await f.consent({ enabled: false, expectedRevision: previousBoot })).status, 409);
}));

// Characterization, not a promise of durable consent: only revisions are
// explicitly documented as boot-scoped. Two fresh Node processes share a
// task-owned snapshot; neither starts production services or uses live data.
test('consent isolated process worker', { skip: !process.env.LUMINA_CONSENT_FIXTURE_PHASE }, async () => {
  const dir = process.env.LUMINA_CONSENT_FIXTURE_DIR;
  assert.ok(dir);
  await withBadgeFixture(async f => {
    const revisionFile = path.join(dir, 'prior-revision');
    if (process.env.LUMINA_CONSENT_FIXTURE_PHASE === 'write') {
      f.h.state.allowOpenAiFallback = true; // Synthetic pre-existing grant.
      const result = await f.consent({ enabled: false, expectedRevision: f.h.state.fallbackConsentRevision });
      assert.equal(result.status, 200);
      assert.equal(f.h.state.allowOpenAiFallback, false);
      assert.equal(Object.hasOwn(f.disk(), 'allowOpenAiFallback'), false);
      fs.writeFileSync(revisionFile, result.body.fallbackConsentRevision);
    } else {
      assert.equal(process.env.LUMINA_CONSENT_FIXTURE_PHASE, 'restart');
      const previous = fs.readFileSync(revisionFile, 'utf8');
      assert.equal(f.h.state.allowOpenAiFallback, false);
      assert.notEqual(f.h.state.fallbackConsentRevision.split(':')[0], previous.split(':')[0]);
      const stale = await f.consent({ enabled: false, expectedRevision: previous });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, 'STALE_CONSENT_REVISION');
      assert.equal(f.h.state.allowOpenAiFallback, false);
    }
  }, { sharedDir: dir });
});

test('consent characterization across fresh Node processes', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lumina-consent-process-'));
  try {
    for (const phase of ['write', 'restart']) {
      const child = spawnSync(process.execPath, ['--test', '--test-name-pattern', '^consent isolated process worker$', __filename], {
        env: { ...process.env, LUMINA_CONSENT_FIXTURE_DIR: dir, LUMINA_CONSENT_FIXTURE_PHASE: phase },
        encoding: 'utf8', timeout: 20000
      });
      assert.equal(child.status, 0, `${phase} worker failed: ${child.error || ''}\n${child.stdout}\n${child.stderr}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('session-only consent changes leave existing collection bytes untouched', () => withBadgeFixture(async f => {
  // Add duplicate memberships after startup so the startup cleanup is not under test.
  const document = f.disk();
  document.feeds.B = [{ ...document.feeds.A[0], title: 'Second occurrence' }];
  fs.writeFileSync(f.jsonPath, JSON.stringify(document));
  const before = fs.readFileSync(f.jsonPath);
  for (const enabled of [false, false]) {
    const result = await f.consent({ enabled, expectedRevision: f.h.state.fallbackConsentRevision });
    assert.equal(result.status, 200);
    assert.equal(result.body.allowOpenAiFallback, enabled);
    assert.equal(f.writes(), 0, 'a session-only change must not invoke the collection writer');
    assert.deepEqual(fs.readFileSync(f.jsonPath), before, 'unrelated duplicate membership remains byte-for-byte');
  }
  assert.equal((await f.patch({ allowOpenAiFallback: true })).status, 500);
  const previousRevision = f.h.state.fallbackConsentRevision;
  assert.equal((await f.patch({ allowOpenAiFallback: false })).status, 200);
  assert.notEqual(f.h.state.fallbackConsentRevision, previousRevision);
  assert.equal(f.h.state.allowOpenAiFallback, false);
  assert.equal(f.writes(), 0, 'unconditional REST revoke also avoids collection writes');
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'fixture', title: 'First occurrence' }] } } }));

test('consent optimisation never hides inherited or non-enumerable mixed settings', () => withBadgeFixture(async f => {
  const { buildDomainState } = require('./domain/snapshot.js');
  const { reduceDomainCommand } = require('./domain/reducer.js');
  const state = buildDomainState(f.h.state, f.h.captured.domain.collections);
  const hidden = { allowOpenAiFallback: true };
  Object.defineProperty(hidden, 'theme', { value: 'Hidden fixture', enumerable: false });
  const inherited = Object.assign(Object.create({ theme: 'Inherited fixture' }), { allowOpenAiFallback: true });
  for (const patch of [hidden, inherited]) {
    const result = reduceDomainCommand(state, { type: 'patch-state', payload: patch }, { now: new Date(0), rng: () => 0 });
    assert.equal(result.nextState.config.theme, patch.theme);
    assert(result.effects.some(effect => effect.type === 'persist'), 'mixed settings must still request persistence');
  }
  const opaque = new Proxy({ allowOpenAiFallback: true }, { ownKeys: () => { throw new Error('opaque'); } });
  const result = reduceDomainCommand(state, { type: 'patch-state', payload: opaque }, { now: new Date(0), rng: () => 0 });
  assert(result.effects.some(effect => effect.type === 'persist'), 'uninspectable input keeps prior persistence');
  let inspected = 0;
  const other = new Proxy({ theme: 'Different fixture' }, { ownKeys: target => { inspected++; return Reflect.ownKeys(target); } });
  const otherResult = reduceDomainCommand(state, { type: 'patch-state', payload: other }, { now: new Date(0), rng: () => 0 });
  assert.equal(otherResult.nextState.config.theme, 'Different fixture');
  assert(!otherResult.effects.some(effect => effect.type === 'persist'), 'runtime-only theme does not rewrite the library');
  assert.equal(inspected, 1, 'runtime-only classification inspects own keys');
}));

test('strict guarded Vision saves sanitize malformed collection errors', async () => {
  const errors = [];
  await withBadgeFixture(async f => {
    const original = fs.readFileSync(f.jsonPath);
    const malformed = '{"key":SECRET42}';
    assert.throws(() => JSON.parse(malformed), error => /SECRET42/.test(error.message));
    fs.writeFileSync(f.jsonPath, malformed);
    const failed = await f.model('model', 'http-fixture');
    assert.equal(failed.status, 500);
    assert.equal(failed.body.error, 'Collection changes may be in memory; saving could not be confirmed.');
    assert.equal(f.h.state.visionConfig.model, 'http-fixture');
    assert.doesNotMatch(JSON.stringify([failed, errors]), /SECRET42/);
    fs.writeFileSync(f.jsonPath, original);
    assert.equal((await f.model('model', 'http-fixture')).status, 200);
    assert.equal(f.disk().visionConfig.model, 'http-fixture');
  }, { raw: { feeds: { A: [{ url: 'fixture' }] } }, socketConsole: { ...quiet, error: (...args) => errors.push(args) } });
});

test('session-only consent avoids the writer; mixed settings still report its failure', () => withBadgeFixture(async f => {
  f.fail(true); // Inject at the codec boundary, before real filesystem I/O.
  const initial = f.h.state.fallbackConsentRevision;
  f.h.state.allowOpenAiFallback = true; // Synthetic pre-existing grant.
  const consent = await f.consent({ enabled: false, expectedRevision: initial });
  assert.equal(consent.status, 200);
  assert.equal(f.h.state.allowOpenAiFallback, false);
  assert.notEqual(f.h.state.fallbackConsentRevision, initial);
  assert.equal(f.writes(), 0);
  const revision = f.h.state.fallbackConsentRevision;
  const mixed = await f.patch({ allowOpenAiFallback: false, widgets: { qrcode: true } });
  assert.equal(mixed.status, 500);
  assert.equal(mixed.body.error, 'Collection changes may be in memory; saving could not be confirmed.');
  assert.equal(f.h.state.allowOpenAiFallback, false);
  assert.equal(f.h.state.widgets.qrcode, true);
  assert.notEqual(f.h.state.fallbackConsentRevision, revision);
  assert.equal(f.writes(), 1);
}));

// Isolated writer failure/retry characterization; not a real disk failure.
test('identical display retry after an injected failure persists the acknowledged value', () => withBadgeFixture(async f => {
  assert.equal(f.disk().widgets.qrcode, false);
  f.fail(true);
  const failed = await f.patch({ widgets: { qrcode: true } });
  assert.equal(failed.status, 500);
  assert.equal(f.h.state.widgets.qrcode, true);
  assert.equal(f.disk().widgets.qrcode, false);
  assert.equal(f.writes(), 1);
  f.fail(false);
  const retry = await f.patch({ widgets: { qrcode: true } });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.widgets.qrcode, true);
  assert.equal(f.disk().widgets.qrcode, true, 'retry must durably update the snapshot');
  assert.equal(f.writes(), 2, 'identical retry invokes the file writer again');
}, { raw: { feeds: { A: [{ url: 'fixture' }] }, widgets: { qrcode: false } } }));

for (const setting of ['qrcode', 'blueLightFilter', 'unratedPlaybackWeight']) {
  test(`strict ${setting} save refuses duplicates and retries honestly after fixture repair`, () => withBadgeFixture(async f => {
    const clean = f.disk(), duplicate = structuredClone(clean);
    duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title:'Other occurrence' }];
    const original = JSON.stringify(duplicate, null, 2) + '\n';
    fs.writeFileSync(f.jsonPath, original);
    const patch = setting === 'unratedPlaybackWeight' ? { unratedPlaybackWeight:4 } : { widgets:{ [setting]:true } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await f.patch(patch);
      assert.equal(result.status, 500);
      assert.match(result.body.error, /duplicate photo urls.*memory/i);
      assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
    }
    fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only conflict resolution.
    assert.equal((await f.patch(patch)).status, 200);
    const stored = f.disk();
    assert.equal(setting === 'unratedPlaybackWeight' ? stored.unratedPlaybackWeight : stored.widgets[setting],
      setting === 'unratedPlaybackWeight' ? 4 : true);
    assert.equal(f.writes(), 3, 'identical retry invokes the writer');
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode:false, blueLightFilter:false }, unratedPlaybackWeight:10 } }));
}

test('manual and automatic location settings survive a REST save and reconstruction', () => withBadgeFixture(async f => {
  const manualLocation = { lat: 45.5, lon: -73.6, city: 'Fixture City', regionName: 'Fixture Region', country: 'Fixture Country' };
  const result = await f.patch({ autoLocation: false, manualLocation });
  assert.equal(result.status, 200);
  assert.equal(f.disk().locationSettings.autoLocation, false);
  assert.deepEqual(f.disk().locationSettings.manualLocation, manualLocation);
  const restored = f.reconstruct().state;
  assert.equal(restored.autoLocation, false);
  assert.deepEqual(restored.manualLocation, manualLocation);
}, { raw: { feeds: { A: [{ url: 'fixture-photo' }] }, locationSettings: { autoLocation: true, manualLocation: {} } } }));

test('weather location save protects duplicate memberships and retries after refusal and disk failure', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title: 'Other occurrence' }];
  const original = JSON.stringify(duplicate, null, 2) + '\n';
  fs.writeFileSync(f.jsonPath, original);
  const patch = { widgets: { weatherLocation: false } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.patch(patch);
    assert.equal(result.status, 500);
    assert.match(result.body.error, /duplicate photo urls.*memory/i);
    assert.equal(f.h.state.widgets.weatherLocation, false);
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
  }
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only conflict resolution.
  f.fail(true);
  const failed = await f.patch(patch);
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /saving could not be confirmed/i);
  assert.equal(f.disk().widgets.weatherLocation, true);
  f.fail(false);
  assert.equal((await f.patch(patch)).status, 200);
  assert.equal(f.disk().widgets.weatherLocation, false);
  assert.equal(f.reconstruct().state.widgets.weatherLocation, false);
  assert.equal(f.writes(), 4);
  assert.equal((await f.patch({ widgets: { weatherLocation: true } })).status, 200);
  assert.equal(f.disk().widgets.weatherLocation, true);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { weatherLocation: true } } }));

test('weather location save refuses duplicate memberships newly present in memory', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  assert.equal((await f.patch({ widgets: { weatherLocation: false } })).status, 500);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { weatherLocation: true } } }));

for (const [field, value] of [['rating', 7], ['cropPercent', 30], ['preventPairing', true], ['loved', true]]) {
  test(`photo edit ${field} refuses duplicates and retries the identical REST request`, () => withBadgeFixture(async f => {
    const clean = f.disk(), duplicate = structuredClone(clean);
    duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title: 'Other occurrence' }];
    const original = JSON.stringify(duplicate, null, 2);
    fs.writeFileSync(f.jsonPath, original);
    const body = { url: 'old-fixture', [field]: value };
    const request = async (payload, endpoint = '/api/photos', method = 'PATCH') => {
      const response = await fetch(f.baseUrl + endpoint, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await request(body)).status, 500);
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
    assert.equal(f.h.captured.domain.collections.A[0][field], clean.feeds.A[0][field]);
    fs.writeFileSync(f.jsonPath, JSON.stringify(clean));
    f.fail(true);
    assert.equal((await request(body)).status, 500);
    assert.equal(f.h.captured.domain.collections.A[0][field], clean.feeds.A[0][field]);
    f.fail(false);
    assert.equal((await request(body)).status, 200);
    assert.equal(f.disk().feeds.A[0][field], value);
    assert.equal(f.reconstruct().captured.domain.collections.A[0][field], value);
    assert.equal((await request({ url: 'missing', [field]: value })).status, 404);
    assert.equal((await request({ url: 'old-fixture' })).status, 404);
    if (field === 'rating') assert.equal((await request(body, '/api/photos/rate', 'POST')).status, 200);
  }, { raw: { feeds: { A: [{ url: 'old-fixture', rating: 8 }] } } }));
}

test('pool creation protects duplicate data and retries through REST', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0] }];
  const original = JSON.stringify(duplicate);
  fs.writeFileSync(f.jsonPath, original);
  const body = { name: 'New', keywords: ['forest'] };
  const request = async () => fetch(`${f.baseUrl}/api/pools`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await request()).status, 500);
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
  assert.equal(f.h.captured.domain.collections.New, undefined);
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean));
  f.h.captured.domain.collections.B = [{ ...f.h.captured.domain.collections.A[0] }];
  assert.equal((await request()).status, 500);
  delete f.h.captured.domain.collections.B;
  f.fail(true);
  assert.equal((await request()).status, 500);
  assert.equal(f.h.captured.domain.collections.New, undefined);
  f.fail(false);
  assert.equal((await request()).status, 201);
  assert.deepEqual(f.disk().feeds.New, []);
  assert.deepEqual(f.disk().searchKeywords.New, ['forest']);
  assert.deepEqual(f.reconstruct().captured.domain.collections.New, []);
  assert.equal((await request()).status, 409);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

test('pool deletion preserves disk and original memory duplicates and retries over REST', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.Target[0] }];
  const original = JSON.stringify(duplicate);
  fs.writeFileSync(f.jsonPath, original);
  const request = () => fetch(`${f.baseUrl}/api/pools/Target`, { method: 'DELETE' });
  assert.equal((await request()).status, 500);
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
  assert.equal(f.h.captured.domain.collections.Target.length, 1);
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean));
  // Both occurrences disappear from the candidate when Target is deleted.
  f.h.captured.domain.collections.Target.push({ ...f.h.captured.domain.collections.Target[0] });
  assert.equal((await request()).status, 500);
  assert.equal(f.h.captured.domain.collections.Target.length, 2);
  assert.deepEqual(f.disk(), clean);
  f.h.captured.domain.collections.Target.pop();
  f.fail(true);
  assert.equal((await request()).status, 500);
  assert.equal(f.h.captured.domain.collections.Target.length, 1);
  assert.deepEqual(f.disk(), clean);
  f.fail(false);
  assert.equal((await request()).status, 200);
  assert.equal(f.h.captured.domain.collections.Target, undefined);
  assert.equal(f.disk().feeds.Target, undefined);
  assert.equal(f.reconstruct().captured.domain.collections.Target, undefined);
  assert.equal((await request()).status, 404);
}, { raw: { feeds: { Target: [{ url: 'old-fixture' }], Keep: [{ url: 'keep-fixture' }] }, searchKeywords: { Target: ['forest'], Keep: ['keep'] } } }));

test('pool deletion retries the identical REST request after a failed write', () => withBadgeFixture(async f => {
  const request = () => fetch(`${f.baseUrl}/api/pools/Target`, { method: 'DELETE' });
  f.fail(true);
  assert.equal((await request()).status, 500);
  assert.equal(f.h.captured.domain.collections.Target.length, 1);
  f.fail(false);
  assert.equal((await request()).status, 200);
  assert.equal(f.disk().feeds.Target, undefined);
}, { raw: { feeds: { Target: [{ url: 'old-fixture' }] }, searchKeywords: { Target: ['forest'] } } }));

test('runtime-only widgets leave a newer saved photo untouched', () => withBadgeFixture(async f => {
  const newer = f.disk();
  newer.feeds.A[0].rating = 9;
  fs.writeFileSync(f.jsonPath, JSON.stringify(newer));
  const before = fs.readFileSync(f.jsonPath);
  for (const [widget, value] of Object.entries({
    clock: false, weather: false, indoorEnvironment: false,
    particles: true, auraglow: true, animations: true
  })) {
    const result = await f.patch({ widgets: { [widget]: value } });
    assert.equal(result.status, 200);
    assert.equal(result.body.widgets[widget], value);
    assert.equal(f.disk().feeds.A[0].rating, 9, `${widget} must not overwrite a newer saved rating`);
    assert.deepEqual(fs.readFileSync(f.jsonPath), before);
    assert.equal(f.writes(), 0, `${widget} must not invoke the collection writer`);
  }
  for (const [widgets, visible] of [
    [{clock:true,futureWidget:true},true],
    [{clock:false,blueLightFilter:'invalid'},false]
  ]) {
    const ignored = await f.patch({widgets});
    assert.equal(ignored.status,200); assert.equal(ignored.body.widgets.clock,visible);
    assert.deepEqual(fs.readFileSync(f.jsonPath),before);
    assert.equal(f.writes(),0,'ignored widget fields must not invoke the collection writer');
  }
  const mixedRuntime = await f.patch({ theme: 'Fixture theme', widgets: { clock: true } });
  assert.equal(mixedRuntime.status, 200);
  assert.equal(mixedRuntime.body.widgets.clock, true);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
  assert.equal(f.writes(), 0, 'mixed runtime-only changes must not invoke the collection writer');
  const durable = await f.patch({ widgets: { clock: false, qrcode: true } });
  assert.equal(durable.status, 500, 'a mixed durable save must still refuse a conflicting snapshot');
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'fixture-a', rating: 4 }] }, widgets: { qrcode: false } } }));

test('runtime-only widget optimisation follows ignored fields and preserves accessor input paths', () => withBadgeFixture(async f => {
  const { buildDomainState } = require('./domain/snapshot.js');
  const { reduceDomainCommand } = require('./domain/reducer.js');
  const state = buildDomainState(f.h.state, f.h.captured.domain.collections);
  const hidden = { clock: false, [Symbol('ignored')]: true };
  Object.defineProperty(hidden, 'qrcode', { value: true, enumerable: false });
  const ignored = reduceDomainCommand(state, { type: 'patch-state', payload: { widgets: hidden } });
  assert.equal(ignored.nextState.config.widgets.clock, false);
  assert.equal(ignored.nextState.config.widgets.qrcode, state.config.widgets.qrcode);
  assert(!ignored.effects.some(effect => effect.type === 'persist'), 'ignored widget keys must not trigger a collection write');
  const accessor = {};
  Object.defineProperty(accessor, 'widgets', { enumerable: true, get: () => ({ clock: false }) });
  const widgetAccessor = {};
  Object.defineProperty(widgetAccessor, 'clock', { enumerable: true, get: () => false });
  for (const patch of [accessor, {widgets:widgetAccessor}]) {
    const exotic = reduceDomainCommand(state, { type: 'patch-state', payload: patch });
    assert.equal(exotic.nextState.config.widgets.clock, false);
    assert(exotic.effects.some(effect => effect.type === 'persist'), 'accessor input must retain the existing write path');
  }
}));

test('a runtime-only widget combined with a durable widget is still saved', () => withBadgeFixture(async f => {
  const result = await f.patch({ widgets: { clock: false, qrcode: true } });
  assert.equal(result.status, 200);
  assert.equal(result.body.widgets.clock, false);
  assert.equal(f.disk().widgets.qrcode, true);
  assert.equal(f.disk().widgets.clock, undefined);
  assert.equal(f.writes(), 1);
}, { raw: { feeds: { A: [{ url: 'fixture-a', rating: 4 }] }, widgets: { qrcode: false } } }));

const staleSavedPhotoCases = [
  ['photo edit', f => fetch(`${f.baseUrl}/api/photos`, {method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'fixture-b',rating:7})})],
  ['mark broken', f => fetch(`${f.baseUrl}/api/photos`, {method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'fixture-b',isBroken:true})})],
  ['display setting', f => f.patch({widgets:{qrcode:true}})],
  ['automatic location', f => f.patch({autoLocation:true})],
  ['manual location', f => f.patch({manualLocation:{lat:10.5,lon:20.5,city:'Fixture',regionName:'Fixture',country:'Fixture'}})],
  ['pool policy', f => f.policy({policy:{maxPhotos:500}})],
  ['pool creation', f => fetch(`${f.baseUrl}/api/pools`, {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'New',keywords:['forest']})})],
  ['pool deletion', f => fetch(`${f.baseUrl}/api/pools/B`, {method:'DELETE'})]
];
for (const [name, save] of staleSavedPhotoCases) {
  test(`strict ${name} preserves a newer saved photo`, () => withBadgeFixture(async f => {
    const newer = f.disk();
    newer.feeds.A[0].rating = 9;
    const before = JSON.stringify(newer);
    fs.writeFileSync(f.jsonPath, before);
    assert.equal(f.h.captured.domain.collections.A[0].rating, 4, 'runtime remains older in this synthetic fixture');
    const result = await save(f);
    if (name.endsWith('location')) assert.equal(f.disk().feeds.A[0].rating,9, 'a location save must not overwrite a newer saved photo');
    assert.equal(result.status, 500, 'a mismatched saved view cannot be confirmed as a successful save');
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before, 'the newer saved photo must not be overwritten');
    if (name.endsWith('location')) {
      assert.equal((await save(f)).status,500, 'an identical retry must still refuse the conflict');
      assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
      newer.feeds.A[0].rating=4; fs.writeFileSync(f.jsonPath,JSON.stringify(newer));
      assert.equal((await save(f)).status,200, 'a deliberate retry succeeds after the synthetic conflict is resolved');
      if (name === 'automatic location') assert.equal(f.disk().locationSettings.autoLocation,true);
      else assert.equal(f.disk().locationSettings.manualLocation.city,'Fixture');
    }
    if (name === 'photo edit') assert.equal(f.h.captured.domain.collections.A[1].rating, 3, 'a refused staged edit does not change runtime');
    if (name === 'mark broken') {
      assert.notEqual(f.h.captured.domain.collections.A[1].isBroken,true, 'refusal does not publish the unsaved flag');
      const retry=await save(f);
      assert.equal(retry.status,500,'an identical user retry must not claim an unpersisted broken flag');
      assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
      newer.feeds.A[0].rating=4; fs.writeFileSync(f.jsonPath,JSON.stringify(newer));
      assert.equal((await save(f)).status,200,'the same deliberate retry succeeds after the synthetic conflict is resolved');
      assert.equal(f.disk().feeds.A[1].isBroken,true);
    }
  }, {raw:{feeds:{A:[{url:'fixture-a',rating:4},{url:'fixture-b',rating:3}],B:[{url:'fixture-c',rating:5}]},
    widgets:{qrcode:false},searchKeywords:{A:[],B:[]}}}));
}

test('automatic metadata does not overwrite a newer saved photo', () => withBadgeFixture(async f => {
  const newer=f.disk(); newer.feeds.A[0].rating=9;
  const before=JSON.stringify(newer); fs.writeFileSync(f.jsonPath,before);
  const dispatcher=require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  await assert.rejects(dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture-b',orientation:'landscape',width:900,height:600}}));
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before, 'automatic metadata cannot replace the newer saved photo');
  assert.equal(f.h.captured.domain.collections.A[1].width,undefined, 'refused metadata is not published in memory');
}, {raw:{feeds:{A:[{url:'fixture-a',rating:4},{url:'fixture-b',rating:3}]}}}));

test('automatic metadata protects a saved field absent from the current report', () => withBadgeFixture(async f => {
  const newer=f.disk(); newer.feeds.A[0].height=900;
  const before=JSON.stringify(newer); fs.writeFileSync(f.jsonPath,before);
  const dispatcher=require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  await assert.rejects(dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture-a',orientation:'landscape',width:1024}}));
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
}, {raw:{feeds:{A:[{url:'fixture-a',rating:4,width:500,height:600}]}}}));

test('metadata socket contains an observed saved-photo conflict', () => withBadgeFixture(async f => {
  const newer=f.disk(); newer.feeds.A[0].rating=9;
  const before=JSON.stringify(newer); fs.writeFileSync(f.jsonPath,before);
  f.listeners.get('report-photo-metadata')({url:'fixture-b',orientation:'landscape',width:900,height:600});
  await new Promise(setImmediate);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
  assert.equal(f.h.captured.domain.collections.A[1].width,undefined, 'refused metadata is not published in memory');
}, {raw:{feeds:{A:[{url:'fixture-a',rating:4},{url:'fixture-b',rating:3}]}}}));

test('direct metadata retry handles an omitted orientation after a failed write', () => withBadgeFixture(async f => {
  const dispatcher=require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  f.fail(true);
  await dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture-a',width:900}});
  assert.equal(f.disk().feeds.A[0].orientation,'portrait');
  f.fail(false);
  await dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture-a',width:901}});
  assert.equal(f.disk().feeds.A[0].width,901);
  assert.equal(Object.hasOwn(f.disk().feeds.A[0],'orientation'),false);
}, {raw:{feeds:{A:[{url:'fixture-a',rating:4,orientation:'portrait',width:500}]}}}));

test('strict settings accept a valid legacy file without saved feeds', () => withBadgeFixture(async f => {
  const result = await f.patch({widgets:{qrcode:true}});
  assert.equal(result.status, 200);
  assert.equal(f.disk().widgets.qrcode, true);
  assert.ok(Array.isArray(f.disk().feeds.A), 'existing defaults are still saved on the first edit');
}, {raw:{widgets:{qrcode:false}}}));

test('strict settings do not recreate a collection removed after startup', () => withBadgeFixture(async f => {
  fs.unlinkSync(f.jsonPath); // Only the disposable synthetic fixture file.
  const result = await f.patch({widgets:{qrcode:true}});
  assert.equal(result.status, 500);
  assert.match(result.body.error, /saved and running photos differ or are unavailable/i);
  assert.equal(fs.existsSync(f.jsonPath), false);
}, {raw:{feeds:{A:[{url:'fixture-a',rating:4}]},widgets:{qrcode:false}}}));

test('photo edit refuses duplicates introduced in memory', () => withBadgeFixture(async f => {
  const original = fs.readFileSync(f.jsonPath);
  f.h.captured.domain.collections.B = [{ ...f.h.captured.domain.collections.A[0] }];
  const response = await fetch(`${f.baseUrl}/api/photos`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'old-fixture', rating: 7 }) });
  assert.equal(response.status, 500);
  assert.deepEqual(fs.readFileSync(f.jsonPath), original);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

test('photo edit external adapter reports an unconfirmed save without provider details', () => {
  const h = appFixture('test'); h.exports.createApplication();
  assert.throws(() => h.captured.domain.persistExternalPhotoEdit({ url: 'non-google-fixture', metadata: { loved: true } }),
    /^Error: External photo changes may be in memory; saving could not be confirmed\.$/);
});

test('strict display save refuses proposed in-memory duplicates with clean disk', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  const result = await f.patch({ widgets:{ qrcode:true } });
  assert.equal(result.status, 500);
  assert.match(result.body.error, /duplicate photo urls/i);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode:false } } }));

test('strict pool-policy save refuses disk duplicates and retries honestly after fixture repair', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title:'Other occurrence' }];
  const original = JSON.stringify(duplicate, null, 2) + '\n';
  fs.writeFileSync(f.jsonPath, original);
  const policy = { policy: { maxPhotos:500 } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.policy(policy);
    assert.equal(result.status, 500);
    assert.match(result.body.error, /duplicate photo urls/i);
    assert.equal(f.h.state.poolPolicies.A.maxPhotos, 500, 'memory may already have changed');
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
  }
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only conflict resolution.
  const retry = await f.policy(policy);
  assert.equal(retry.status, 200);
  assert.equal(f.disk().poolPolicies.A.maxPhotos, 500, 'identical retry writes after the conflict is resolved');
  assert.equal(f.writes(), 3);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('strict pool-policy save refuses proposed memory duplicates with clean disk', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  const result = await f.policy({ policy: { maxPhotos:500 } });
  assert.equal(result.status, 500);
  assert.match(result.body.error, /duplicate photo urls/i);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('mixed policy batch protects disk duplicates and retries honestly after fixture repair', () => withBadgeFixture(async f => {
  const clean = f.disk(), seeded = structuredClone(clean);
  seeded.feeds.B = [{ ...seeded.feeds.A[0], title:'Other occurrence' }];
  const before = JSON.stringify(seeded, null, 2) + '\n';
  fs.writeFileSync(f.jsonPath, before);
  const input = { keywords:['changed-fixture'], policy:{ maxPhotos:500 } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.policy(input);
    assert.equal(result.status, 500);
    assert.match(result.body.error, /duplicate photo urls.*memory/i);
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before);
  }
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only conflict resolution.
  assert.equal((await f.policy(input)).status, 200);
  assert.deepEqual(f.disk().searchKeywords.A, ['changed-fixture']);
  assert.equal(f.disk().poolPolicies.A.maxPhotos, 500);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('mixed policy batch protects new in-memory duplicates on a clean disk', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  const result = await f.policy({ keywords:['changed-fixture'], policy:{ maxPhotos:500 } });
  assert.equal(result.status, 500);
  assert.match(result.body.error, /duplicate photo urls/i);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('mixed policy batch rechecks every save and reports earlier completed effects', () => withBadgeFixture(async f => {
  const input = { keywords:['changed-fixture'], policy:{ maxPhotos:500 },
    feedConfigs:{ unsplash:{ enabled:true, keywords:['fixture'] } } };
  f.onWrite(count => {
    if (count !== 2) return;
    const document = f.disk();
    document.feeds.B = [{ ...document.feeds.A[0], title:'Concurrent fixture occurrence' }];
    fs.writeFileSync(f.jsonPath, JSON.stringify(document));
  });
  const failed = await f.policy(input);
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /duplicate photo urls/i);
  assert.equal(f.writes(), 3, 'last feed-config write was attempted and refused');
  assert.equal(f.disk().feeds.B[0].url, 'old-fixture', 'later write did not erase the duplicate');
  assert.deepEqual(f.disk().searchKeywords.A, ['changed-fixture'], 'earlier write remains committed');
  assert.equal(f.disk().poolPolicies.A.maxPhotos, 500, 'completed policy write is not rolled back');
  f.onWrite(null);
  const repaired = f.disk(); delete repaired.feeds.B; // Fixture-only conflict resolution.
  fs.writeFileSync(f.jsonPath, JSON.stringify(repaired));
  assert.equal((await f.policy(input)).status, 200);
  assert.equal(f.disk().feedConfigs.A.unsplash.enabled, true);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('clean mixed pool batch still persists keywords, policy and source configuration', () => withBadgeFixture(async f => {
  const result = await f.policy({ keywords:['changed-fixture'], policy:{ maxPhotos:500 },
    feedConfigs:{ unsplash:{ enabled:true, keywords:['fixture'] } } });
  assert.equal(result.status, 200);
  assert.deepEqual(f.disk().searchKeywords.A, ['changed-fixture']);
  assert.equal(f.disk().poolPolicies.A.maxPhotos, 500);
  assert.equal(f.disk().feedConfigs.A.unsplash.enabled, true);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

for (const endpoint of ['pool', 'config']) {
  test(`keyword guard: ${endpoint} rejects duplicates and identical retry really writes`, () => withBadgeFixture(async f => {
    const clean = f.disk(), duplicate = structuredClone(clean);
    duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title:'Other occurrence' }];
    const before = JSON.stringify(duplicate, null, 2) + '\n';
    fs.writeFileSync(f.jsonPath, before);
    const submit = () => endpoint === 'pool' ? f.policy({keywords:['changed-fixture']})
      : f.keyword({category:'A', keywords:['changed-fixture']});
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await submit();
      assert.equal(result.status, 500);
      assert.match(result.body.error, /duplicate photo urls.*memory/i);
      assert.deepEqual(f.h.state.searchKeywords.A, ['changed-fixture'], 'failed save may already have changed memory');
      assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before);
    }
    fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only resolution.
    assert.equal((await submit()).status, 200);
    assert.deepEqual(f.disk().searchKeywords.A, ['changed-fixture'], 'identical retry really persisted');
    assert.equal(f.writes(), 3);
  }, { raw:{feeds:{A:[{url:'old-fixture'}]}, searchKeywords:{A:['before-fixture']}} }));
}

for (const [field, beforeValue, desired] of [
  ['scaleMode', 'cover', 'contain'],
  ['splitPortrait', false, true]
]) {
  test(`layout guard: ${field} refuses duplicate snapshot and retries an identical value`, () => withBadgeFixture(async f => {
    const clean = f.disk(), duplicate = structuredClone(clean);
    duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title: 'Other occurrence' }];
    const original = JSON.stringify(duplicate, null, 2) + '\n';
    fs.writeFileSync(f.jsonPath, original);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await f.patch({ [field]: desired });
      assert.equal(response.status, 500, 'unsafe duplicate snapshot must not be reported saved');
      assert.equal(f.h.state[field], desired, 'a failed save may already have changed memory');
      assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
    }
    fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only conflict resolution.
    assert.equal((await f.patch({ [field]: desired })).status, 200);
    assert.equal(f.disk()[field], desired);
    assert.equal(f.reconstruct().state[field], desired, 'fresh process retains the explicit retry');
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, [field]: beforeValue } }));
}

for (const [field, beforeValue, desired] of [
  ['scaleMode', 'cover', 'contain'],
  ['splitPortrait', false, true]
]) {
  test(`layout guard: ${field} REST reports failures and identical retry persists`, () => withBadgeFixture(async f => {
    const oldBytes = fs.readFileSync(f.jsonPath);
    f.fail(true);
    assert.equal((await f.patch({ [field]: desired })).status, 500);
    assert.equal(f.h.state[field], desired);
    assert.deepEqual(fs.readFileSync(f.jsonPath), oldBytes);
    f.fail(false);
    const writes = f.writes();
    assert.equal((await f.patch({ [field]: desired })).status, 200);
    assert.equal(f.writes(), writes + 1);
    assert.equal(f.disk()[field], desired);
    assert.equal(f.reconstruct().state[field], desired);
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, [field]: beforeValue } }));
}

test('quick settings REST confirms theme, speed and night ratio without claiming persistence', () => withBadgeFixture(async f => {
  for (const patch of [{ theme: 'Cosmic Night' }, { slideshowInterval: 60000 }, { nightPercentage: 0 }, { nightPercentage: 100 }]) {
    const response = await f.patch(patch);
    assert.equal(response.status, 200);
    for (const [field, value] of Object.entries(patch)) {
      assert.equal(response.body[field], value);
      assert.equal(f.h.state[field], value);
    }
  }
  assert.equal(f.listeners.has('change-theme'), false);
  assert.equal(f.listeners.has('change-interval'), false);
  assert.equal(f.listeners.has('change-night-percentage'), false);
  assert.equal(f.disk().theme, undefined);
  assert.equal(f.disk().slideshowInterval, undefined);
  assert.equal(f.disk().nightPercentage, undefined);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

test('quick settings REST rejects invalid night ratios without applying mixed patches', () => withBadgeFixture(async f => {
  for (const value of [-1, 100.1, null, '50', true, [], {}]) {
    const before = f.h.state.nightPercentage;
    const theme = f.h.state.theme;
    const response = await f.patch({ nightPercentage: value, theme: 'Cosmic Night' });
    assert.equal(response.status, 400, `expected rejection for ${JSON.stringify(value)}`);
    assert.equal(f.h.state.nightPercentage, before);
    assert.equal(f.h.state.theme, theme);
  }
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

test('layout guard: mixed patch reports a disk failure and an identical retry persists', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath);
  const input = { scaleMode: 'contain', splitPortrait: true, theme: 'dark' };
  f.fail(true);
  assert.equal((await f.patch(input)).status, 500);
  assert.equal(f.h.state.scaleMode, input.scaleMode);
  assert.equal(f.h.state.splitPortrait, input.splitPortrait);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
  f.fail(false);
  assert.equal((await f.patch(input)).status, 200);
  assert.equal(f.disk().scaleMode, input.scaleMode);
  assert.equal(f.disk().splitPortrait, input.splitPortrait);
  assert.equal(f.h.state.theme, input.theme);
  assert.equal(f.disk().theme, undefined, 'theme retains its existing runtime-only contract');
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, scaleMode: 'cover', splitPortrait: false } }));

test('layout guard refuses duplicate rows newly present in memory', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  assert.equal((await f.patch({ scaleMode: 'contain' })).status, 500);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, scaleMode: 'cover' } }));

for (const value of [0, 100]) {
  test(`split crop guard: ${value} refuses duplicate disk and retries the same value`, () => withBadgeFixture(async f => {
    const clean=f.disk(), duplicate=structuredClone(clean);
    duplicate.feeds.B=[{...duplicate.feeds.A[0],title:'Other occurrence'}];
    const before=JSON.stringify(duplicate,null,2)+'\n';fs.writeFileSync(f.jsonPath,before);
    for(let attempt=0;attempt<2;attempt++) {
      const response=await f.patch({splitCropPercent:value});
      assert.equal(response.status,500,'unsafe snapshot must not report success');
      assert.equal(f.h.state.splitCropPercent,value,'memory may already have changed');
      assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
    }
    fs.writeFileSync(f.jsonPath,JSON.stringify(clean)); // Fixture-only conflict resolution.
    assert.equal((await f.patch({splitCropPercent:value})).status,200);
    assert.equal(f.disk().splitCropPercent,value);
    assert.equal(f.reconstruct().state.splitCropPercent,value);
  },{raw:{feeds:{A:[{url:'old-fixture'}]},splitCropPercent:50}}));
}

test('split crop guard: REST failure and identical retry persist', () => withBadgeFixture(async f => {
  const before=fs.readFileSync(f.jsonPath);f.fail(true);
  assert.equal((await f.patch({splitCropPercent:75})).status,500);
  assert.equal(f.h.state.splitCropPercent,75);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  f.fail(false);const writes=f.writes();
  assert.equal((await f.patch({splitCropPercent:75})).status,200);
  assert.equal(f.writes(),writes+1);
  assert.equal(f.disk().splitCropPercent,75);
},{raw:{feeds:{A:[{url:'old-fixture'}]},splitCropPercent:50}}));

test('layout guard recognizes only own supported preference values', () => {
  const { hasDurableLayoutPreference } = require('./domain/statePatch.js');
  for (const patch of [{ scaleMode: 'cover' }, { scaleMode: 'contain' }, { splitPortrait: false }, { splitPortrait: true }, { splitCropPercent: 0 }, { splitCropPercent: 100 }])
    assert.equal(hasDurableLayoutPreference(patch), true);
  for (const patch of [null, {}, { splitPortrait: 'false' }, { scaleMode: 'invalid' }, { splitCropPercent: -1 }, { splitCropPercent: 101 }, { splitCropPercent: 3.5 }, { splitCropPercent: '50' }, Object.create({ scaleMode: 'cover' })])
    assert.equal(hasDurableLayoutPreference(patch), false);
});

test('global exclusion guard preserves duplicates and retries an identical value', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title: 'Other occurrence' }];
  const before = JSON.stringify(duplicate, null, 2) + '\n';
  fs.writeFileSync(f.jsonPath, before);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.patch({ excludedKeywords: ['fixture-exclusion'] });
    assert.equal(result.status, 500, 'duplicate snapshot must not be reported as saved');
    assert.deepEqual(f.h.state.excludedKeywords, ['fixture-exclusion'], 'memory may already have changed');
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before);
  }
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only conflict resolution.
  assert.equal((await f.patch({ excludedKeywords: ['fixture-exclusion'] })).status, 200);
  assert.deepEqual(f.disk().excludedKeywords, ['fixture-exclusion'], 'identical retry really persisted');
  assert.deepEqual(f.reconstruct().state.excludedKeywords, ['fixture-exclusion'], 'fresh reconstruction retains the exclusion');
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, excludedKeywords: [] } }));

test('global exclusion guard reports disk failures and persists identical mixed retry', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath);
  f.fail(true);
  const input = { excludedKeywords: ['fixture-exclusion'], theme: 'dark' };
  assert.equal((await f.patch(input)).status, 500);
  assert.deepEqual(f.h.state.excludedKeywords, input.excludedKeywords);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
  f.fail(false);
  assert.equal((await f.patch(input)).status, 200);
  assert.deepEqual(f.disk().excludedKeywords, input.excludedKeywords);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, excludedKeywords: [] } }));

test('global exclusion guard refuses proposed duplicate rows', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  assert.equal((await f.patch({ excludedKeywords: ['fixture-exclusion'] })).status, 500);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, excludedKeywords: [] } }));

test('keyword guard: proposed in-memory duplicate cannot overwrite clean disk', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  const result = await f.policy({ keywords:['changed-fixture'] });
  assert.equal(result.status, 500);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw:{feeds:{A:[{url:'old-fixture'}]}} }));

test('keyword guard: later source write is protected after earlier successful keyword write', () => withBadgeFixture(async f => {
  f.onWrite(count => {
    if (count !== 1) return;
    const document = f.disk(); document.feeds.B = [{ ...document.feeds.A[0] }];
    fs.writeFileSync(f.jsonPath, JSON.stringify(document));
  });
  const result = await f.policy({keywords:['changed-fixture'], feedConfigs:{unsplash:{enabled:true}}});
  assert.equal(result.status, 500);
  assert.match(result.body.error, /duplicate photo urls/i);
  assert.deepEqual(f.disk().searchKeywords.A, ['changed-fixture'], 'earlier write remains committed');
  assert.equal(f.disk().feeds.B[0].url, 'old-fixture', 'later write did not delete the duplicate');
  assert.equal(f.writes(), 2);
}, { raw:{feeds:{A:[{url:'old-fixture'}]}} }));

test('keyword guard: identical clean submission persists; missing pool does not write', () => withBadgeFixture(async f => {
  const input = {keywords:['changed-fixture']};
  assert.equal((await f.policy(input)).status, 200);
  assert.equal((await f.policy(input)).status, 200);
  assert.equal(f.writes(), 2, 'explicit identical submission re-persists');
  assert.deepEqual(f.disk().searchKeywords.A, ['changed-fixture']);
  const before = f.writes();
  assert.equal((await f.keyword({category:'missing', keywords:['fixture']})).status, 404);
  assert.equal((await f.policy({keywords:['fixture']}, 'missing')).status, 404);
  assert.equal(f.writes(), before);
}, { raw:{feeds:{A:[{url:'old-fixture'}]}} }));

test('source guard: disk duplicates refuse repeated explicit save until fixture-only repair', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0], title:'Other occurrence' }];
  const before = JSON.stringify(duplicate, null, 2) + '\n';
  fs.writeFileSync(f.jsonPath, before);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.sourcePatch({enabled:true});
    assert.equal(result.status, 500);
    assert.match(result.body.error, /duplicate photo urls.*memory/i);
    assert.equal(f.h.state.feedConfigs.A.unsplash.enabled, true, 'memory may already have changed');
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before);
  }
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean)); // Fixture-only repair.
  assert.equal((await f.sourcePatch({enabled:true})).status, 200);
  assert.equal(f.disk().feedConfigs.A.unsplash.enabled, true, 'identical retry really persists');
  assert.equal(f.writes(), 3);
}, { raw:{feeds:{A:[{url:'old-fixture'}]},feedConfigs:{A:{unsplash:{enabled:false}}}} }));

test('source guard: proposed in-memory duplicates refuse a source save', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath), collections = f.h.captured.domain.collections;
  collections.B = [{ ...collections.A[0] }];
  assert.equal((await f.sourcePatch({enabled:true})).status, 500);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
}, { raw:{feeds:{A:[{url:'old-fixture'}]},feedConfigs:{A:{unsplash:{enabled:false}}}} }));

test('source guard: injected disk error is returned, then identical retry writes', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath);
  f.fail(true);
  const result = await f.sourcePatch({enabled:true});
  assert.equal(result.status, 500);
  assert.equal(f.h.state.feedConfigs.A.unsplash.enabled, true);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
  f.fail(false);
  assert.equal((await f.sourcePatch({enabled:true})).status, 200);
  assert.equal(f.disk().feedConfigs.A.unsplash.enabled, true);
  assert.equal(f.writes(), 2);
}, { raw:{feeds:{A:[{url:'old-fixture'}]},feedConfigs:{A:{unsplash:{enabled:false}}}} }));

test('source guard: a later source write in a source-only batch rechecks duplicates', () => withBadgeFixture(async f => {
  f.onWrite(count => {
    if (count !== 1) return;
    const document = f.disk(); document.feeds.B = [{ ...document.feeds.A[0] }];
    fs.writeFileSync(f.jsonPath, JSON.stringify(document));
  });
  const result = await f.policy({feedConfigs:{unsplash:{enabled:true},wallhaven:{enabled:true}}});
  assert.equal(result.status, 500);
  assert.match(result.body.error, /duplicate photo urls/i);
  assert.equal(f.disk().feedConfigs.A.unsplash.enabled, true, 'earlier effect is not rolled back');
  assert.equal(f.disk().feeds.B[0].url, 'old-fixture');
  assert.equal(f.writes(), 2);
}, { raw:{feeds:{A:[{url:'old-fixture'}]}} }));

test('source guard: explicit identical source save writes; missing pool never writes', () => withBadgeFixture(async f => {
  assert.equal((await f.sourcePatch({enabled:true})).status, 200);
  assert.equal((await f.sourcePatch({enabled:true})).status, 200);
  assert.equal(f.writes(), 2);
  const before=f.writes();
  assert.equal((await f.sourcePatch({enabled:true}, 'missing')).status, 404);
  assert.equal(f.writes(), before);
}, { raw:{feeds:{A:[{url:'old-fixture'}]}} }));

const syntheticCrawlRefresh = (f, kind, crawlCollections, onBroadcast) => {
  if (kind === 'recrawl') {
    const {executeRecrawlPass}=require('./jobs/recrawl.js');
    return ()=>executeRecrawlPass({...f.h.captured.recrawl,categories:['A'],crawlCollections,
      buildActiveFeed:(_categories,rows)=>rows.A,getActiveCategories:()=>['A'],
      broadcastStateSync:onBroadcast,triggerImageAnalysisBackground:async()=>{}});
  }
  const {createEnvironmentRefreshRuntime}=require('./runtime/environmentRefresh.js');
  const runtime=createEnvironmentRefreshRuntime({...f.h.captured.daily,fsImpl:{existsSync:()=>false},now:()=>123456,log:quiet,crawlCollections,
    activeFeedRuntime:{refreshActiveFeed:onBroadcast},broadcastStateSync:onBroadcast,triggerImageAnalysisBackground:async()=>{}});
  return ()=>runtime.updateFeedsDaily();
};

// A background crawl must not replace a newer saved photo with its older runtime copy.
for (const kind of ['recrawl', 'daily']) for (const manualFeeds of [false, true]) {
  test(`strict ${kind} refuses a newer saved photo without manual references (manual feeds=${manualFeeds})`, () => withBadgeFixture(async f => {
    const collections=f.h.captured.domain.collections, runtimeBefore=structuredClone(collections);
    const newer=f.disk(); newer.feeds.A[0].rating=9;
    const before=JSON.stringify(newer); fs.writeFileSync(f.jsonPath,before);
    const crawlCollections=async rows=>({updatedAny:true,updatedCollections:{A:[...rows.A,{url:'new-fixture'}]}});
    let broadcasts=0, failure;
    const refresh=syntheticCrawlRefresh(f,kind,crawlCollections,()=>broadcasts++);
    try { await refresh(); } catch (error) { failure=error; }
    assert.equal(f.disk().feeds.A[0].rating,9, 'a newer saved rating is not overwritten');
    assert.match(failure?.message ?? '',/saving could not be confirmed/i);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before, 'the newer saved file remains unchanged');
    assert.deepEqual(collections,runtimeBefore, 'a refused crawl does not replace the running collections');
    assert.equal(broadcasts,0);
    newer.feeds.A[0].rating=4; fs.writeFileSync(f.jsonPath,JSON.stringify(newer));
    assert.equal((await refresh()).updatedAny,true, 'a deliberate retry succeeds after the fixture conflict is resolved');
    assert.equal(f.disk().feeds.A[0].rating,4);
    assert.ok(f.disk().feeds.A.some(photo=>photo.url==='new-fixture'));
    assert.ok(collections.A.some(photo=>photo.url==='new-fixture'));
    assert.ok(broadcasts>0);
  }, {manualFeeds,raw:{feeds:{A:[{url:'fixture-a',rating:4},{url:'fixture-b',rating:3}]}}}));
}

// A save can commit before its acknowledgement is lost: never replay it automatically.
for (const kind of ['recrawl', 'daily']) {
  test(`strict ${kind} keeps a committed but unconfirmed refresh on disk`, () => withBadgeFixture(async f => {
    const collections=f.h.captured.domain.collections, runtimeBefore=structuredClone(collections);
    const crawlCollections=async rows=>({updatedAny:true,updatedCollections:{A:[...rows.A,{url:'new-fixture'}]}});
    let broadcasts=0;
    const refresh=syntheticCrawlRefresh(f,kind,crawlCollections,()=>broadcasts++);
    f.onWrite(()=>{throw new Error('synthetic acknowledgement lost after write');});
    await assert.rejects(refresh(),/saving could not be confirmed/i);
    assert.equal(f.writes(),1, 'the write was attempted once');
    assert.deepEqual(collections,runtimeBefore, 'unconfirmed save did not publish memory');
    assert.ok(f.disk().feeds.A.some(photo=>photo.url==='new-fixture'), 'the first write may already have committed');
    const after=fs.readFileSync(f.jsonPath,'utf8');
    f.onWrite(null);
    await assert.rejects(refresh(),/saving could not be confirmed/i);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),after, 'a deliberate retry does not overwrite the committed state');
    assert.deepEqual(collections,runtimeBefore); assert.equal(broadcasts,0);
  }, {manualFeeds:true,raw:{feeds:{A:[{url:'fixture-a',rating:4},{url:'fixture-b',rating:3}]}}}));
}

// Job-only guard: do not let a strict snapshot discard duplicate occurrences.
for (const kind of ['recrawl', 'vision', 'daily']) {
  test(`strict ${kind} save refuses duplicate-containing disk without false success`, () => withBadgeFixture(async f => {
    const collections = f.h.captured.domain.collections, seeded = f.disk();
    seeded.feeds.B = [{ ...seeded.feeds.A[0], title: 'Other occurrence' }];
    fs.writeFileSync(f.jsonPath, JSON.stringify(seeded, null, 2) + '\n');
    const before = fs.readFileSync(f.jsonPath);
    let broadcasts = 0;
    if (kind === 'recrawl') {
      const { createRecrawlJobService } = require('./jobs/recrawl.js');
      const service = createRecrawlJobService({ ...f.h.captured.recrawl, io:{emit() {}},
        crawlCollections:async () => ({updatedCollections:{A:[{url:'new-fixture'}]},updatedAny:true}),
        buildActiveFeed:(_categories, rows) => rows.A, getActiveCategories:() => ['A'],
        broadcastStateSync:() => { broadcasts++; }, triggerImageAnalysisBackground:async () => {},
        createJobId:() => 'duplicate-recrawl'
      });
      await service.submit({categories:['A']}); await service.waitForIdle();
      const job = service.getLatestJob();
      assert.equal(job.status, 'failed');
      assert.match(job.error, /duplicate.*memory|memory.*duplicate/i);
      const { createRecrawlFeedback, observeRecrawlEvent } = await loadJobStatus();
      assert.equal(observeRecrawlEvent(createRecrawlFeedback(), 'job-status', job).message, job.error);
      assert.equal(collections.A[0].url, 'old-fixture', 'a refused crawl leaves memory unchanged');
    } else if (kind === 'vision') {
      const { createImageAnalysisRunner, createVisionAnalysisJobService } = require('./jobs/visionAnalysis.js');
      f.h.state.visionConfig = {apiUrl:'http://fixture.invalid'};
      const runner = createImageAnalysisRunner({ ...f.h.captured.runnerOptions,
        analysisRestricted:false, isTestMode:() => false, log:quiet, analyzeImageContent:async () => tags,
        broadcastStateSync:() => { broadcasts++; } });
      const service = createVisionAnalysisJobService({state:f.h.state, collections, io:{emit() {}},
        getActiveCategories:() => ['A'], triggerImageAnalysisBackground:runner,
        createJobId:() => 'duplicate-vision'});
      await service.submit({categories:['A']}); await service.waitForIdle();
      const job = service.getLatestJob();
      assert.equal(job.status, 'failed');
      assert.match(job.error, /duplicate.*memory|memory.*duplicate/i);
      const { projectJobStatus } = await loadJobStatus();
      assert.equal(projectJobStatus(job).message, job.error);
      assert.equal(collections.A[0].isRain, true);
    } else {
      const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
      const runtime = createEnvironmentRefreshRuntime({ ...f.h.captured.daily,
        fsImpl: { existsSync: () => false }, now: () => 123456, log:quiet,
        crawlCollections:async () => ({updatedAny:true,updatedCollections:{A:[{url:'new-fixture'}]}}),
        activeFeedRuntime:{refreshActiveFeed:() => { broadcasts++; }},
        broadcastStateSync:() => { broadcasts++; }, triggerImageAnalysisBackground:async () => { broadcasts++; }
      });
      await assert.rejects(runtime.updateFeedsDaily(), /duplicate.*memory|memory.*duplicate/i);
      assert.equal(collections.A[0].url, 'old-fixture', 'a refused crawl leaves memory unchanged');
    }
    assert.equal(broadcasts, 0, 'no success refresh/broadcast after refusal');
    assert.deepEqual(fs.readFileSync(f.jsonPath), before, 'the original file stays unchanged');
    assert.equal(f.writes(), 1, 'the actual composed writer is reached');
    assert(collections.A.length > 0, 'the current collection remains available');
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));
}

test('strict job save refuses new duplicate occurrences before replacing a clean file', () => withBadgeFixture(async f => {
  const before = fs.readFileSync(f.jsonPath);
  const duplicate = { A:[{url:'same-fixture'}], B:[{url:'same-fixture'}] };
  for (const candidate of [duplicate, { A:[{url:'same-fixture'},{url:'same-fixture'}] }]) {
    assert.throws(() => f.h.captured.daily.persistCollections(candidate, f.h.state, { rejectDuplicateUrls:false }),
      /duplicate.*memory|memory.*duplicate/i, 'job caller cannot disable the guard');
    assert.deepEqual(fs.readFileSync(f.jsonPath), before);
  }
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

// Isolated actual job lifecycles: crawl commits before memory; Vision retains its existing semantics.
for (const fail of [true, false]) {
  test(`recrawl job reports ${fail ? 'failed save' : 'persisted success'} through composed writer`, () => withBadgeFixture(async f => {
    const { createRecrawlJobService } = require('./jobs/recrawl.js');
    const collections = f.h.captured.domain.collections, events = [];
    const prior = f.disk(); let broadcasts = 0;
    f.fail(fail);
    const service = createRecrawlJobService({ ...f.h.captured.recrawl,
      io:{emit:(event,payload) => events.push({event,payload})},
      crawlCollections:async () => ({updatedCollections:{A:[{url:'fresh-fixture'}]},updatedAny:true}),
      buildActiveFeed:(_categories, rows) => rows.A,
      getActiveCategories:() => ['A'], broadcastStateSync:() => { broadcasts += 1; },
      triggerImageAnalysisBackground:async () => {}, createJobId:() => 'fixture-recrawl'
    });
    await service.submit({categories:['A']}); await service.waitForIdle();
    const job = service.getLatestJob();
    assert.equal(job.status, fail ? 'failed' : 'succeeded');
    assert.equal(collections.A[0].url, fail ? 'old-fixture' : 'fresh-fixture', 'crawl publishes only after the writer returns');
    assert.equal(f.writes(), 1);
    if (fail) {
      assert.match(job.error, /memory.*not be confirmed/i);
      const { createRecrawlFeedback, observeRecrawlEvent } = await loadJobStatus();
      const visible = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', job);
      assert.equal(visible.status, 'error');
      assert.equal(visible.message, job.error, 'client retains partial-application warning');
      assert.deepEqual(f.disk(), prior);
      assert.equal(broadcasts, 0);
      assert(events.some(({event,payload}) => event === 'job-status' && payload.status === 'failed'));
      assert(!events.some(({event}) => event === 'recrawl-complete'));
    } else {
      assert.equal(f.disk().feeds.A[0].url, 'fresh-fixture');
      assert.equal(broadcasts, 1);
    }
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

  test(`vision job reports ${fail ? 'failed save' : 'persisted success'} through composed writer`, () => withBadgeFixture(async f => {
    const { createImageAnalysisRunner, createVisionAnalysisJobService } = require('./jobs/visionAnalysis.js');
    const collections = f.h.captured.domain.collections, events = [], prior = f.disk();
    let broadcasts = 0;
    f.h.state.visionConfig = {apiUrl:'http://fixture.invalid'};
    f.fail(fail);
    const runner = createImageAnalysisRunner({ ...f.h.captured.runnerOptions,
      analysisRestricted:false, isTestMode:() => false, log:quiet, broadcastStateSync:() => { broadcasts += 1; } });
    const service = createVisionAnalysisJobService({state:f.h.state, collections,
      io:{emit:(event,payload) => events.push({event,payload})}, getActiveCategories:() => ['A'],
      triggerImageAnalysisBackground:runner, createJobId:() => 'fixture-vision'});
    await service.submit({categories:['A']}); await service.waitForIdle();
    const job = service.getLatestJob();
    assert.equal(job.status, fail ? 'failed' : 'succeeded');
    assert.equal(collections.A[0].isRain, true, 'memory changes are not rolled back');
    assert.equal(f.writes(), 1);
    if (fail) {
      assert.match(job.error, /memory.*not be confirmed/i);
      const { projectJobStatus } = await loadJobStatus();
      const visible = projectJobStatus(job);
      assert.equal(visible.status, 'error');
      assert.equal(visible.message, job.error, 'client retains partial-application warning');
      assert.deepEqual(f.disk(), prior);
      assert.equal(broadcasts, 0);
      assert(!events.some(({event,payload}) => event === 'job-status' && payload.status === 'succeeded'));
    } else {
      assert.equal(f.disk().feeds.A[0].isRain, true);
      assert.equal(broadcasts, 1);
    }
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));
}

test('recrawl after failed save does not imply a no-update pass saved its candidate', () => withBadgeFixture(async f => {
  const { createRecrawlJobService } = require('./jobs/recrawl.js');
  const collections = f.h.captured.domain.collections, events = [], before = f.disk();
  let nextId = 0, calls = 0;
  const service = createRecrawlJobService({ ...f.h.captured.recrawl,
    io:{emit:(event,payload) => events.push({event,payload})},
    crawlCollections:async () => ++calls === 1
      ? {updatedCollections:{A:[{url:'fresh-fixture'}]},updatedAny:true}
      : {updatedCollections:{A:collections.A},updatedAny:false},
    buildActiveFeed:(_categories, rows) => rows.A,
    getActiveCategories:() => ['A'], broadcastStateSync:() => {},
    triggerImageAnalysisBackground:async () => {}, createJobId:() => `recrawl-retry-${++nextId}`
  });
  f.fail(true); await service.submit({categories:['A']}); await service.waitForIdle();
  assert.equal(service.getLatestJob().status, 'failed');
  assert.equal(collections.A[0].url, 'old-fixture', 'the failed candidate was not published');
  assert.deepEqual(f.disk(), before);
  f.fail(false); await service.submit({categories:['A']}); await service.waitForIdle();
  const retry = service.getLatestJob();
  assert.equal(retry.status, 'succeeded');
  assert.equal(retry.result.updatedAny, false);
  assert.match(retry.progress.message, /not saved by this pass/i);
  assert.equal(f.writes(), 1, 'no new implicit persistence');
  assert.deepEqual(f.disk(), before);
  const published = events.filter(({event}) => event === 'job-status').at(-1).payload;
  assert.equal(published.status, 'succeeded');
  assert.equal(published.progress.message, retry.progress.message);
  const { createRecrawlFeedback, observeRecrawlEvent } = await loadJobStatus();
  const visible = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', retry);
  assert.equal(visible.message, retry.progress.message);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('vision retry with no returned tags does not imply an earlier failed save was recovered', () => withBadgeFixture(async f => {
  const { createImageAnalysisRunner, createVisionAnalysisJobService } = require('./jobs/visionAnalysis.js');
  const collections = f.h.captured.domain.collections, prior = f.disk();
  let analyze = true, id = 0;
  f.h.state.visionConfig = {apiUrl:'http://fixture.invalid'};
  const runner = createImageAnalysisRunner({ ...f.h.captured.runnerOptions,
    analysisRestricted:false, isTestMode:() => false, log:quiet, analyzeImageContent:async () => analyze ? tags : null });
  const service = createVisionAnalysisJobService({collections, io:{emit() {}},
    getActiveCategories:() => ['A'], triggerImageAnalysisBackground:runner,
    createJobId:() => `vision-retry-${++id}`});
  f.fail(true); await service.submit({categories:['A']}); await service.waitForIdle();
  assert.equal(service.getLatestJob().status, 'failed');
  assert.equal(collections.A[0].isRain, true);
  assert.deepEqual(f.disk(), prior);
  f.fail(false); analyze = false;
  await service.submit({categories:['A']}); await service.waitForIdle();
  const retry = service.getLatestJob();
  assert.equal(retry.status, 'succeeded');
  assert.equal(retry.result.taggedCount, 0);
  assert.match(retry.progress.message, /no result/i);
  assert.match(retry.progress.message, /not saved by this pass/i);
  assert.equal(f.writes(), 1, 'no additional implicit write');
  assert.deepEqual(f.disk(), prior);
  const { projectJobStatus } = await loadJobStatus();
  assert.equal(projectJobStatus(retry).message, retry.progress.message);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('direct recrawl and daily refresh both use strict collection persistence', () => withBadgeFixture(async f => {
  f.fail(true);
  await f.h.captured.domain.runCrawler({categories:['A']});
  const collections = f.h.captured.domain.collections;
  assert.throws(() => f.h.captured.recrawlPass.persistCollections(collections, f.h.state), /memory.*not be confirmed/i);
  assert.throws(() => f.h.captured.daily.persistCollections(collections, f.h.state), /memory.*not be confirmed/i);
  assert.equal(f.writes(), 2);
}));

for (const scenario of ['failure', 'success', 'no-update']) {
  test(`daily feed ${scenario} uses composed persistence without false success`, () => withBadgeFixture(async f => {
    const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
    const before = f.disk(), effects = [], changed = scenario !== 'no-update';
    f.fail(scenario === 'failure');
    const runtime = createEnvironmentRefreshRuntime({ ...f.h.captured.daily,
      fsImpl: { existsSync: () => false }, now: () => 123456, log: quiet,
      crawlCollections: async () => ({ updatedAny: changed, updatedCollections: { A: [{ url: 'daily-fixture' }] } }),
      activeFeedRuntime: { refreshActiveFeed: () => effects.push('refresh') },
      broadcastStateSync: () => effects.push('broadcast'),
      triggerImageAnalysisBackground: async () => { effects.push('vision'); }
    });
    if (scenario === 'failure') {
      await assert.rejects(runtime.updateFeedsDaily(), /memory.*not be confirmed/i);
      assert.deepEqual(f.disk(), before, 'failed write leaves saved snapshot unchanged');
      assert.equal(f.h.captured.daily.collections.A[0].url, 'old-fixture', 'failed save leaves the running feed unchanged');
      assert.deepEqual(effects, [], 'no success broadcast or follow-on analysis');
      assert.equal(f.writes(), 1);
    } else {
      const result = await runtime.updateFeedsDaily();
      assert.equal(result.updatedAny, changed);
      assert.equal(f.writes(), Number(changed));
      if (changed) {
        assert.equal(f.disk().feeds.A[0].url, 'daily-fixture');
        assert.equal(f.disk().lastFeedUpdated, 123456, 'actual feed timestamp is forwarded');
        assert.deepEqual(effects, ['refresh', 'broadcast', 'vision']);
      } else {
        assert.deepEqual(f.disk(), before);
        assert.deepEqual(effects, []);
      }
    }
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));
}

test('owned daily callbacks log strict save failures without reporting success', () => withBadgeFixture(async f => {
  const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
  const effects = [], errors = [], diskBefore = f.disk(), collections = f.h.captured.daily.collections;
  f.fail(true);
  const h = appFixture('production', {
    initialState: f.h.state,
    snapshotLoader: () => ({ collections, persistedState: {} }),
    collectionWriter: f.h.captured.daily.persistCollections,
    consoleSink: { ...quiet, error: (...args) => errors.push(args) },
    environmentRefreshFactory: options => createEnvironmentRefreshRuntime({ ...options,
      fsImpl: { existsSync: () => false }, now: () => 123456, log: quiet,
      crawlCollections: async () => ({ updatedAny: true, updatedCollections: { A: [{ url: 'daily-scheduled-fixture' }] } }),
      activeFeedRuntime: { refreshActiveFeed: () => effects.push('refresh') },
      broadcastStateSync: () => effects.push('broadcast'),
      triggerImageAnalysisBackground: async () => { effects.push('vision'); }
    })
  });
  const app = h.exports.createApplication();
  try {
    app.startServer();
    const initial = h.timers.filter(handle => handle.delay === 5000).at(-1);
    const periodic = h.intervals.find(handle => handle.delay === 4 * 60 * 60 * 1000);
    assert.ok(initial && periodic, 'real owned startup and periodic callbacks registered');
    for (const [handle, label] of [[initial, 'initial'], [periodic, 'scheduled']]) {
      handle.fn(); await flush();
      const found = errors.find(([message, error]) => message === `Error in ${label} feed update:`
        && /memory.*not be confirmed/i.test(error?.message));
      assert.ok(found, label + ' rejection logged');
    }
    assert.equal(f.writes(), 2);
    assert.equal(collections.A[0].url, 'old-fixture', 'a failed save does not publish the scheduled candidate');
    assert.deepEqual(f.disk(), diskBefore);
    assert.deepEqual(effects, [], 'neither callback reports a successful refresh');
  } finally {
    await app.stopServer();
  }
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, widgets: { qrcode: false } } }));

test('concurrent guarded consent writes admit only one revision owner', () => withBadgeFixture(async f => {
  const revision = f.h.state.fallbackConsentRevision;
  const responses = await Promise.all([
    f.consent({ enabled: false, expectedRevision: revision }),
    f.consent({ enabled: false, expectedRevision: revision })
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const winner = responses.find(response => response.status === 200);
  const rejected = responses.find(response => response.status === 409);
  assert.equal(rejected.body.code, 'STALE_CONSENT_REVISION');
  assert.equal(rejected.body.state.fallbackConsentRevision, winner.body.fallbackConsentRevision);
  assert.equal(rejected.body.state.allowOpenAiFallback, winner.body.allowOpenAiFallback);
}));

const badgeRoundtrip = async f => {
  for (const desired of [true, false]) {
    assert.equal((await f.patch({ widgets: { qrcode: !desired } })).status, 200);
    assert.equal(f.disk().widgets.qrcode, !desired, 'different intermediate durable value');
    const result = await f.patch({ widgets: { qrcode: desired } });
    assert.equal(result.status, 200); assert.equal(result.body.widgets.qrcode, desired);
    assert.equal(f.disk().widgets.qrcode, desired, 'acknowledgement requires disk');
    assert.equal(f.reconstruct().state.widgets.qrcode, desired);
    // Same release path: source/package is replaced while this existing data file
    // is retained. A separate Node process must reconstruct from that latest file.
    const script = 'const c=require(\'./server/config/collectionsCodec.js\');console.log(JSON.stringify(c.loadCollectionsSnapshot({jsonPath:process.argv[1],defaultCollections:{},defaultState:{widgets:{qrcode:false}},buildFeedConfigsFromKeywords:()=>({})}).persistedState.widgets.qrcode));';
    const restored = require('node:child_process').execFileSync(process.execPath, ['-e', script, f.jsonPath], { encoding: 'utf8' });
    assert.equal(JSON.parse(restored), desired);
    assert.equal((await f.patch({ widgets: { clock: false } })).status, 200);
    assert.equal(f.disk().widgets.qrcode, desired, 'unrelated setting save preserves badge');
  }
};
test('badge REST saves acknowledge durable booleans across restart and release-style reconstruction', () => withBadgeFixture(badgeRoundtrip));
test('badge disabled-writer control fails the durable roundtrip oracle', () =>
  assert.rejects(withBadgeFixture(badgeRoundtrip, { disabledWriter: true }), assert.AssertionError));
test('badge legacy codec control fails the same roundtrip oracle', () =>
  assert.rejects(withBadgeFixture(badgeRoundtrip, { oldCodec: true }), assert.AssertionError));

test('badge disk failure returns500, identical retry persists after memory already applied, unrelated no-op stays best effort', () => withBadgeFixture(async f => {
  f.fail(true);
  const oldBytes = fs.readFileSync(f.jsonPath);
  const failed = await f.patch({ widgets: { qrcode: true } });
  assert.equal(failed.status, 500); assert.equal(f.h.state.widgets.qrcode, true);
  assert.deepEqual(fs.readFileSync(f.jsonPath), oldBytes);
  f.fail(false);
  assert.equal((await f.patch({ widgets: { qrcode: true } })).status, 200);
  assert.equal(f.disk().widgets.qrcode, true); assert.equal(f.reconstruct().state.widgets.qrcode, true);
  const before = f.writes();
  assert.equal((await f.patch({ widgets: { clock: f.h.state.widgets.clock } })).status, 200);
  assert.equal(f.writes(), before);
}));

// The fresh-state oracle must detect the prior default, not only missing bytes.
test('badge old-default control fails fresh default oracle', () =>
  assert.rejects(withBadgeFixture(async f => assert.equal(f.defaultState().widgets.qrcode, false), { oldDefault: true }), assert.AssertionError));

const trendSettings = { activeDeviceId: 'room', devices: [{ id: 'room', adapterId: 'ecowitt-local-http', baseUrl: 'http://sensor.example.test' }] };
const trendService = require('./services/sensorHistory.js');
const trendEnvironment = (now = Date.now()) => ({ enabled: true, stale: false, source: 'ecowitt-gw1200',
  device: trendService.environmentDeviceKey(trendSettings), observedAt: new Date(now).toISOString(),
  indoor: { temperatureC: 22, humidityPercent: 50 }, units: { temperature: 'C' } });
const trendWeather = { location: { lat: 12, lon: 34 } };
const trendRow = env => ({ observed_at: new Date(Date.parse(env.observedAt) - 86400000).toISOString(), source: env.source,
  device: env.device, latitude: 12, longitude: 34, indoor_temperature_c: 20, indoor_humidity_percent: 55 });

test('indoor elapsed selector is bounded, comparable and finite; missing values never become zero', () => {
  const now = Date.now(), environment = trendEnvironment(now), row = trendRow(environment);
  const select = (env = environment, rows = [row], weather = trendWeather) => trendService.selectIndoorTrend({ environment: env, readings: rows, weather, now });
  assert.equal(select().temperatureC, 2); assert.equal(select().humidityPercent, -5);
  for (const patch of [{ stale: true }, { enabled: false }, { device: 'GW1200' }, { device: 4 }, { observedAt: null },
    { observedAt: new Date(now + 1).toISOString() }, { observedAt: new Date(now - 600001).toISOString() }]) assert.equal(select({ ...environment, ...patch }), null);
  for (const patch of [{ source: 'other' }, { device: 'other' }, { latitude: null }, { longitude: 35 },
    { observed_at: new Date(now - 82800000 + 1).toISOString() }, { observed_at: 'invalid' },
    { indoor_temperature_c: null, indoor_humidity_percent: null }, { indoor_temperature_c: '', indoor_humidity_percent: '50' }]) assert.equal(select(environment, [{ ...row, ...patch }]), null);
  assert.equal(select(environment, []), null); assert.equal(select(environment, [null]), null);
  assert.equal(select(environment, [row], { location: { lat: null, lon: 34 } }), null);
  assert.equal(select({ ...environment, indoor: { temperatureC: null, humidityPercent: null } }), null);
  assert.equal(select({ ...environment, indoor: { temperatureC: Number.MAX_VALUE, humidityPercent: null } }, [{ ...row, indoor_temperature_c: -Number.MAX_VALUE }]), null);
  const boundary = { ...row, observed_at: new Date(now - 90000000).toISOString() };
  assert.equal(select(environment, [boundary]).temperatureC, 2);
  assert.equal(select(environment, [boundary, row]).referenceAt, row.observed_at);
  const missing = trendService.normalizeSensorSnapshot({ environment: { ...environment, indoor: { temperatureC: null, humidityPercent: false } } });
  assert.equal(missing.indoorTemperatureC, null); assert.equal(missing.indoorHumidityPercent, null);
  const key = trendService.environmentDeviceKey(trendSettings); assert(!key.includes('sensor.example'));
  assert.notEqual(key, trendService.environmentDeviceKey({ ...trendSettings, devices: [{ ...trendSettings.devices[0], baseUrl: 'http://different.example.test' }] }));
  assert.notEqual(key, trendService.environmentDeviceKey({ activeDeviceId: 'other', devices: [{ ...trendSettings.devices[0], id: 'other' }] }));
});

test('actual environment route + app + SQLite history produces comparisons, silence on failure and recovery without a new resource', async () => {
  const { createRequire } = require('node:module');
  const directory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lumina-spark-history-'));
  const store = trendService.createSensorHistoryStore({databasePath:path.join(directory,'history.db')});
  let current = trendEnvironment(), fail = false, changeDuringRead = null;
  const settings = structuredClone(trendSettings);
  const historical = { ...current, observedAt: new Date(Date.parse(current.observedAt) - 86400000).toISOString(), indoor: { temperatureC: 20, humidityPercent: 55 } };
  store.record({ environment: historical, weather: trendWeather });
  for(let hours=1;hours<24;hours++)store.record({environment:{...current,
    observedAt:new Date(Date.parse(current.observedAt)-hours*3600000).toISOString(),
    indoor:{temperatureC:hours===2?null:21,humidityPercent:52}},weather:trendWeather});
  const h = appFixture('production', { historyEnabled: true, environmentSettings: settings, environmentRead: async () => { changeDuringRead?.(); return current; },
    historyStore: { ...store, history: query => { if (fail) throw new Error('Fixture history unavailable'); return store.history(query); } } });
  const application = h.exports.createApplication(); application.startServer();
  h.captured.routes.setWeatherData(trendWeather);
  const routeFile = path.join(__dirname, 'routes.js'), routes = { exports: {} }, requireRoute = createRequire(routeFile);
  compileFunction(fs.readFileSync(routeFile, 'utf8'), ['module', 'require'], { filename: routeFile })(routes,
    name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] } : name === './services/weather.js' ? {} : requireRoute(name));
  const app = require('express')(); routes.exports({ ...h.captured.routes, app });
  const server = require('node:http').createServer(app);
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const get = async () => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/environment`);
      assert.equal(response.status, 200); return response.json();
    };
    const firstTrendResponse = await get();
    assert.equal(firstTrendResponse.trend?.temperatureC, 2, JSON.stringify(firstTrendResponse));
    assert.equal(firstTrendResponse.sparkline.status,'observed');
    assert.equal(firstTrendResponse.sparkline.samples.length,24,'persisted hourly rows only, no live point fabricated');
    assert.equal(firstTrendResponse.sparkline.samples[0].observedAt,historical.observedAt);
    assert.notEqual(firstTrendResponse.sparkline.samples.at(-1).observedAt,current.observedAt);
    assert(firstTrendResponse.sparkline.samples.some(row=>row.temperatureC===null&&row.humidityPercent===52));
    assert(!JSON.stringify(firstTrendResponse.sparkline).includes('gateway_metrics'));
    fail = true; const failed=await get();assert.equal(failed.trend, null);assert.equal(failed.sparkline.status,'error');
    assert.equal(failed.indoor.temperatureC,22);assert.deepEqual(failed.sparkline.samples,[]);
    fail = false; assert.equal((await get()).trend.humidityPercent, -5);
    current = { ...current, stale: true }; const stale=await get();assert.equal(stale.trend, null);assert.equal(stale.sparkline.status,'stale');
    current = trendEnvironment(); h.captured.routes.setWeatherData({ location: { lat: 13, lon: 34 } });
    assert.equal((await get()).trend, null);
    h.captured.routes.setWeatherData(trendWeather);
    h.captured.ecowitt.onReading(current);
    assert.equal(store.history({ limit: 1 })[0].device, current.device, 'actual recording stores comparison identity');
    assert.equal((await get()).trend.temperatureC, 2);
    const withCurrent=await get();assert(withCurrent.sparkline.samples.some(row=>row.observedAt===current.observedAt));
    changeDuringRead=()=>h.captured.routes.setWeatherData({location:{lat:13,lon:34}});
    const moved=await get();assert.equal(moved.sparkline.status,'unavailable');assert.equal(moved.trend,null,'location changed during awaited read');
    changeDuringRead=null;h.captured.routes.setWeatherData(trendWeather);
    const changedSettings = { ...settings, devices: [{ ...settings.devices[0], baseUrl: 'http://other.example.test' }] };
    store.record({ environment: { ...historical, device: trendService.environmentDeviceKey(changedSettings) }, weather: trendWeather });
    changeDuringRead = () => { settings.devices[0].baseUrl = changedSettings.devices[0].baseUrl; };
    const relabelled = await get();
    assert.equal(relabelled.device, null); assert.equal(relabelled.trend, null, 'in-flight old reading cannot compare as new device');
    // Guard-disabled source identity would turn the wrong-device row into a comparison.
    const wrong = { ...trendRow(current), device: 'another-device' };
    assert.equal(trendService.selectIndoorTrend({ environment: current, weather: trendWeather, readings: [wrong], now: Date.now() }), null);
    assert.equal(trendService.selectIndoorTrend({ environment: current, weather: trendWeather, readings: [{ ...wrong, device: current.device }], now: Date.now() }).temperatureC, 2);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await application.stopServer();
    fs.rmSync(directory,{recursive:true,force:true});
  }
});

test('disabled identity/freshness/numeric guards fail the same silent-trend oracle', () => {
  const { createRequire } = require('node:module'), filename = path.join(__dirname, 'services/sensorHistory.js');
  const source = fs.readFileSync(filename, 'utf8'), now = Date.now(), current = trendEnvironment(now);
  const probes = [
    ['row.device === environment.device', 'true', current, { ...trendRow(current), device: 'other' }],
    ['now - current <= TREND_FRESH_MS', 'true', trendEnvironment(now - 600001), trendRow(trendEnvironment(now - 600001))],
    ["typeof value === 'number' && Number.isFinite(value)", 'Number.isFinite(Number(value))', { ...current, indoor: { temperatureC: null, humidityPercent: null } }, trendRow(current)]
  ];
  for (const [guard, disabled, environment, row] of probes) {
    const candidate = trendService.selectIndoorTrend({ environment, readings: [row], weather: trendWeather, now });
    assert.equal(candidate, null);
    const code = source.replace(guard, disabled); assert.notEqual(code, source);
    const module = { exports: {} };
    compileFunction(code, ['module', 'require'], { filename })(module, createRequire(filename));
    assert.notEqual(module.exports.selectIndoorTrend({ environment, readings: [row], weather: trendWeather, now }), null);
  }
});

// Reuse the real route/socket/application/codec fixture, not a parallel store.
for (const value of [undefined, null, false, true, 1, 'true', {}, []]) {
  test(`blue filter cold startup bounds ${JSON.stringify(value)}`, () => withBadgeFixture(async f => {
    assert.equal(f.defaultState().widgets.blueLightFilter, false);
    assert.equal(f.h.state.widgets.blueLightFilter, value === true);
    assert.equal(f.reconstruct().state.widgets.blueLightFilter, value === true);
  }, { raw: { widgets: { blueLightFilter: value } } }));
}
const filterRoundtrip = async f => {
  for (const desired of [true, false]) {
    await f.patch({ widgets: { blueLightFilter: !desired } });
    assert.equal(f.disk().widgets.blueLightFilter, !desired);
    const response = await f.patch({ widgets: { blueLightFilter: desired } });
    assert.equal(response.status, 200);
    assert.equal(response.body.widgets.blueLightFilter, desired);
    const script = "const c=require('./server/config/collectionsCodec.js');console.log(JSON.stringify(c.loadCollectionsSnapshot({jsonPath:process.argv[1],defaultCollections:{},defaultState:{widgets:{}},buildFeedConfigsFromKeywords:()=>({})}).persistedState.widgets.blueLightFilter));";
    const cold = require('node:child_process').execFileSync(process.execPath, ['-e', script, f.jsonPath], { encoding: 'utf8' });
    assert.equal(JSON.parse(cold), desired);
    assert.equal(f.disk().widgets.blueLightFilter, desired);
    assert.equal(f.reconstruct().state.widgets.blueLightFilter, desired);
    await f.patch({ widgets: { clock: false, qrcode: true } });
    assert.equal(f.disk().widgets.blueLightFilter, desired);
    assert.equal(f.reconstruct().state.widgets.blueLightFilter, desired);
  }
};
test('blue filter REST roundtrip survives reconstruction and unrelated writes', () => withBadgeFixture(filterRoundtrip));
test('blue filter disabled writer fails durable oracle', () =>
  assert.rejects(withBadgeFixture(filterRoundtrip, { disabledWriter: true }), assert.AssertionError));
test('blue filter REST ignores non-booleans without broadening legacy widgets', () => withBadgeFixture(async f => {
  await f.patch({ widgets: { blueLightFilter: true } });
  for (const value of [null, 0, 1, 'false', {}, []]) {
    assert.equal((await f.patch({ widgets: { blueLightFilter: value } })).status, 200);
    assert.equal(f.h.state.widgets.blueLightFilter, true);
  }
}));
test('blue filter REST disk failure then identical retry really persists', () => withBadgeFixture(async f => {
  f.fail(true);
  const bytes = fs.readFileSync(f.jsonPath);
  assert.equal((await f.patch({ widgets: { blueLightFilter: true } })).status, 500);
  assert.equal(f.h.state.widgets.blueLightFilter, true);
  assert.deepEqual(fs.readFileSync(f.jsonPath), bytes);
  f.fail(false);
  assert.equal((await f.patch({ widgets: { blueLightFilter: true } })).status, 200);
  assert.equal(f.disk().widgets.blueLightFilter, true);
  const before = f.writes();
  await f.patch({ widgets: { clock: f.h.state.widgets.clock } });
  assert.equal(f.writes(), before);
}));


const unratedRows = Object.freeze([
  Object.freeze({ url: 'unrated', category: 'A', rating: null }),
  Object.freeze({ url: 'rated', category: 'A', rating: 10 }),
  Object.freeze({ url: 'banned', category: 'A', rating: 1 }),
  Object.freeze({ url: 'broken', category: 'A', rating: 10, isBroken: true })
]);
const unratedSelectionOracle = selectors => {
  const input = { photos: unratedRows, rng: () => 0.3, unratedPlaybackWeight: 2 };
  assert.equal(selectors.selectWeightedRandomPhoto(input).url, 'rated');
  assert.equal(selectors.selectSmartPhotoFromFeed(input).url, 'rated');
};
test('unrated effective weight reaches both pure selectors, state adapter and app wrapper without score migration', () => {
  const selectors = require('./domain/selectors.js');
  const before = JSON.stringify(unratedRows);
  unratedSelectionOracle(selectors);
  assert.equal(selectors.selectWeightedRandomPhoto({ photos: unratedRows, rng: () => 0.3 }).url, 'unrated');
  const { buildDomainState } = require('./domain/snapshot.js');
  const legacy = { photosList: unratedRows, currentCategory: 'A', widgets: {}, unratedPlaybackWeight: 2 };
  const state = buildDomainState(legacy, { A: unratedRows });
  assert.equal(selectors.selectSmartPhoto({ state, rng: () => 0.3 }).url, 'rated');
  const sequential = selectors.selectSequentialPhoto({ state }).url;
  assert.equal(selectors.selectSequentialPhoto({ state: { ...state, config: { ...state.config, unratedPlaybackWeight: 10 } } }).url, sequential);
  const h = appFixture('test', { initialState: { ...legacy, widgets: {} },
    snapshotLoader: () => ({ collections: { A: unratedRows }, persistedState: { unratedPlaybackWeight: 2 } }) });
  const application = h.exports.createApplication();
  assert.equal(application.selectWeightedRandomPhoto(unratedRows).url, 'rated');
  assert.equal(JSON.stringify(unratedRows), before);
  assert.equal(selectors.selectWeightedRandomPhoto({ photos: [{url:'missing',category:'A'},unratedRows[1]],unratedPlaybackWeight:2,rng:()=>0.3 }).url,'rated');
  assert.equal(selectors.selectWeightedRandomPhoto({ photos: [unratedRows[2], unratedRows[3]], unratedPlaybackWeight: 2 }), null);
  const pools = [...unratedRows, { url: 'other-pool', category: 'B', rating: null }];
  assert.equal(selectors.selectWeightedRandomPhoto({ photos: pools, unratedPlaybackWeight: 2, rng: () => 0.99 }).url, 'other-pool');
  assert.equal(selectors.selectSmartPhotoFromFeed({ photos: pools, previousCategory: 'A', unratedPlaybackWeight: 2 }).url, 'other-pool');
  assert.equal(selectors.selectWeightedRandomPhoto({ photos: [{url:'excluded', title:'exclude',rating:null}], excludedKeywords:['exclude'], unratedPlaybackWeight:2 }), null);
});
test('old constant10 fallback fails the same deterministic selection oracle', () => {
  const { createRequire } = require('node:module'), filename = path.join(__dirname, 'domain/selectors.js');
  const source = fs.readFileSync(filename, 'utf8');
  const disabled = source.replace('photo.rating ?? fallbackWeight', 'photo.rating ?? 10');
  assert.notEqual(disabled, source);
  const module = { exports: {} }; compileFunction(disabled, ['module','require'], { filename })(module, createRequire(filename));
  assert.throws(() => unratedSelectionOracle(module.exports), assert.AssertionError);
});
const weightRoundtrip = async f => {
  assert.equal(f.reconstruct().state.unratedPlaybackWeight, 10);
  assert.equal((await f.patch({ unratedPlaybackWeight: 4 })).status, 200);
  assert.equal(f.disk().unratedPlaybackWeight, 4, 'Intermediate disk value must differ from compatibility default');
  assert.equal(f.reconstruct().state.unratedPlaybackWeight, 4);
  const { execFileSync } = require('node:child_process');
  const script = "console.log(require('./server/config/collectionsCodec.js').loadCollectionsSnapshot({jsonPath:process.argv[1],defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})}).persistedState.unratedPlaybackWeight)";
  assert.equal(execFileSync(process.execPath, ['-e',script,f.jsonPath], { cwd: path.join(__dirname,'..'),encoding:'utf8' }).trim(), '4');
  await f.patch({ theme: 'Fixture theme' });
  assert.equal(f.disk().unratedPlaybackWeight, 4);
};
test('unrated preference actual REST disk/cold-process roundtrip and unrelated save preserve value', () => withBadgeFixture(weightRoundtrip));
test('disabled writer fails the same unrated durable oracle', () => assert.rejects(withBadgeFixture(weightRoundtrip, { disabledWriter: true }), assert.AssertionError));
test('old weight writer fails the same unrated durable oracle', () => assert.rejects(withBadgeFixture(weightRoundtrip, { oldWeight: true }), assert.AssertionError));
test('unrated preference validates exact numbers and strict identical retry through actual HTTP', () => withBadgeFixture(async f => {
  for (const value of [null, false, '4', 1, 11, 2.5]) {
    assert.equal((await f.patch({ unratedPlaybackWeight: value })).status, 400);
    assert.equal(f.writes(), 0);
  }
  f.fail(true);
  assert.equal((await f.patch({ unratedPlaybackWeight: 2 })).status, 500);
  assert.equal(f.h.state.unratedPlaybackWeight, 2);
  assert.equal(f.disk().unratedPlaybackWeight, 10);
  f.fail(false);
  assert.equal((await f.patch({ unratedPlaybackWeight: 2 })).status, 200);
  assert.equal(f.disk().unratedPlaybackWeight, 2);
  assert.equal((await f.patch({ unratedPlaybackWeight: 7 })).status, 200);
  assert.equal(f.disk().unratedPlaybackWeight, 7);
  assert.equal(f.reconstruct().state.unratedPlaybackWeight, 7);
}));
test('unrated preference cold defaults malformed persisted values to10 and retains both bounds', async () => {
  for (const value of [undefined,null,'2',1,11,2.5,2,10]) await withBadgeFixture(async f => {
    assert.equal(f.h.state.unratedPlaybackWeight, [2,10].includes(value) ? value : 10);
  }, { raw: { unratedPlaybackWeight: value } });
});

test('unrated policy saves preserve explicit scores, null, broken flags and private comments on disk', () => withBadgeFixture(async f => {
  const ratings=() => f.disk().feeds.A.map(({rating})=>rating);
  assert.deepEqual(ratings(), [null,10,1,10]);
  for(const value of [2,10]) {
    assert.equal((await f.patch({unratedPlaybackWeight:value})).status,200);
    assert.equal(f.disk().unratedPlaybackWeight,value);
    assert.equal(f.reconstruct().state.unratedPlaybackWeight,value);
    assert.deepEqual(ratings(),[null,10,1,10]);
    assert.equal(f.disk().feeds.A[3].isBroken,true);
    assert.deepEqual(f.disk().privatePhotoComments,{version:1,entries:{}});
  }
}, {raw:{feeds:{A:unratedRows},privatePhotoComments:{version:1,entries:{}}}}));


test('indoor sparkline strictly bounds persisted context, windows, hourly winners, gaps and immutable input', () => {
  const now=Date.parse('2026-11-28T18:15:00.000Z'),environment=trendEnvironment(now);
  const row=(hours,patch={})=>{const at=new Date(now-hours*3600000).toISOString();return {observed_at:at,hour_key:at.slice(0,13),source:environment.source,device:environment.device,latitude:12,longitude:34,indoor_temperature_c:20+hours/24,indoor_humidity_percent:50,...patch};};
  const select=readings=>trendService.selectIndoorSparkline({environment,weather:trendWeather,readings,now});
  const rows=Object.freeze([Object.freeze(row(0)),Object.freeze(row(24)),Object.freeze(row(1)),Object.freeze(row(2,{device:'GW1200'})),Object.freeze(row(3)),Object.freeze(row(4,{indoor_temperature_c:null})),Object.freeze(row(6))]);
  const result=select(rows);assert.equal(result.samples.length,6);
  assert.equal(result.samples[0].observedAt,row(24).observed_at);assert.equal(result.samples.at(-1).observedAt,environment.observedAt);
  assert(result.samples.find(p=>p.observedAt===row(4).observed_at).gapBefore);
  assert(result.samples.find(p=>p.observedAt===row(1).observed_at).gapBefore,'incompatible row interrupts continuity');
  const one=select([row(0),row(25),row(-1),row(1,{source:'other'}),row(2,{latitude:'12'}),row(3,{hour_key:'wrong'}),row(4,{observed_at:'invalid'})]);
  assert.equal(one.samples.length,1);
  const latest=select([row(1),{...row(1),observed_at:new Date(now-3500000).toISOString(),indoor_temperature_c:30}]);
  assert.equal(latest.samples[0].temperatureC,30);
  const conflicting=[row(2),row(1),row(1,{indoor_temperature_c:25}),row(0)];
  assert.deepEqual(select(conflicting),select([...conflicting].reverse()));
  assert.equal(select(conflicting).samples.length,2);assert(select(conflicting).samples.at(-1).gapBefore);
  assert.equal(select([row(1),row(1)]).samples.length,1);
  assert.equal(select([row(0,{indoor_temperature_c:'20',indoor_humidity_percent:101})]).status,'missing');
  assert.equal(select([row(0,{indoor_temperature_c:0,indoor_humidity_percent:0})]).samples[0].temperatureC,0);
  const many=select(Array.from({length:10000},(_,i)=>row(i/100)));
  assert(many.samples.length<=26);assert(JSON.stringify(many).length<7000);
  assert.deepEqual(trendService.indoorHistoryQuery(environment,now),{from:new Date(now-90000000).toISOString(),to:environment.observedAt,limit:27});
  for(const patch of [{stale:true},{enabled:false},{device:'env-v1-unproven'},{source:''},{observedAt:new Date(now+1).toISOString()},{observedAt:new Date(now-600001).toISOString()}]){
    const value=trendService.selectIndoorSparkline({environment:{...environment,...patch},weather:trendWeather,readings:[row(0)],now});
    assert.equal(value.samples.length,0);
  }
});

test('client sparkline independent C/F scales, missing metrics, gaps, freshness and malformed boundaries', async () => {
  const code=fs.readFileSync(path.join(__dirname,'../client/src/state/environmentHistory.js'),'utf8');
  const {projectIndoorSparkline}=await import('data:text/javascript,'+encodeURIComponent(code));
  const now=Date.parse('2026-11-28T18:15:00.000Z'),environment=trendEnvironment(now),row=(h,t=20,v=50)=>({
    observed_at:new Date(now-h*3600000).toISOString(),hour_key:new Date(now-h*3600000).toISOString().slice(0,13),
    source:environment.source,device:environment.device,latitude:12,longitude:34,indoor_temperature_c:t,indoor_humidity_percent:v});
  const payload=trendService.selectIndoorSparkline({environment,weather:trendWeather,readings:[row(24,0,0),row(2,20,50),row(1,null,51),row(0,22,52)],now});
  const project=(patch={},chart=payload,time=now,weather=trendWeather)=>projectIndoorSparkline({...environment,...patch,sparkline:chart},weather,time);
  const c=project(),f=project({units:{temperature:'F'}});
  assert.equal(c.series[0].observedRange,'0.0–22.0');assert.equal(f.series[0].observedRange,'32.0–71.6');
  assert(c.series[0].singletons.length>=2,'per-metric missing breaks lines');assert(f.summary.includes('Temperature solid; humidity dashed'));
  assert(f.summary.includes('partial'));assert(f.summary.includes(environment.observedAt));
  assert(c.series.flatMap(s=>s.singletons).some(p=>p.x===2));assert(c.series.flatMap(s=>s.singletons).some(p=>p.x===98));
  const constant=project({},trendService.selectIndoorSparkline({environment,weather:trendWeather,readings:[row(1),row(0)],now}));
  assert.equal(constant.series[0].scale,'19.5–20.5');assert(!constant.series[0].path.includes('NaN'));
  const absent=project({},trendService.selectIndoorSparkline({environment,weather:trendWeather,readings:[row(1,null,20),row(0,null,40)],now}));
  assert.equal(absent.series[0].path,'');assert.equal(absent.series[0].count,0);assert(absent.series[1].path);
  assert.equal(project({},payload,now+600001).status,'stale');
  assert.equal(project({},payload,now-1).status,'unavailable');
  assert.equal(project({device:'other'}).status,'unavailable');
  assert.equal(project({},payload,now,{location:{lat:13,lon:34}}).status,'unavailable');
  for(const chart of [{...payload,samples:[...payload.samples].reverse()},{...payload,samples:Array(27).fill(payload.samples[0])},{...payload,device:'legacy'},{...payload,latitude:'12'},{...payload,from:'invalid'},{...payload,samples:[{...payload.samples[0],humidityPercent:'50'}]}])
    assert.equal(project({},chart).status,'unavailable');
  assert.equal(project({},{status:'error',samples:[]}).status,'error');
  assert.equal(project({},trendService.selectIndoorSparkline({environment,weather:trendWeather,readings:[],now})).status,'missing');
  const delta={...environment,units:{temperature:'F'},trend:{observedAt:environment.observedAt,referenceAt:new Date(now-86400000).toISOString(),temperatureC:2,humidityPercent:-5}};
  assert.deepEqual(projectIndoorSparkline({...delta,sparkline:payload},trendWeather,now),f,'legacy delta availability does not change chart observations or accessibility');
});



test('indoor refresh retains only one bounded compatible original plot through incomplete replacements', async () => {
  const code=fs.readFileSync(path.join(__dirname,'../client/src/state/environmentHistory.js'),'utf8');
  const {updateIndoorEnvironment,projectIndoorSparkline,clearIndoorHistory,matchIndoorHistoryLocation}=await import('data:text/javascript,'+encodeURIComponent(code));
  const now=Date.parse('2026-11-29T12:15:00.000Z');
  const body=(at=now)=>{
    const environment=trendEnvironment(at);
    const readings=Array.from({length:25},(_,h)=>({observed_at:new Date(at-h*3600000).toISOString(),hour_key:new Date(at-h*3600000).toISOString().slice(0,13),
      source:environment.source,device:environment.device,latitude:12,longitude:34,indoor_temperature_c:22-h/12,indoor_humidity_percent:50+h/4}));
    return {...environment,sparkline:trendService.selectIndoorSparkline({environment,weather:trendWeather,readings,now:at})};
  };
  const first=body(),fresh=updateIndoorEnvironment(null,first,now),serialized=JSON.stringify(fresh);
  const plot=(value,time=now)=>projectIndoorSparkline(value,trendWeather,time);
  const marks=(value,time=now)=>plot(value,time).series.filter(s=>s.count).length;
  assert.equal(marks(fresh),2);
  const failed=updateIndoorEnvironment(fresh,{error:'Fixture unavailable'},now+60000);
  assert.equal(marks(failed),2);assert(plot(failed,now+60000).summary.includes('age 1 minutes'));
  const adapterStale=updateIndoorEnvironment(fresh,{...first,stale:true,sparkline:{status:'stale',samples:[]}},now+60000);
  assert.equal(marks(adapterStale,now+60000),2);assert(plot(adapterStale,now+60000).summary.includes('stale refresh'));
  assert.equal(marks(adapterStale,now+600001),0,'adapter stale cannot extend original ten-minute history age');
  assert.equal(marks(updateIndoorEnvironment(null,{...first,stale:true},now)),0,'initial stale response has no proven prior plot');
  assert(plot(failed).summary.includes(first.observedAt));assert.equal(plot(failed).endLabel,plot(fresh).endLabel);
  assert.equal(failed.lastHistory.sparkline,first.sparkline);assert(!('lastHistory' in failed.lastHistory));
  const latest=body(now+60000);
  const partial={...latest,indoor:{temperatureC:99,humidityPercent:0},units:{temperature:'F'},
    sparkline:{...latest.sparkline,samples:latest.sparkline.samples.map(row=>({...row,temperatureC:null}))}};
  const held=updateIndoorEnvironment(failed,partial,now+60000);
  assert.equal(held.indoor.temperatureC,99,'new current reading is separate from retained plot');
  const between=body(now+30000);
  const reset=clearIndoorHistory(held);
  assert.equal(updateIndoorEnvironment(reset,between,now+60000).observedAt,between.observedAt,'a new valid reply after context invalidation starts a new chronological frontier');
  assert.equal(updateIndoorEnvironment(held,between,now+60000),held,'T1 cannot replace partial T2 whose plot still ends T0');
  const missing=updateIndoorEnvironment(held,{...partial,observedAt:null,indoor:null,sparkline:{status:'unavailable',samples:[]}},now+60000);
  assert.equal(updateIndoorEnvironment(missing,between,now+60000),missing,'missing current timestamp must retain newest accepted frontier');
  const error=updateIndoorEnvironment(missing,null,now+60000);
  assert.equal(updateIndoorEnvironment(error,between,now+60000),error,'failure must not reset chronology');
  const chart=plot(held,now+60000);assert.equal(chart.series.filter(s=>s.count).length,2);assert(chart.summary.includes('partial refresh'));
  assert.equal(chart.series[0].observedRange,'68.0–71.6');assert.equal(chart.endLabel,plot(fresh).endLabel);
  assert.equal(JSON.stringify(fresh),serialized,'inputs immutable and no synthetic samples appended');
  assert.equal(marks(updateIndoorEnvironment(held,{...latest,sparkline:{...latest.sparkline,samples:[]}},now+60000),now+60000),2);
  const recovered=updateIndoorEnvironment(held,latest,now+60000);
  assert.equal(plot(recovered,now+60000).retained,undefined);assert.equal(recovered.lastHistory.observedAt,latest.observedAt);
  assert.equal(updateIndoorEnvironment(recovered,first,now+60000),recovered,'late older same-context reply cannot replace a newer observation');
  const firstPartial=updateIndoorEnvironment(null,{...partial,lastHistory:fresh.lastHistory},now+60000);
  assert.equal(plot(firstPartial,now+60000).series[0].count,0,'never invent a metric absent on initial load; ignore response-injected cache');
  assert.equal(plot(failed,now+600000).series.filter(s=>s.count).length,2);
  assert.equal(plot(failed,now+600001).series.filter(s=>s.count).length,0,'existing10minute limit remains absolute');
  assert.equal(plot(failed,now-1).series.filter(s=>s.count).length,0,'clock rewind cannot retain future observation');
  assert.equal(projectIndoorSparkline({...held,observedAt:new Date(now+60000).toISOString()},trendWeather,now).series.filter(s=>s.count).length,0,'future current observation cannot bypass the clock guard using an older cache');
  const cleared=clearIndoorHistory(fresh);assert.equal(marks(cleared),0);assert.equal(clearIndoorHistory(cleared),cleared);
  const switched=matchIndoorHistoryLocation(failed,{location:{lat:13,lon:34}});
  assert.equal(marks(switched),0);assert.equal(marks(matchIndoorHistoryLocation(switched,trendWeather)),0,'returning location cannot resurrect cache');
  assert.equal(marks(updateIndoorEnvironment(switched,first,now)),2,'new valid reply restores plot');
  let repeated=failed;for(let i=0;i<1000;i++)repeated=updateIndoorEnvironment(repeated,null,now+60000);
  assert.equal(repeated.lastHistory,failed.lastHistory);assert(repeated.lastHistory.sparkline.samples.length<=26);assert(JSON.stringify(repeated).length<10000);
});

test('retained indoor plot rejects disabled unknown changed or malformed provenance without weakening raw projection', async () => {
  const code=fs.readFileSync(path.join(__dirname,'../client/src/state/environmentHistory.js'),'utf8');
  const {updateIndoorEnvironment,projectIndoorSparkline,matchIndoorHistoryLocation}=await import('data:text/javascript,'+encodeURIComponent(code));
  const now=Date.parse('2026-11-29T12:15:00.000Z'),environment=trendEnvironment(now);
  const readings=[1,0].map(h=>({observed_at:new Date(now-h*3600000).toISOString(),hour_key:new Date(now-h*3600000).toISOString().slice(0,13),source:environment.source,device:environment.device,latitude:12,longitude:34,indoor_temperature_c:22+h,indoor_humidity_percent:50+h}));
  const first={...environment,sparkline:trendService.selectIndoorSparkline({environment,weather:trendWeather,readings,now})};
  const current=updateIndoorEnvironment(null,first,now);
  for(const change of [
    {enabled:false},{stale:undefined},{source:''},{source:'other'},{device:'unknown'},{device:'env-v1-'+'b'.repeat(64)},
    {observedAt:new Date(now+1).toISOString()},{observedAt:'invalid'},
    {sparkline:{...first.sparkline,latitude:13}},{sparkline:{...first.sparkline,longitude:null}},
    {sparkline:{...first.sparkline,samples:[...first.sparkline.samples].reverse()}},
    {sparkline:{...first.sparkline,samples:Array(27).fill(first.sparkline.samples[0])}},
    {sparkline:{...first.sparkline,samples:[{...first.sparkline.samples[0],humidityPercent:'50'}]}},
    {sparkline:{status:'error',device:'unknown'}},{sparkline:'malformed'},{sparkline:[]},{sparkline:{}},{sparkline:{status:'unexpected'}}
  ]){
    const next=updateIndoorEnvironment(current,{...first,...change},now);
    assert.equal(next.lastHistory,null,JSON.stringify(change));
    assert.equal(projectIndoorSparkline(next,trendWeather,now).series.filter(s=>s.count).length,0);
  }
  assert.equal(projectIndoorSparkline(matchIndoorHistoryLocation(current,{location:{lat:'12',lon:34}}),trendWeather,now).series.filter(s=>s.count).length,0);
});

test('assembled curation composition wires current read-only ownership, actual file CAS and engine confirmation',()=>withBadgeFixture(async f=>{
  const url='curated-fixture',read=()=>f.h.captured.routes.readPhotoCuration(url);
  const dispatcher=require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  const before=read();assert.equal(before.editable,true);assert.equal(before.occurrences[0].savedScore,6);
  assert.equal(before.batchGuard,undefined,'unadmitted writers do not advertise batch undo');
  const payload={url,capability:'curated-fields-v1',expected:before.expected,patch:{rating:9,loved:true}};
  const saved=await dispatcher.dispatchCommand({type:'set-photo-curation',payload});
  assert.deepEqual(f.h.captured.googleReadOptions,{readOnly:true,includeUnavailable:true});
  assert.equal(saved.curation.occurrences[0].savedScore,9);assert.equal(f.disk().feeds.A[0].loved,true);
  assert.equal(f.reconstruct().captured.domain.collections.A[0].rating,9);
  f.fail(true);const latest=read();
  await assert.rejects(dispatcher.dispatchCommand({type:'set-photo-curation',payload:{...payload,expected:latest.expected,patch:{rating:3}}}),/disk unavailable/);
  assert.equal(f.h.captured.domain.collections.A[0].rating,9);assert.equal(f.disk().feeds.A[0].rating,9);
},{raw:{feeds:{A:[{url:'curated-fixture',rating:6,loved:false,title:'Existing',cropPercent:20}]}}}));



test('assembled generation-aware local curation guards a batch against ABA',()=>withBadgeFixture(async f=>{
  const url='curated-fixture', endpoint=f.baseUrl+'/api/admin/photo-curation';
  const read=async()=>{const response=await fetch(endpoint+'?url='+encodeURIComponent(url));assert.equal(response.status,200);return response.json();};
  const write=async(payload)=>{const response=await fetch(endpoint,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});return {status:response.status,body:await response.json()};};
  const first=await read();assert.match(first.batchGuard.generation,/^[a-f0-9]{64}$/);
  const guarded=(view,rating,generation=view.batchGuard.generation)=>({url,patch:{rating},expected:{...view.expected,generation},capability:view.batchGuard.capability});
  const saved=await write(guarded(first,8));assert.equal(saved.status,200);assert.equal(f.disk().feeds.A[0].rating,8);
  const staleNoop=await write(guarded(first,8,saved.body.batchGuard.generation));
  assert.equal(staleNoop.status,409,'a newer generation does not authorize an older row observation even when the target matches');
  const legacy=async rating=>{const current=await read();return write({url,patch:{rating},expected:current.expected,capability:'curated-fields-v1'});};
  assert.equal((await legacy(9)).status,200);assert.equal((await legacy(8)).status,200);
  const stale=await write(guarded(saved.body,6));assert.equal(stale.status,409);
  assert.equal(f.disk().feeds.A[0].rating,8,'stale undo did not overwrite the later edit');
  const current=await read(),restored=await write(guarded(current,6));assert.equal(restored.status,200);
  assert.equal(f.disk().feeds.A[0].rating,6);
},{raw:{feeds:{A:[{url:'curated-fixture',rating:6,loved:false}]}},admitBatch:true}));

test('assembled conditional Google curation commits before playback and rejects mixed owners', async t => {
  const os=require('node:os'), dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-google-curation-app-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cache=path.join(dir,'google-cache.json'), url='/api/google-photos/media/EDIT?w=2560&h=1440';
  const rows=[{id:'EDIT',googleBaseUrl:'https://lh3.googleusercontent.com/edit',rating:4,loved:false},
    {id:'NEXT',googleBaseUrl:'https://lh3.googleusercontent.com/next',rating:6,loved:false}];
  fs.writeFileSync(cache,JSON.stringify(rows));
  const file=path.join(__dirname,'services/googlePhotos.js'), nativeRequire=createRequire(file), module={exports:{}};
  compileFunction(fs.readFileSync(file,'utf8'),['module','require','__dirname','process','fetch','console'],{filename:file})(
    module,name=>name==='../config/env.js' ? {readEnvVar:()=>'',persistEnvVars:()=>assert.fail('no credential writes')} : nativeRequire(name),
    path.dirname(file),{env:{NODE_ENV:'isolated-fixture',LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache}},
    ()=>assert.fail('no provider requests'),quiet);
  const googleAdapter=module.exports, commit=googleAdapter.commitCachedPhotoCuration;
  let failCommit=false, failAfterCommit=false;
  googleAdapter.commitCachedPhotoCuration=(payload,options)=>{
    if (failCommit) throw new Error('Fixture cache write unavailable.');
    const result=commit(payload,options);
    if (failAfterCommit) {failAfterCommit=false;throw new Error('Fixture acknowledgement lost.');}
    return result;
  };
  await withBadgeFixture(async f=>{
    f.h.state.currentCategory='Google Photos';
    const google=f.h.captured.domain.getRuntimeContext({readOnly:true}).externalCollections['Google Photos'];
    f.h.state.photosList=google.map(row=>({...row}));
    f.h.state.activePhoto=f.h.state.photosList[0];
    const get=allow=>fetch(f.baseUrl+'/api/admin/photo-curation?url='+encodeURIComponent(url)+(allow?'&allowGoogle=true':''));
    const save=(expected,patch,capability='curated-fields-v1')=>fetch(f.baseUrl+'/api/admin/photo-curation',{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url,capability,expected,patch})});
    assert.equal((await (await get(false)).json()).editable,false,'batch/default read remains unchanged');
    const initial=await (await get(true)).json();
    assert.equal(initial.owner,'google');assert.equal(initial.editable,true,initial.reason);
    assert.doesNotMatch(JSON.stringify(initial),/googleusercontent|googleBaseUrl/);
    f.h.state.photosList[0].source='other';
    const unclear=await (await get(true)).json();
    assert.equal(unclear.editable,false);assert.match(unclear.reason,/Playback ownership is unclear/);
    f.h.state.photosList[0].source='google_photos';
    const originalCache=fs.readFileSync(cache), originalPlayback=structuredClone(f.h.state.photosList);
    failCommit=true;
    assert.equal((await save(initial.expected,{rating:9})).status,500);
    assert.deepEqual(fs.readFileSync(cache),originalCache);
    assert.deepEqual(f.h.state.photosList,originalPlayback,'failed cache commit cannot publish playback');
    failCommit=false;failAfterCommit=true;
    assert.equal((await save(initial.expected,{rating:7,loved:true})).status,500);
    assert.equal(JSON.parse(fs.readFileSync(cache,'utf8'))[0].rating,7,'the cache may commit before an acknowledgement fails');
    assert.deepEqual(f.h.state.photosList,originalPlayback,'playback still has the earlier observation');
    const bytes=fs.readFileSync(cache);
    const uncertain=await save(initial.expected,{rating:7,loved:true});
    assert.equal(uncertain.status,409,'a stale playback view cannot be falsely confirmed');
    assert.match((await uncertain.json()).latest.reason,/Playback and saved Google metadata differ/);
    assert.deepEqual(fs.readFileSync(cache),bytes);
    const refreshed=f.h.captured.domain.getRuntimeContext({readOnly:true}).externalCollections['Google Photos'];
    f.h.state.photosList=refreshed.map(row=>({...row}));
    f.h.state.activePhoto=f.h.state.photosList[0];
    const saved=await save(initial.expected,{rating:7,loved:true});
    assert.equal(saved.status,200);assert.equal((await saved.json()).occurrences[0].savedScore,7);
    assert.deepEqual(fs.readFileSync(cache),bytes,'identical retry after playback refresh does not rewrite');
    assert.equal(f.h.state.photosList.find(row=>row.id==='EDIT').rating,7);
    assert.equal(f.h.state.activePhoto.rating,7);
    assert.equal((await save(initial.expected,{rating:3})).status,409);
    assert.deepEqual(fs.readFileSync(cache),bytes);
    // One generation covers both existing owners; neither the forward pass nor Undo may accept a stale observation.
    const capability='curated-fields-generation-v1', localUrl='local-fixture';
    const localRead=()=>fetch(f.baseUrl+'/api/admin/photo-curation?url='+encodeURIComponent(localUrl)).then(r=>r.json());
    const localWrite=(expected,rating,kind=capability)=>fetch(f.baseUrl+'/api/admin/photo-curation',{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url:localUrl,capability:kind,expected,patch:{rating}})});
    const localBefore=await localRead(), googleBefore=await (await get(true)).json();
    assert.equal(localBefore.batchGuard.generation,googleBefore.batchGuard.generation);
    const disabled=commit({url,capability,expected:{...googleBefore.expected,generation:googleBefore.batchGuard.generation},patch:{rating:6}});
    assert.equal(disabled.current.conflict,true,'an unadmitted cache writer cannot use the guard');
    let response=await localWrite({...localBefore.expected,generation:googleBefore.batchGuard.generation},8);
    assert.equal(response.status,200);const localSaved=await response.json();
    response=await save({...googleBefore.expected,generation:localSaved.batchGuard.generation},{rating:6},capability);
    assert.equal(response.status,200);const googleSaved=await response.json();
    assert.equal(JSON.parse(fs.readFileSync(cache,'utf8'))[0].rating,6);
    assert.equal(f.disk().feeds.A[0].rating,8);
    response=await save({...googleBefore.expected,generation:googleSaved.batchGuard.generation},{rating:6},capability);
    assert.equal(response.status,409,'a matching value cannot confirm an older Google row observation');
    response=await save({...googleSaved.expected,generation:googleSaved.batchGuard.generation},{rating:7},capability);
    assert.equal(response.status,200);const googleRestored=await response.json();
    response=await localWrite({...localSaved.expected,generation:googleRestored.batchGuard.generation},5);
    assert.equal(response.status,200);assert.equal(f.disk().feeds.A[0].rating,5);
    assert.equal(JSON.parse(fs.readFileSync(cache,'utf8'))[0].rating,7);

    const staleGoogle=await (await get(true)).json();
    for (const rating of [8,5]) { const observed=await localRead();assert.equal((await localWrite(observed.expected,rating,'curated-fields-v1')).status,200); }
    const preservedCache=fs.readFileSync(cache);
    response=await save({...staleGoogle.expected,generation:staleGoogle.batchGuard.generation},{rating:6},capability);
    assert.equal(response.status,409,'a local ABA invalidates a Google undo');
    assert.deepEqual(fs.readFileSync(cache),preservedCache);
    const staleLocal=await localRead();
    for (const rating of [8,7]) { const observed=await (await get(true)).json();assert.equal((await save(observed.expected,{rating})).status,200); }
    response=await localWrite({...staleLocal.expected,generation:staleLocal.batchGuard.generation},4);
    assert.equal(response.status,409,'a Google ABA invalidates a local undo');
    assert.equal(f.disk().feeds.A[0].rating,5);

    const beforeLocalReaffirm=await (await get(true)).json(), sameLocal=await localRead(), localBytes=fs.readFileSync(f.jsonPath);
    response=await localWrite(sameLocal.expected,5,'curated-fields-v1');
    assert.equal(response.status,200);assert.deepEqual(fs.readFileSync(f.jsonPath),localBytes);
    response=await save({...beforeLocalReaffirm.expected,generation:beforeLocalReaffirm.batchGuard.generation},{rating:6},capability);
    assert.equal(response.status,409,'a confirmed local no-op invalidates an earlier Google undo');
    const beforeGoogleReaffirm=await localRead(), sameGoogle=await (await get(true)).json(), googleBytes=fs.readFileSync(cache);
    response=await save(sameGoogle.expected,{rating:7});assert.equal(response.status,200);
    const reaffirmed=await response.json();
    assert.notEqual(reaffirmed.batchGuard.generation,sameGoogle.batchGuard.generation,'the no-op returns its new guard');
    assert.deepEqual(fs.readFileSync(cache),googleBytes);
    response=await localWrite({...beforeGoogleReaffirm.expected,generation:beforeGoogleReaffirm.batchGuard.generation},4);
    assert.equal(response.status,409,'a confirmed Google no-op invalidates an earlier local undo');
    assert.equal(f.disk().feeds.A[0].rating,5);
    const beforeDirectReaffirm=await localRead();
    googleAdapter.commitCachedMediaItemMetadata(url,{rating:7});
    assert.deepEqual(fs.readFileSync(cache),googleBytes);
    response=await localWrite({...beforeDirectReaffirm.expected,generation:beforeDirectReaffirm.batchGuard.generation},4);
    assert.equal(response.status,409,'a same-value Direct Control edit also invalidates an earlier local undo');

    const latest=await (await get(true)).json();
    assert.equal((await save(latest.expected,{rating:1})).status,200);
    assert.equal(JSON.parse(fs.readFileSync(cache,'utf8'))[0].rating,1);
    assert.equal(f.h.state.activePhoto?.id,'NEXT','ban advances to the remaining eligible photo');
    const beforeMixed=await (await get(true)).json();
    assert.equal(beforeMixed.editable,true,beforeMixed.reason);

    const local=f.disk();local.feeds.A.push({url:'https://lh3.googleusercontent.com/edit=w1200',rating:6});
    fs.writeFileSync(f.jsonPath,JSON.stringify(local));
    f.h.captured.domain.collections.A.push({url:'https://lh3.googleusercontent.com/edit=w1200',rating:6});
    const mixed=await (await get(true)).json();
    assert.equal(mixed.editable,false);assert.match(mixed.reason,/Mixed local and Google/);
    const before=fs.readFileSync(cache);
    assert.equal((await save(beforeMixed.expected,{rating:2})).status,409);
    assert.deepEqual(fs.readFileSync(cache),before);
  },{sharedDir:dir,raw:{feeds:{A:[{url:'local-fixture',rating:5}]}},googleAdapter,admitBatch:true});
  await withBadgeFixture(async f=>{
    f.h.state.photosList=[];f.h.state.activePhoto=null;f.h.state.activeSecondPhoto=null;
    const endpoint=f.baseUrl+'/api/admin/photo-curation';
    const observed=await (await fetch(endpoint+'?url='+encodeURIComponent(url)+'&allowGoogle=true')).json();
    assert.equal(observed.editable,true,observed.reason);
    assert.equal(observed.batchGuard,undefined,'an unadmitted app does not advertise the guard');
    const generation=require('./config/atomicFile.js').getMutationGeneration(), before=fs.readFileSync(cache);
    const refused=await fetch(endpoint,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      url,capability:'curated-fields-generation-v1',expected:{...observed.expected,generation},patch:{rating:6}
    })});
    assert.equal(refused.status,409);assert.deepEqual(fs.readFileSync(cache),before);
  },{sharedDir:dir,raw:{feeds:{A:[{url:'local-fixture',rating:5}]}},googleAdapter});
});

test('assembled occurrence composition exposes and commits one observed local row',()=>withBadgeFixture(async f=>{
  const url='curated-fixture', routes=f.h.captured.routes;
  f.h.state.currentCategory='A'; f.h.state.photosList=[{...f.h.captured.domain.collections.A[0]}]; f.h.state.activePhoto=f.h.state.photosList[0];
  const view=routes.readOccurrenceCuration(url);
  assert.equal(view.editable,true,view.reason); assert.equal(view.occurrences.length,2);
  const target=view.occurrences[1];
  const result=routes.writeOccurrenceCuration({url,pool:target.pool,index:target.index,expected:target.expected,savedExpected:target.savedExpected,patch:{rating:7}});
  assert.ok(result);assert.equal(f.disk().feeds.A[0].rating,6);assert.equal(f.disk().feeds.A[1].rating,7);
  assert.equal(f.h.captured.domain.collections.A[0].rating,6);assert.equal(f.h.captured.domain.collections.A[1].rating,7);
},{raw:{feeds:{A:[{url:'curated-fixture',rating:6,title:'first'},{url:'curated-fixture',rating:4,title:'second'}]}}}));

test('actual news composition publishes strict status in snapshots and refuses a held legacy completion after stop',async()=>{
  const {createEnvironmentRefreshRuntime}=require('./runtime/environmentRefresh.js');let finish;
  const held=new Promise(resolve=>finish=resolve);let next=Promise.resolve('<rss><channel><item><title>Peace and Innovation</title></item></channel></rss>');
  const h=appFixture('test',{sentimentService:require('./services/sentiment.js'),environmentRefreshFactory:options=>createEnvironmentRefreshRuntime({...options,readNewsRss:()=>next})});
  const app=h.exports.createApplication();await app.updateNewsSentiment();
  assert.equal(h.state.newsSentiment.status,'ready');assert.equal(h.state.newsSentiment.headlinesCount,1);
  const emissions=()=>h.effects.filter(([kind,event])=>kind==='emit'&&event==='state-sync');
  assert.equal(emissions().at(-1)[2].newsSentiment.status,'ready');
  next=held;const pending=app.updateNewsSentiment();await app.stopServer();const count=emissions().length;
  finish('<rss><channel><item><title>Crisis</title></item></channel></rss>');assert.equal(await pending,null);assert.equal(emissions().length,count);
  assert.equal(h.state.newsSentiment.weatherMatch,'Sunny');assert.equal(h.captured.daily.isActive(),false);
});

test('slideshow metadata socket protects duplicate file and retains later observations', () => withBadgeFixture(async f => {
  const bytes = fs.readFileSync(f.jsonPath), report = {url:'fixture-image', orientation:'landscape', width:1024, height:768};
  f.listeners.get('report-photo-metadata')(report); await new Promise(setImmediate);
  assert.deepEqual(fs.readFileSync(f.jsonPath), bytes);
  assert.equal(f.h.captured.domain.collections.A[0].width, undefined);
  assert.ok(f.h.effects.some(([type, event]) => type === 'emit' && event === 'state-sync'));
  assert.equal(f.disk().feeds.B.length, 1);
  const writes = f.writes();
  f.listeners.get('report-photo-metadata')(report); await new Promise(setImmediate);
  assert.deepEqual(fs.readFileSync(f.jsonPath), bytes);
  assert.equal(f.writes(), writes + 1, 'a later observation can try the still-unsaved metadata');
}, {raw:{feeds:{A:[{url:'fixture-image'}], B:[{url:'fixture-image',title:'second'}]}}}));

test('legacy collection writer keeps an opaque result on success and failure', () => withBadgeFixture(async f => {
  const persist = () => f.h.captured.domain.persistCollections(f.h.captured.domain.collections, f.h.state);
  assert.equal(persist(), undefined);
  f.fail(true);
  assert.equal(persist(), undefined);
}, {raw:{feeds:{A:[{url:'fixture-image',rating:8}]}}}));

test('failed metadata save does not strand a later guarded setting', () => withBadgeFixture(async f => {
  const rows = f.h.captured.domain.collections.A;
  f.h.state.currentCategory = 'A'; f.h.state.photosList = rows; f.h.state.activePhoto = rows[0];
  f.fail(true);
  f.listeners.get('report-photo-metadata')({url:'fixture-image',orientation:'landscape',width:1024});
  await new Promise(setImmediate);
  assert.ok(f.h.effects.some(([type,event]) => type === 'emit' && event === 'state-sync'));
  assert.equal(f.h.captured.domain.collections.A[0].width, undefined);
  assert.equal(f.h.state.photosList[0].width, 1024, 'playback can still use the observed dimensions');
  f.fail(false);
  const saved = await f.patch({widgets:{qrcode:true}});
  assert.equal(saved.status, 200, 'a failed metadata save must not strand an unrelated guarded save');
  assert.equal(f.disk().widgets.qrcode, true);
  f.listeners.get('report-photo-metadata')({url:'fixture-image',orientation:'landscape',width:1024});
  await new Promise(setImmediate);
  assert.equal(f.disk().feeds.A[0].width, 1024, 'a later observation can save the metadata');
}, {raw:{feeds:{A:[{url:'fixture-image',rating:8}]},widgets:{qrcode:false}}}));

test('old metadata adapter fails the duplicate preservation oracle', () =>
  assert.rejects(withBadgeFixture(async f => {
    const bytes = fs.readFileSync(f.jsonPath);
    f.listeners.get('report-photo-metadata')({url:'fixture-image', orientation:'landscape', width:1024});
    await new Promise(setImmediate);
    assert.deepEqual(fs.readFileSync(f.jsonPath), bytes);
  }, {disabledMetadataGuard:true, raw:{feeds:{A:[{url:'fixture-image'}], B:[{url:'fixture-image',title:'second'}]}}}), assert.AssertionError));

test('slideshow metadata socket saves normal file and does not corrupt it on write failure', () => withBadgeFixture(async f => {
  const report = {url:'fixture-image', orientation:'landscape', width:1024, height:768};
  const before = fs.readFileSync(f.jsonPath); f.fail(true);
  f.listeners.get('report-photo-metadata')(report); await new Promise(setImmediate);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  assert.ok(f.h.effects.some(([type, event]) => type === 'emit' && event === 'state-sync'));
  f.fail(false); f.listeners.get('report-photo-metadata')({...report,width:1025}); await new Promise(setImmediate);
  assert.equal(f.disk().feeds.A[0].width,1025);
}, {raw:{feeds:{A:[{url:'fixture-image'}]}}}));


const reportBroken = async (fixture, url, expectedStatus = 200) => {
  const response = await fetch(`${fixture.baseUrl}/api/photos`, {
    method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url,isBroken:true})
  });
  assert.equal(response.status,expectedStatus);
};

test('explicit REST broken report keeps duplicate memberships and advances to the healthy photo', () => withBadgeFixture(async f => {
  const rows = f.h.captured.domain.collections.A;
  f.h.state.currentCategory = 'A'; f.h.state.photosList = rows; f.h.state.activePhoto = rows[0];
  const before = fs.readFileSync(f.jsonPath);
  await reportBroken(f,'broken-fixture',500);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  assert.notEqual(f.h.captured.domain.collections.A[0].isBroken,true);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  assert.ok(f.h.effects.some(([type,event])=>type==='emit'&&event==='photo-update'));
  const writes = f.writes();
  await reportBroken(f,'broken-fixture',500);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  assert.equal(f.writes(),writes + 1,'a later deliberate report retries the unconfirmed save');
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}], B:[{url:'broken-fixture',title:'duplicate'}]}}}));

test('old broken-photo adapter fails the duplicate preservation oracle', () =>
  assert.rejects(withBadgeFixture(async f => {
    const before = fs.readFileSync(f.jsonPath);
    await reportBroken(f,'broken-fixture');
    assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  }, {disabledMetadataGuard:true, raw:{feeds:{A:[{url:'broken-fixture',rating:8}],B:[{url:'broken-fixture'}]}}}), assert.AssertionError));

for (const fail of [false,true]) {
  test(`explicit REST broken report ${fail ? 'continues after failed save' : 'persists normally'}`, () => withBadgeFixture(async f => {
    const rows=f.h.captured.domain.collections.A;
    f.h.state.currentCategory='A';f.h.state.photosList=rows;f.h.state.activePhoto=rows[0];
    const before=fs.readFileSync(f.jsonPath);f.fail(fail);
    await reportBroken(f,'broken-fixture',fail ? 500 : 200);
    assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
    assert.ok(f.h.effects.some(([type,event])=>type==='emit'&&event==='photo-update'));
    if(fail) assert.deepEqual(fs.readFileSync(f.jsonPath),before);
    else { assert.equal(f.disk().feeds.A[0].isBroken,true);assert.equal(f.disk().feeds.A[0].rating,8, 'explicit flag must preserve the user rating'); }
  }, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}]}}}));
}


test('failed broken-photo save does not strand a later guarded setting', () => withBadgeFixture(async f => {
  const rows = f.h.captured.domain.collections.A;
  f.h.state.currentCategory = 'A'; f.h.state.photosList = rows; f.h.state.activePhoto = rows[0];
  const before = fs.readFileSync(f.jsonPath); f.fail(true);
  const response = await fetch(`${f.baseUrl}/api/photos`, {method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'broken-fixture',isBroken:true})});
  assert.equal(response.status,500, 'the broken flag is unconfirmed');
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  const sync = f.h.effects.filter(([type,event]) => type === 'emit' && event === 'state-sync').at(-1)?.[2];
  assert.equal(sync?.currentFrame?.primary?.url,'healthy-fixture', 'the sync describes playback, not a save receipt');
  assert.equal(Object.hasOwn(sync,'library'),false, 'the internal collection owner is not sent to clients');
  assert.notEqual(f.h.captured.domain.collections.A[0].isBroken,true);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  f.fail(false);
  const saved = await f.patch({widgets:{qrcode:true}});
  assert.equal(saved.status, 200, 'a failed broken-photo save must not strand an unrelated guarded save');
  assert.equal(f.disk().widgets.qrcode, true);
  await reportBroken(f,'broken-fixture');
  assert.equal(f.disk().feeds.A[0].isBroken,true, 'a deliberate retry can save the broken flag');
}, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}]},widgets:{qrcode:false}}}));

test('a matching readback reconciles a committed broken-photo write with a lost acknowledgement', () => withBadgeFixture(async f => {
  const rows=f.h.captured.domain.collections.A;
  f.h.state.currentCategory='A'; f.h.state.photosList=rows; f.h.state.activePhoto=rows[0];
  f.onWrite(() => { f.onWrite(null); throw new Error('synthetic acknowledgement lost'); });
  await reportBroken(f,'broken-fixture');
  assert.equal(f.writes(),1, 'the write is not replayed');
  assert.equal(f.disk().feeds.A[0].isBroken,true);
  assert.equal(f.h.captured.domain.collections.A[0].isBroken,true);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  assert.equal((await f.patch({widgets:{qrcode:true}})).status,200);
}, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}]},widgets:{qrcode:false}}}));

test('an unreadable readback keeps the broken-photo result unconfirmed', () => withBadgeFixture(async f => {
  const rows=f.h.captured.domain.collections.A;
  f.h.state.currentCategory='A'; f.h.state.photosList=rows; f.h.state.activePhoto=rows[0];
  f.onWrite(() => { f.onWrite(null); fs.writeFileSync(f.jsonPath,'{'); throw new Error('synthetic acknowledgement lost'); });
  await reportBroken(f,'broken-fixture',500);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  assert.notEqual(f.h.captured.domain.collections.A[0].isBroken,true);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),'{');
  assert.equal((await f.patch({widgets:{qrcode:true}})).status,500, 'unreadable saved data must fail closed');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),'{');
}, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}]},widgets:{qrcode:false}}}));

for (const rating of [1, null, 9]) {
  test(`explicit REST broken report retains saved rating ${rating}`, () => withBadgeFixture(async f => {
    await reportBroken(f,'fixture-photo');
    const saved = f.disk().feeds.A[0];
    assert.equal(saved.isBroken, true);
    assert.equal(saved.rating, rating);
  }, {raw:{feeds:{A:[{url:'fixture-photo',rating}]}}}));
}


test('combined REST rating and broken report preserves the explicitly supplied score', () => withBadgeFixture(async f => {
  const response = await fetch(`${f.baseUrl}/api/photos`, {
    method:'PATCH', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'fixture-photo',rating:7,isBroken:true})
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).photo, {url:'fixture-photo',rating:7,isBroken:true});
  assert.equal(f.disk().feeds.A[0].rating, 7);
  assert.equal(f.disk().feeds.A[0].isBroken, true);
}, {raw:{feeds:{A:[{url:'fixture-photo',rating:9}]}}}));


test('public Vision projection excludes URL secrets and unknown fields on HTTP and socket', () => withBadgeFixture(async f => {
  const config = { apiUrl:'https://SYNTHETIC_USER:SYNTHETIC_PASS@primary.invalid/SYNTHETIC_PATH?token=SYNTHETIC_QUERY#SYNTHETIC_HASH',
    fallbackUrl:'https://fallback.invalid/SYNTHETIC_FALLBACK_PATH', apiKey:'SYNTHETIC_KEY', fallbackApiKey:'SYNTHETIC_FALLBACK_KEY',
    model:'https://model.invalid/SYNTHETIC_MODEL', fallbackModel:'SYNTHETIC_FALLBACK_MODEL', extra:{secret:'SYNTHETIC_UNKNOWN'} };
  f.h.state.visionConfig = { ...config };
  const expected = {model:'',fallbackModel:'',hasModel:true,hasFallbackModel:true,hasApiUrl:true,hasFallbackUrl:true,
    hasApiKey:true,hasFallbackApiKey:true,secretUpdateMode:'local-only'};
  for (const route of ['/api/state','/api/config']) {
    const response = await fetch(f.baseUrl + route);
    const body = await response.json();
    assert.deepEqual((body.state || body).visionConfig, expected);
    assert.doesNotMatch(JSON.stringify(body), /SYNTHETIC_/);
  }
  const before = f.h.effects.length;
  const saved = await f.model('model', 'fixture-model');
  assert.equal(saved.status, 200);
  const broadcasts = f.h.effects.slice(before).filter(([kind, event]) => kind === 'emit' && event === 'state-sync');
  assert.ok(broadcasts.length > 0, 'Saving a model emits state-sync');
  for (const [, , snapshot] of broadcasts) {
    assert.deepEqual(snapshot.visionConfig, expected);
    assert.doesNotMatch(JSON.stringify(snapshot), /SYNTHETIC_/);
  }
  const { publicSnapshot } = require('./domain/snapshot.js');
  assert.deepEqual(publicSnapshot({visionConfig:config, config:{visionConfig:config}}).config.visionConfig, expected);
  assert.deepEqual(publicSnapshot({visionConfig:'SYNTHETIC_INVALID'}).visionConfig,
    {model:'',fallbackModel:'',hasModel:false,hasFallbackModel:false,hasApiUrl:false,hasFallbackUrl:false,hasApiKey:false,hasFallbackApiKey:false,secretUpdateMode:'local-only'});
  assert.equal(config.extra.secret, 'SYNTHETIC_UNKNOWN');
}, {raw:{feeds:{A:[{url:'fixture'}]}}}));

test('REST revoke and denied re-enable invalidate pending fallback transfers', () => withBadgeFixture(async f => {
  const http = require('node:http'), { Server } = require('socket.io');
  const { io: connect } = require('../client/node_modules/socket.io-client');
  const { createRequire } = require('node:module');
  const socketFile = path.join(__dirname,'sockets.js'), sockets = {exports:{}};
  compileFunction(fs.readFileSync(socketFile,'utf8'), ['module','require','console'], {filename:socketFile})(sockets, name =>
    ['./services/system.js'].includes(name) ? {} : createRequire(socketFile)(name), quiet);
  let stage = '', release, entered, fallbackPosts = 0;
  const provider = http.createServer(async (req,res) => {
    if ((stage === 'discovery' && req.url === '/primary/models') || (stage === 'primary' && req.url === '/primary/chat/completions')) {
      entered(); await new Promise(resolve => { release = resolve; });
    }
    if (req.url === '/primary/models') { res.setHeader('content-type','application/json'); return res.end(JSON.stringify({data:stage === 'discovery' ? [] : [{id:'fixture-vl'}]})); }
    if (req.url === '/photo') return res.end('SYNTHETIC_PHOTO');
    if (req.url === '/primary/chat/completions') { req.resume(); res.writeHead(503); return res.end(); }
    if (req.url === '/fallback/chat/completions') { fallbackPosts++; req.resume(); res.setHeader('content-type','application/json'); return res.end(JSON.stringify({choices:[{message:{content:'{"isSunny":true}'}}]})); }
    res.writeHead(404); return res.end();
  });
  const transport = http.createServer(), io = new Server(transport);
  let client;
  try {
    await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
    await new Promise(resolve=>transport.listen(0,'127.0.0.1',resolve));
    const base = `http://127.0.0.1:${provider.address().port}`;
    f.h.state.visionConfig = {apiUrl:`${base}/primary`,model:'fixture-vl',fallbackUrl:`${base}/fallback`,
      apiKey:'SYNTHETIC_PRIMARY',fallbackApiKey:'SYNTHETIC_FALLBACK', extra:'SYNTHETIC_UNKNOWN'};
    f.h.state.allowOpenAiFallback = true;
    const publisher = require('./statePublisher.js').createStatePublisher({io,
      readSnapshot:()=>require('./domain/snapshot.js').publicSnapshot(f.h.state)});
    const dispatcher = require('./domain/dispatch.js').createDomainDispatcher({
      ...f.h.captured.domain, io, publishSnapshot:publisher.broadcast
    });
    sockets.exports({...f.h.captured.sockets, io, statePublisher:publisher,
      dispatchCommand:dispatcher.dispatchCommand, broadcastStateSync:dispatcher.broadcastStateSync});
    client = connect(`http://127.0.0.1:${transport.address().port}`, {transports:['websocket'],reconnection:false});
    const initial = await new Promise((resolve,reject) => { client.once('state-sync',resolve); client.once('connect_error',reject); });
    assert.doesNotMatch(JSON.stringify(initial), /SYNTHETIC_|127\.0\.0\.1/);
    assert.equal(initial.visionConfig.model,'');
    assert.equal(initial.visionConfig.hasModel,true);
    const visionFile = path.join(__dirname,'services/vision.js'), vision = {exports:{}};
    compileFunction(fs.readFileSync(visionFile,'utf8'), ['module','require','__dirname','fetch','AbortSignal','console'], {filename:visionFile})(vision,
      name => name === 'fs' ? {existsSync:()=>false,writeFileSync(){}} : name === '../config/state.js' ? {screensaverState:f.h.state} : require(name),
      path.dirname(visionFile), globalThis.fetch, AbortSignal, quiet);
    for (stage of ['discovery','primary']) {
      f.h.state.allowOpenAiFallback = true; // Synthetic pre-existing grant.
      const reached = new Promise(resolve => { entered = resolve; });
      const pending = vision.exports.analyzeImageContent(`${base}/photo`);
      await reached;
      assert.equal((await f.patch({ allowOpenAiFallback: false })).status, 200);
      assert.equal(f.h.state.allowOpenAiFallback, false);
      assert.equal((await f.patch({ allowOpenAiFallback: true })).status, 500);
      assert.equal((await f.consent({ enabled: true, expectedRevision: f.h.state.fallbackConsentRevision })).status, 403);
      client.emit('toggle-allow-openai-fallback',true);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(f.h.state.allowOpenAiFallback, false);
      release(); assert.equal(await pending,null);
      assert.equal(fallbackPosts,0);
    }
    f.h.state.allowOpenAiFallback = true; // Synthetic model-revision fixture.
    // Guarded model change-and-revert must also invalidate the old analysis.
    stage = 'primary';
    const reached = new Promise(resolve => { entered = resolve; });
    const pending = vision.exports.analyzeImageContent(`${base}/photo`);
    await reached;
    assert.equal((await f.model('model', 'other-vl')).status, 200);
    assert.equal((await f.model('model', 'fixture-vl')).status, 200);
    release(); assert.equal(await pending,null);
    assert.equal(fallbackPosts,0);
    stage = 'fresh';
    assert.equal((await vision.exports.analyzeImageContent(`${base}/photo`)).isSunny,true);
    assert.equal(fallbackPosts,1,'newly authorized analysis can use fallback');
  } finally {
    client?.disconnect();
    await new Promise(resolve=>io.close(resolve));
    provider.closeAllConnections();
    if (provider.listening) await new Promise(resolve=>provider.close(resolve));
  }
}, {raw:{feeds:{A:[{url:'fixture'}]}}}));

test('Vision local-only boundary rejects unsafe HTTP writes and has no legacy socket', () => withBadgeFixture(async f => {
  const original = {apiUrl:'https://primary.invalid/v1',model:'fixture-vl',apiKey:' SYNTHETIC_PRIMARY ',fallbackUrl:'https://fallback.invalid/v1',fallbackModel:'fixture-fallback',fallbackApiKey:' SYNTHETIC_FALLBACK ',extra:'local metadata'};
  f.h.state.visionConfig = {...original};
  const seeded=f.disk(); seeded.visionConfig={...original}; fs.writeFileSync(f.jsonPath,JSON.stringify(seeded));
  const before=fs.readFileSync(f.jsonPath);
  assert.equal(f.listeners.has('update-vision-config'), false);
  for (const [url,key] of [['apiUrl','apiKey'],['fallbackUrl','fallbackApiKey']]) {
    // Clear/change/replace, unchanged stale saves, ABA attempts, combined and mixed writes.
    for (const patch of [{[key]:''}, {[url]:'https://attacker.invalid/v1'}, {[key]:'SYNTHETIC_REPLACEMENT'},
      {[url]:original[url]}, {[key]:original[key]}, {[url]:'https://attacker.invalid/v1',[key]:''},
      {[url]:original[url],model:'malicious-mixed'}]) {
      assert.equal((await f.patch({visionConfig:patch})).status,500);
      assert.deepEqual(f.h.state.visionConfig,original);
      assert.deepEqual(fs.readFileSync(f.jsonPath),before);
    }
  }
  // Empty destinations and keys are protected too; an unrelated field cannot
  // make a refused mixed patch partially apply.
  f.h.state.visionConfig={...original,apiKey:'',fallbackApiKey:''};
  const keyless=structuredClone(f.h.state.visionConfig), previousTheme=f.h.state.theme;
  for (const field of ['apiUrl','apiKey','fallbackUrl','fallbackApiKey']) {
    assert.equal((await f.patch({theme:'malicious-mixed',visionConfig:{[field]:''}})).status,500);
    assert.deepEqual(f.h.state.visionConfig,keyless);
    assert.equal(f.h.state.theme,previousTheme);
  }
  f.h.state.visionConfig={...original};
  assert.equal((await f.model('model','new-vl')).status,200);
  assert.equal(f.h.state.visionConfig.apiKey,original.apiKey);
  assert.equal(f.disk().visionConfig.fallbackApiKey,original.fallbackApiKey);
  assert.equal(f.disk().visionConfig.extra,original.extra);
}, {raw:{feeds:{A:[{url:'fixture'}]}}}));

test('rejected network mutations cannot redirect discovery or keyless photos, including in-flight races', () => withBadgeFixture(async f => {
  const filename = path.join(__dirname,'services/vision.js'), vision = {exports:{}};
  const requests = []; let stage, entered, release;
  const fakeFetch = async (url, options = {}) => {
    requests.push({url,options});
    if ((stage === 'discovery' && url.endsWith('/models')) || (stage === 'photo' && url.endsWith('/photo')) ||
        (stage === 'primary' && url.startsWith('https://primary.invalid/') && url.endsWith('/chat/completions'))) {
      entered(); await new Promise(resolve => { release = resolve; });
    }
    if (url.endsWith('/models')) return {ok:true,json:async()=>({data:[{id:'fixture-vl'}]})};
    if (url.endsWith('/photo')) return {ok:true,arrayBuffer:async()=>Buffer.from('SYNTHETIC_PHOTO')};
    if (url.startsWith('https://primary.invalid/')) return {ok:false,status:503};
    if (url.startsWith('https://fallback.invalid/')) return {ok:true,json:async()=>({choices:[{message:{content:'{"isSunny":true}'}}]})};
    throw new Error('Unexpected fixture destination');
  };
  compileFunction(fs.readFileSync(filename,'utf8'), ['module','require','__dirname','fetch','AbortSignal','console'], {filename})(vision,
    name => name === 'fs' ? {existsSync:()=>false,writeFileSync(){}} : name === '../config/state.js' ? {screensaverState:f.h.state} : require(name),
    path.dirname(filename), fakeFetch, AbortSignal, quiet);
  for (stage of ['discovery','photo','primary']) for (const key of ['', 'SYNTHETIC_PRIMARY']) {
    requests.length=0;
    f.h.state.visionConfig={apiUrl:'https://primary.invalid/v1',model:'fixture-vl',apiKey:key,
      fallbackUrl:'https://fallback.invalid/v1',fallbackModel:'fixture-fallback',fallbackApiKey:'SYNTHETIC_FALLBACK'};
    f.h.state.allowOpenAiFallback=true;
    const reached=new Promise(resolve=>{entered=resolve;});
    const pending=vision.exports.analyzeImageContent(`https://image.invalid/${stage}-${key || 'keyless'}/photo`);
    await reached;
    for (const patch of [{apiKey:''},{apiUrl:'https://attacker.invalid/v1'}, {apiKey:'SYNTHETIC_REPLACEMENT'},
      {fallbackApiKey:''},{fallbackUrl:'https://attacker.invalid/v1'},{fallbackApiKey:'SYNTHETIC_REPLACEMENT'},
      {apiUrl:'https://primary.invalid/v1'}]) assert.equal((await f.patch({visionConfig:patch})).status,500);
    release(); assert.equal((await pending).isSunny,true);
    assert.ok(requests.every(({url})=>!url.startsWith('https://attacker.invalid/')));
    const catalog=requests.find(({url})=>url.endsWith('/models'));
    assert.equal(catalog.options.headers?.Authorization,key ? `Bearer ${key}` : undefined);
    const primary=requests.find(({url})=>url.startsWith('https://primary.invalid/') && url.endsWith('/chat/completions'));
    const fallback=requests.find(({url})=>url.startsWith('https://fallback.invalid/'));
    assert.equal(primary.options.headers.Authorization,key ? `Bearer ${key}` : undefined);
    assert.equal(fallback.options.headers.Authorization,'Bearer SYNTHETIC_FALLBACK');
    assert.match(primary.options.body,/U1lOVEhFVElDX1BIT1RP/);
    assert.match(fallback.options.body,/U1lOVEhFVElDX1BIT1RP/);
    assert.ok([catalog,primary,fallback].every(call=>call.options.redirect==='error'));
  }
  // A real remote model A→B→A while the photo is in flight may still use the
  // unchanged primary, but the replaced snapshot must suppress fallback.
  requests.length=0; stage='photo';
  f.h.state.visionConfig={apiUrl:'https://primary.invalid/v1',model:'fixture-vl',apiKey:'SYNTHETIC_PRIMARY',
    fallbackUrl:'https://fallback.invalid/v1',fallbackModel:'fixture-fallback',fallbackApiKey:'SYNTHETIC_FALLBACK'};
  const reached=new Promise(resolve=>{entered=resolve;});
  const pending=vision.exports.analyzeImageContent('https://image.invalid/model-aba/photo');
  await reached;
  assert.equal((await f.model('model','other-vl')).status,200);
  assert.equal((await f.model('model','fixture-vl')).status,200);
  release(); assert.equal(await pending,null);
  assert.equal(requests.filter(({url})=>url.startsWith('https://primary.invalid/') && url.endsWith('/chat/completions')).length,1);
  assert.equal(requests.some(({url})=>url.startsWith('https://fallback.invalid/') || url.startsWith('https://attacker.invalid/')),false);
}, {raw:{feeds:{A:[{url:'fixture'}]}}}));

test('unauthenticated fallback enables fail closed across HTTP and socket transports with real photo transfers', () => withBadgeFixture(async f => {
  const http = require('node:http'), { Server } = require('socket.io');
  const { io: connect } = require('../client/node_modules/socket.io-client');
  const { createRequire } = require('node:module');
  const socketFile = path.join(__dirname, 'sockets.js'), sockets = { exports: {} };
  compileFunction(fs.readFileSync(socketFile, 'utf8'), ['module', 'require', 'console'], { filename: socketFile })(sockets, name =>
    ['./services/system.js'].includes(name) ? {} : createRequire(socketFile)(name), quiet);
  let hold = false, entered, release, fallbackBodies = [];
  const provider = http.createServer(async (req, res) => {
    if (req.url === '/primary/models') { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"fixture-vl"}]}'); }
    if (req.url.startsWith('/photo')) return res.end('SYNTHETIC_PHOTO_BYTES');
    if (req.url === '/primary/chat/completions') {
      req.resume();
      if (hold) { entered(); await new Promise(resolve => { release = resolve; }); }
      res.writeHead(503); return res.end();
    }
    if (req.url === '/fallback/chat/completions') {
      let body = ''; for await (const part of req) body += part;
      fallbackBodies.push(JSON.parse(body)); res.setHeader('content-type', 'application/json');
      return res.end('{"choices":[{"message":{"content":"{\\"isSunny\\":true}"}}]}');
    }
    res.writeHead(404); res.end();
  });
  const servers = [], clients = [];
  try {
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${provider.address().port}`;
    Object.assign(f.h.state, { allowOpenAiFallback: false, visionConfig: { apiUrl: `${base}/primary`, model: 'fixture-vl', fallbackUrl: `${base}/fallback`, fallbackModel: 'fixture-vl' } });
    const visionFile = path.join(__dirname, 'services/vision.js'), vision = { exports: {} };
    compileFunction(fs.readFileSync(visionFile, 'utf8'), ['module', 'require', '__dirname', 'fetch', 'AbortSignal', 'console'], { filename: visionFile })(vision,
      name => name === 'fs' ? { existsSync: () => false, writeFileSync() {} } : name === '../config/state.js' ? { screensaverState: f.h.state } : require(name),
      path.dirname(visionFile), globalThis.fetch, AbortSignal, quiet);
    let serial = 0;
    const analyze = () => vision.exports.analyzeImageContent(`${base}/photo?${serial++}`);
    // Positive control proves the loopback provider actually receives photo bytes.
    f.h.state.allowOpenAiFallback = true;
    assert.equal((await analyze()).isSunny, true);
    assert.equal(fallbackBodies[0].messages[0].content[1].image_url.url, `data:image/jpeg;base64,${Buffer.from('SYNTHETIC_PHOTO_BYTES').toString('base64')}`);
    f.h.state.allowOpenAiFallback = false;
    const dispatcher = require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
    {
      const server = http.createServer(), io = new Server(server); servers.push({server, io});
      sockets.exports({ ...f.h.captured.sockets, io, statePublisher: fixtureStatePublisher(io, f.h.state), dispatchCommand: dispatcher.dispatchCommand,
        broadcastStateSync: dispatcher.broadcastStateSync });
      io.on('connection', socket => socket.on('fixture-barrier', ack => setImmediate(ack)));
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const client = connect(`http://127.0.0.1:${server.address().port}`, { transports: ['websocket'], reconnection: false }); clients.push(client);
      await new Promise((resolve, reject) => { client.once('state-sync', resolve); client.once('connect_error', reject); });
      const socketWrite = async value => { client.emit('toggle-allow-openai-fallback', value); await new Promise(resolve => client.emit('fixture-barrier', resolve)); };
      for (const attempt of [
        async () => assert.equal((await f.consent({ enabled: true, expectedRevision: f.h.state.fallbackConsentRevision })).status, 403),
        async () => assert.notEqual((await f.patch({ allowOpenAiFallback: true, theme: 'fixture' })).status, 200),
        async () => socketWrite(true)
      ]) {
        await attempt(); assert.equal(f.h.state.allowOpenAiFallback, false);
        assert.equal(await analyze(), null); assert.equal(fallbackBodies.length, 1);
      }
      // Seed an existing grant, then revoke during primary inference and attempt
      // an untrusted re-enable before allowing the pending analysis to continue.
      f.h.state.allowOpenAiFallback = true; hold = true;
      const reached = new Promise(resolve => { entered = resolve; });
      const pending = analyze(); await reached;
      const revision = f.h.state.fallbackConsentRevision;
      await socketWrite(false);
      assert.equal(f.h.state.allowOpenAiFallback, true, 'retired socket does not change consent');
      assert.equal(f.h.state.fallbackConsentRevision, revision);
      assert.equal((await f.patch({ allowOpenAiFallback: false })).status, 200);
      assert.equal(f.h.state.allowOpenAiFallback, false);
      await socketWrite(true); assert.equal(f.h.state.allowOpenAiFallback, false);
      release(); assert.equal(await pending, null); hold = false;
      assert.equal(fallbackBodies.length, 1);
    }
  } finally {
    clients.forEach(client => client.disconnect());
    for (const {io} of servers) await new Promise(resolve => io.close(resolve));
    provider.closeAllConnections(); if (provider.listening) await new Promise(resolve => provider.close(resolve));
  }
}, {raw:{feeds:{A:[{url:'fixture'}]}}}));

// Real route and dispatcher, with the existing closed application fixture.
test('preview route refuses premium aliases and accepts eligible stored photos', async () => {
  const { createRequire } = require('node:module');
  const h = appFixture('test');
  const app = h.exports.createApplication();
  const eligible = { url: 'eligible', title: 'Stored' };
  const premium = { url: 'premium', source: 'unsplash', premium: true };
  app.curatedCollections.A = [eligible, premium];
  Object.assign(h.state, { currentCategory: 'A', photosList: [eligible, premium], activePhoto: eligible });
  const externalCollections = {};
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher({
    ...h.captured.domain, refreshActiveFeed() {}, getRuntimeContext: () => ({ externalCollections })
  });
  const routeFile = path.join(__dirname, 'routes.js'), nativeRequire = createRequire(routeFile), routeModule = { exports: {} };
  compileFunction(fs.readFileSync(routeFile, 'utf8'), ['module', 'require'], { filename: routeFile })(routeModule,
    name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] }
      : name === './services/weather.js' ? {} : nativeRequire(name));
  const routes = new Map();
  const fakeApp = Object.fromEntries(['get', 'head', 'post', 'put', 'patch', 'delete'].map(method => [method, (url, handler) => routes.set(method + url, handler)]));
  routeModule.exports({ ...h.captured.routes, app: fakeApp, state: h.state, collections: app.curatedCollections,
    dispatchCommand: dispatcher.dispatchCommand, broadcastStateSync: dispatcher.broadcastStateSync });
  const invoke = async body => {
    const result = { status: 200 };
    const res = { status(code) { result.status = code; return res; }, json(value) { result.body = value; return res; } };
    await routes.get('post/api/photos/preview')({ body }, res);
    return result;
  };
  assert.equal((await invoke({ url: 'premium' })).status, 404);
  assert.equal(h.state.activePhoto.url, 'eligible');
  assert.equal((await invoke({ url: 'eligible', title: 'Untrusted' })).status, 200);
  assert.equal(h.state.activePhoto.title, 'Stored');
  const shared = { url: 'shared', title: 'Local' };
  app.curatedCollections.A.push(shared);
  h.state.photosList.push(shared);
  externalCollections.External = [{ url: 'shared', source: 'unsplash', premium: true }];
  const photoUpdates = () => h.effects.filter(([kind, event]) => kind === 'emit' && event === 'photo-update').length;
  const beforeUpdates = photoUpdates();
  assert.equal((await invoke({ url: 'shared' })).status, 404);
  assert.equal(h.state.activePhoto.url, 'eligible');
  assert.equal(photoUpdates(), beforeUpdates, 'a refused preview must not emit a photo update');
  delete externalCollections.External;
  assert.equal((await invoke({ url: 'shared' })).status, 200);
  assert.equal(h.state.activePhoto.title, 'Local');
});


test('private gallery JSON errors never echo or log parser diagnostics', async t => {
  const app=appFixture('test',{realTransport:true,realApp:true,port:0}).exports.createApplication();
  t.after(()=>app.stopServer());
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin=`http://127.0.0.1:${app.server.address().port}`, errors=[];
  const previous=console.error;console.error=(...args)=>errors.push(args.join(' '));
  try {
    for(const path of ['/api/admin/permanent-gallery','/api/admin/permanent-gallery-selection','/API/ADMIN/PERMANENT-GALLERY/']) {
      const response=await fetch(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
        body:'{"q":PRIVATE_SENTINEL'});
      assert.equal(response.status,400);assert.equal(response.headers.get('cache-control'),'no-store');
      assert(!(await response.text()).includes('PRIVATE_SENTINEL'));
    }
    assert(!errors.join(' ').includes('PRIVATE_SENTINEL'));
  } finally {console.error=previous;}
});

test('assembled app routes a recovery result only to its initiating socket', { timeout: 12000 }, async t => {
  const { io: connect } = require('../client/node_modules/socket.io-client');
  const routePath=path.join(__dirname,'routes.js'), nativeRequire=createRequire(routePath), routeModule={exports:{}};
  const google={getGoogleAuthorizationEpoch:()=>0,createPickerSessionUsingSavedAuthorization:async()=>({id:'fixture-session',pickerUri:'https://photos.google.com/picker/fixture'}),
    getPickerSession:async()=>({mediaItemsSet:true}),recoverSelectedGooglePhotosMedia:async()=>[{id:'fixture',filename:'fixture.jpg',localStatus:'nonempty'}],
    deletePickerSession:async()=>{},getCachedMediaItems:()=>[]};
  compileFunction(fs.readFileSync(routePath,'utf8'),['module','require'],{filename:routePath})(routeModule,
    name=>name==='./services/googlePhotos.js'?google:name==='./services/weather.js'?{}:nativeRequire(name));
  let repairWrites = 0;
  const googleAdapter = {getCachedMediaItems: options => { if (!options?.readOnly) repairWrites++; return []; }};
  const directory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lumina-socket-recovery-'));
  let instance;t.after(async()=>{try {await instance?.stopServer();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const h=appFixture('test',{realTransport:true,realApp:true,realDispatcher:true,port:0,routeAdapter:routeModule.exports,googleAdapter,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  instance=h.exports.createApplication();
  await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${instance.server.address().port}`;
  const a=connect(url,{transports:['websocket'],extraHeaders:{Origin:url}}), b=connect(url,{transports:['websocket'],extraHeaders:{Origin:url}});
  t.after(()=>{a.disconnect();b.disconnect();});
  const connected=socket=>new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
  await Promise.all([connected(a),connected(b)]);
  const seenA=[],seenB=[];a.on('google-photos-recovery-result',value=>seenA.push(value));b.on('google-photos-recovery-result',value=>seenB.push(value));
  const id='11111111-1111-4111-8111-111111111111';
  repairWrites = 0;
  const ack=await new Promise((resolve,reject)=>a.timeout(2000).emit('google-photos-recovery-start',id,(error,value)=>error?reject(error):resolve(value)));
  assert.equal(ack.ok,true);await new Promise(resolve=>setTimeout(resolve,3500));
  assert.equal(seenA.length,1);assert.equal(seenA[0].requestId,id);assert.equal(seenA[0].items[0].filename,'fixture.jpg');assert.deepEqual(seenB,[]);
  assert.equal(repairWrites,0,'recovery broadcast must not repair or rewrite unrelated cache rows');
});

test('real app owns optional private manual feeds, origin boundary and shutdown', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-app-manual-'));
  const url = '/api/google-photos/media/fixture?w=2560&h=1440';
  let unavailable = false, lastHarness;
  const dispatched=[];
  const options = { realTransport: true, realApp: true, port: 0, realPlayback:true,
    manualDispatch: command => { dispatched.push(command); },
    extraEnv: { LUMINA_MANUAL_FEEDS_DIR: directory, LUMINA_WRITER_LOCK_FILE: '/fixture/owner.lock' },
    googleIdentityReader: () => { if (unavailable) throw new Error('private file error'); return [
      { id:'fixture', url, rating:8 }, {id:'fixture-two',url:'/api/google-photos/media/fixture-two?w=100',rating:6}
    ]; } };
  const build = async () => {
    lastHarness=appFixture('test', options);
    const instance = lastHarness.exports.createApplication();
    await new Promise(resolve => instance.server.listen(0, resolve));
    return instance;
  };
  let app = await build();
  t.after(async () => { if (app) await app.stopServer(); fs.rmSync(directory, { recursive:true, force:true }); });
  const endpoint = () => 'http://127.0.0.1:' + app.server.address().port;
  assert.equal(fs.existsSync(path.join(directory,'manual-feeds.sqlite3')),false,'construction must not open a store');
  const catalog = await fetch(endpoint()+'/api/admin/manual-feeds');
  assert.equal(catalog.status,200);
  const {feeds,complete}=await catalog.json();
  assert.deepEqual({feeds,complete},{feeds:[],complete:true});
  assert.equal(fs.existsSync(path.join(directory,'manual-feeds.sqlite3')),false,'catalog reads must not create a store');
  const previews = new Map();
  const post = async (suffix, body, origin = endpoint()) => {
    const send = (url, value) => fetch(endpoint()+'/api/admin/manual-feeds'+url, {
      method:'POST', headers:{Origin:origin, 'Content-Type':'application/json'}, body:JSON.stringify(value)
    });
    if (suffix === '' && origin === endpoint()) {
      if (!previews.has(body.requestId)) previews.set(body.requestId, (await (await send('/preview', body)).json()).revision);
      body = {...body, expected:previews.get(body.requestId)};
    }
    return send(suffix, body);
  };
  const observations = { observations:[{scope:'google-cache',url}] };
  assert.equal((await post('/resolve-google-selection', observations, 'https://foreign.example')).status, 403);
  let response = await post('/resolve-google-selection', observations);
  assert.equal(response.status,200); const {members}=await response.json();
  const input={requestId:randomUUID(),name:'Fixture set',members};
  response=await post('',input); assert.equal(response.status,201); const {id,playbackEnabled}=await response.json();
  assert.equal(playbackEnabled,false);
  response=await post('/resolve-google-selection',{observations:[{scope:'manual:'+id,url}]});
  assert.equal(response.status,200);assert.deepEqual((await response.json()).members,members);
  response=await post('/resolve-google-selection',{observations:[{scope:'manual:'+randomUUID(),url}]});
  assert.equal(response.status,409);assert.equal((await response.json()).code,'unresolved-members');
  response=await post('',{requestId:randomUUID(),name:'Disposable feed',members});
  assert.equal(response.status,201);const disposable=(await response.json()).id;
  response=await fetch(endpoint()+'/api/admin/manual-feeds/'+disposable+'/playback');
  const disposableRevision=(await response.json()).revision;
  const removeDisposable=()=>fetch(endpoint()+'/api/admin/manual-feeds/'+disposable,{method:'DELETE',
    headers:{Origin:endpoint(),'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:disposableRevision})});
  app.screensaverState.currentCategory='manual:'+disposable;
  response=await removeDisposable();assert.equal(response.status,409);assert.equal((await response.json()).code,'feed-in-use');
  app.screensaverState.currentCategory='A';
  response=await removeDisposable();assert.equal(response.status,200);
  assert.equal((await response.json()).id,disposable);
  assert.equal(options.googleIdentityReader()[0].rating,8,'deleting a feed never changes source photos');
  response=await fetch(endpoint()+'/api/admin/manual-feeds/'+id+'/playback');
  assert.equal(response.status,200);const initialControl=await response.json();
  const patch=body=>fetch(endpoint()+'/api/admin/manual-feeds/'+id+'/playback',{method:'PATCH',
    headers:{Origin:endpoint(),'Content-Type':'application/json'},body:JSON.stringify(body)});
  response=await patch({enabled:true,expectedRevision:initialControl.revision});
  assert.equal(response.status,200);const enabled=await response.json();assert.equal(enabled.enabled,true);
  response=await fetch(endpoint()+'/api/admin/manual-feeds/'+id,{method:'PATCH',
    headers:{Origin:endpoint(),'Content-Type':'application/json'},
    body:JSON.stringify({name:'Renamed fixture',expectedRevision:enabled.revision})});
  assert.equal(response.status,200);const renamed=await response.json();assert.equal(renamed.name,'Renamed fixture');
  response=await post('',input);assert.equal(response.status,200);const replay=await response.json();
  assert.equal(replay.name,'Renamed fixture');assert.equal(replay.playbackEnabled,true);assert.equal(replay.reconciled,true);
  enabled.revision=renamed.revision;
  const category='manual:'+id;
  let external=lastHarness.captured.domain.getRuntimeContext({readOnly:true}).externalCollections;
  assert.deepEqual(external[category],[],'unselected feed is registered without loading its members');
  external=lastHarness.captured.domain.getRuntimeContext({readOnly:true,requestedCategories:[category]}).externalCollections;
  assert.equal(external[category][0].url,url);
  assert.equal(app.combineFeedsBalanced([category],app.curatedCollections)[0].url,url);
  // Mount the real route over the existing closed app adapters; never load the live Google provider.
  const routeFile=path.join(__dirname,'routes.js'), nativeRequire=require('node:module').createRequire(routeFile), routeModule={exports:{}};
  compileFunction(fs.readFileSync(routeFile,'utf8'),['module','require'],{filename:routeFile})(routeModule,
    name=>name==='./services/googlePhotos.js' ? {getCachedMediaItems:()=>[]} : name==='./services/weather.js' ? {} : nativeRequire(name));
  routeModule.exports({...lastHarness.captured.routes,app:app.app});
  const beforeReadCategory=app.screensaverState.currentCategory, beforeReadDispatches=dispatched.length;
  response=await fetch(endpoint()+'/api/photos?category='+encodeURIComponent(category),{headers:{Origin:endpoint(),'Sec-Fetch-Site':'same-origin'}});
  assert.equal(response.status,200);assert.deepEqual((await response.json()).map(photo=>photo.url),[url]);
  assert.equal(app.screensaverState.currentCategory,beforeReadCategory);assert.equal(dispatched.length,beforeReadDispatches);
  const unknown='manual:'+randomUUID();
  for (const requested of [unknown,'A,'+unknown]) {
    response=await fetch(endpoint()+'/api/photos?category='+encodeURIComponent(requested),{headers:{Origin:endpoint(),'Sec-Fetch-Site':'same-origin'}});
    assert.equal(response.status,200);assert.deepEqual(await response.json(),[]);
    assert.equal(app.screensaverState.currentCategory,beforeReadCategory);assert.equal(dispatched.length,beforeReadDispatches);
  }
  app.screensaverState.currentCategory=category;
  response=await post('/'+id+'/members',{members:[{source:'google',id:'fixture-two'}],expectedRevision:enabled.revision});
  assert.equal(response.status,200);const added=await response.json();
  assert.equal(added.added,1);assert.equal(added.total,2);enabled.revision=added.revision;
  assert.deepEqual(dispatched.at(-1),{type:'select-categories',payload:{categories:[category]}});
  external=lastHarness.captured.domain.getRuntimeContext({readOnly:true,requestedCategories:[category]}).externalCollections;
  assert.deepEqual(external[category].map(row=>row.id),['fixture','fixture-two']);
  unavailable=true;
  external=lastHarness.captured.domain.getRuntimeContext({readOnly:true}).externalCollections;
  assert.deepEqual(external[category],[]);
  response=await post('/resolve-google-selection',observations);
  assert.equal(response.status,503); assert.equal((await response.json()).code,'owner-unavailable');
  response=await patch({enabled:false,expectedRevision:enabled.revision});
  assert.equal(response.status,200);assert.equal((await response.json()).enabled,false);
  assert.deepEqual(dispatched.at(-1),{type:'select-categories',payload:{categories:[category]}});
  external=lastHarness.captured.domain.getRuntimeContext({readOnly:true}).externalCollections;
  assert.deepEqual(external[category],[],'disabled selected feed remains a safe placeholder');
  const pathToDb=path.join(directory,'manual-feeds.sqlite3');
  assert.equal(fs.statSync(pathToDb).mode & 0o777,0o600);
  await app.stopServer(); app=null;
  unavailable=false; app=await build();
  response=await fetch(endpoint()+'/api/admin/manual-feeds/'+id);
  assert.equal(response.status,200); const saved=await response.json();
  assert.equal(saved.members[0].status,'resolved');
  assert.deepEqual(saved.members.map(member=>member.reference.id),['fixture','fixture-two']);

  const { DatabaseSync } = require('node:sqlite'), fixtureDb = new DatabaseSync(pathToDb);
  try {
    const addFeed = fixtureDb.prepare('INSERT INTO manual_feeds (id,name,name_key,request_id,request_hash) VALUES (?,?,?,?,?)');
    const addMember = fixtureDb.prepare('INSERT INTO manual_feed_members (feed_id,ordinal,source,source_id) VALUES (?,0,?,?)');
    fixtureDb.exec('BEGIN');
    for (let i = 0; i < 199; i++) {
      const fixtureId = randomUUID();
      addFeed.run(fixtureId, `Set ${i}`, `set ${i}`, randomUUID(), 'fixture');
      addMember.run(fixtureId, 'google', 'fixture');
    }
    fixtureDb.exec('COMMIT');
  } finally { fixtureDb.close(); }
  response=await fetch(endpoint()+'/api/admin/manual-feeds/'+id+'/playback');
  const refreshed=await response.json();
  response=await patch({enabled:true,expectedRevision:refreshed.revision});assert.equal(response.status,200);
  response=await post('',{...input,requestId:randomUUID(),name:'Overflow fixture'});
  assert.equal(response.status,409);assert.equal((await response.json()).code,'feed-limit');
  response=await post('',input);assert.equal(response.status,200);assert.equal((await response.json()).reconciled,true);
  external=lastHarness.captured.domain.getRuntimeContext({readOnly:true,requestedCategories:[category]}).externalCollections;
  assert.deepEqual(external[category].map(row=>row.id),['fixture','fixture-two']);
});

test('Google reads and metadata updates preserve identity evidence with or without manual feeds', async t => {
  const os = require('node:os'), { createRequire } = require('node:module');
  for (const configured of [false, true]) await t.test(configured ? 'configured' : 'unconfigured', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-google-owner-'));
    let app;
    t.after(async () => { if (app) await app.stopServer(); fs.rmSync(directory, { recursive: true, force: true }); });
    const cache = path.join(directory, 'cache.json'), media = path.join(directory, 'google_photos_media');
    const raw = [
      { id:'DUP', googleBaseUrl:'https://lh3.googleusercontent.com/one', rating:8 },
      { id:'DUP', googleBaseUrl:'https://lh3.googleusercontent.com/two', rating:9 },
      { id:'UNAVAILABLE', rating:4 },
      { id:'EDIT', googleBaseUrl:'https://lh3.googleusercontent.com/edit', rating:3 }
    ];
    const before = JSON.stringify(raw); fs.writeFileSync(cache,before);
    const filename = path.join(__dirname,'services/googlePhotos.js'), nativeRequire = createRequire(filename), module = {exports:{}};
    const env = {NODE_ENV:'production',LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache,...(configured ? {LUMINA_MANUAL_FEEDS_DIR:directory} : {})};
    compileFunction(fs.readFileSync(filename,'utf8'),['module','require','__dirname','process','console','fetch'],{filename})(
      module, name => name==='../config/env.js' ? {readEnvVar:()=>'',persistEnvVars:()=>assert.fail('unexpected credential write')} : nativeRequire(name),
      path.dirname(filename), {env}, quiet, () => assert.fail('unexpected provider access'));
    const google = module.exports;
    fs.writeFileSync(path.join(media,'UNAVAILABLE.jpg'),Buffer.from('fixture bytes'));
    const extraEnv = configured ? {LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'} : {};
    const warnings=[];
    const h = appFixture('production',{googleAdapter:google,extraEnv,consoleSink:{...quiet,warn:(...args)=>warnings.push(args)}});
    app = h.exports.createApplication();
    const afterStartup = fs.readFileSync(cache,'utf8');
    const visible = h.captured.domain.getRuntimeContext().externalCollections['Google Photos'];
    assert.deepEqual(visible.map(row => row.id),['DUP','EDIT'], 'playback projection remains filtered and deduplicated');
    const afterProjection = fs.readFileSync(cache,'utf8');
    fs.writeFileSync(cache,before);
    const result = await google.fetchMediaItemBytes('UNAVAILABLE');
    const afterMedia = fs.readFileSync(cache,'utf8');
    assert.equal(result.buffer.toString(),'fixture bytes');
    assert.deepEqual({afterStartup,afterProjection,afterMedia},{afterStartup:before,afterProjection:before,afterMedia:before});
    const updated=h.captured.domain.persistExternalPhotoMetadata({url:'/api/google-photos/media/EDIT',metadata:{width:800,height:600}});
    assert.equal(updated.width,800);assert.equal(updated.height,600);
    assert.deepEqual(JSON.parse(fs.readFileSync(cache,'utf8')),[...raw.slice(0,3),{...raw[3],width:800,height:600}]);
    assert.deepEqual(google.getCachedMediaItemsForIdentity().map(row=>row.id),['DUP','DUP','UNAVAILABLE','EDIT']);
    const ambiguousUrl='/api/google-photos/media/DUP?w=2560&h=1440';
    const observed={...visible[0],url:ambiguousUrl,category:'Google Photos'},events=[];
    const state={currentCategory:'Google Photos',photosList:[observed],activePhoto:observed,widgets:{},poolPolicies:{},searchKeywords:{},feedConfigs:{},excludedKeywords:[]};
    const dispatcher=require('./domain/dispatch.js').createDomainDispatcher({state,collections:{},io:{emit:(...args)=>events.push(args)},
      persistCollections(){},persistEnvVars(){},getRuntimeContext:()=>({externalCollections:{'Google Photos':[observed]}}),
      persistExternalPhotoMetadata:h.captured.domain.persistExternalPhotoMetadata});
    const beforeAmbiguous=fs.readFileSync(cache,'utf8');
    await dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:ambiguousUrl,orientation:'landscape',width:1024,height:768}});
    assert.equal(fs.readFileSync(cache,'utf8'),beforeAmbiguous,'automatic ambiguity must not rewrite cache');
    const sync=events.find(([event])=>event==='state-sync')?.[1];
    assert.ok(sync,'best-effort refusal still announces the runtime update');
    assert.deepEqual([sync.currentFrame?.primary?.width,sync.currentFrame?.primary?.height,sync.currentFrame?.primary?.orientation],[1024,768,'landscape']);
    assert.equal(warnings.length,1);assert.match(String(warnings[0][0]),/ambiguous/);
    assert.throws(()=>h.captured.domain.commitExternalPhotoEdit({url:ambiguousUrl,metadata:{rating:5}}),/could not be confirmed/);
    assert.equal(fs.readFileSync(cache,'utf8'),beforeAmbiguous,'strict edit remains refused');
    const unsafe='[{"id":"EDIT","googleBaseUrl":"https://lh3.googleusercontent.com/edit","rating":3},{"id":"OTHER","custom":{"key":1,"key":2}}]';
    fs.writeFileSync(cache,unsafe);
    const editUrl='/api/google-photos/media/EDIT?w=2560&h=1440',shown={...visible[1],url:editUrl,category:'Google Photos'},unsafeEvents=[];
    const displayState={currentCategory:'Google Photos',photosList:[shown],activePhoto:shown,widgets:{},poolPolicies:{},searchKeywords:{},feedConfigs:{},excludedKeywords:[]};
    const display=require('./domain/dispatch.js').createDomainDispatcher({state:displayState,collections:{},io:{emit:(...args)=>unsafeEvents.push(args)},
      persistCollections(){},persistEnvVars(){},getRuntimeContext:()=>({externalCollections:{'Google Photos':[shown]}}),
      persistExternalPhotoMetadata:h.captured.domain.persistExternalPhotoMetadata});
    await display.dispatchCommand({type:'report-photo-metadata',payload:{url:editUrl,orientation:'landscape',width:1100,height:700}});
    assert.equal(fs.readFileSync(cache,'utf8'),unsafe,'unsafe cache is not rewritten by automatic metadata');
    const safeSync=unsafeEvents.find(([event])=>event==='state-sync')?.[1];
    assert.ok(safeSync,'best-effort refusal keeps playback state available');
    assert.equal(safeSync.currentFrame.primary.width,1100);
    assert.equal(warnings.length,2);assert.match(String(warnings[1][0]),/unsafe/);
    assert.throws(()=>h.captured.domain.commitExternalPhotoEdit({url:editUrl,metadata:{rating:5}}),/could not be confirmed/);
    assert.equal(fs.readFileSync(cache,'utf8'),unsafe,'explicit edit remains unconfirmed');
    const invalidUtf8=Buffer.concat([Buffer.from('[{"id":"EDIT","rating":3,"note":"'),Buffer.from([0xff]),Buffer.from('"}]')]);
    fs.writeFileSync(cache,invalidUtf8);
    assert.equal(h.captured.domain.persistExternalPhotoMetadata({url:editUrl,metadata:{width:1200}}),null);
    assert.deepEqual(fs.readFileSync(cache),invalidUtf8,'automatic metadata preserves invalid original bytes');
    assert.equal(warnings.length,3);assert.match(String(warnings[2][0]),/unsafe/);
    assert.throws(()=>h.captured.domain.commitExternalPhotoEdit({url:editUrl,metadata:{rating:5}}),/could not be confirmed/);
    assert.deepEqual(fs.readFileSync(cache),invalidUtf8);
    const deep='[{"id":"EDIT","rating":3},{"id":"OTHER","custom":{"key":1,"key":2},"nested":'
      +'['.repeat(8000)+'0'+']'.repeat(8000)+'}]';
    fs.writeFileSync(cache,deep);
    unsafeEvents.length=0;
    await display.dispatchCommand({type:'report-photo-metadata',payload:{url:editUrl,orientation:'landscape',width:1200,height:800}});
    assert.equal(fs.readFileSync(cache,'utf8'),deep,'nested unsafe cache remains unchanged');
    assert.equal(unsafeEvents.find(([event])=>event==='state-sync')?.[1].currentFrame.primary.width,1200);
    assert.equal(warnings.length,4);assert.match(String(warnings[3][0]),/unsafe/);
    assert.throws(()=>h.captured.domain.commitExternalPhotoEdit({url:editUrl,metadata:{rating:5}}),/could not be confirmed/);
    assert.equal(fs.readFileSync(cache,'utf8'),deep,'explicit edit remains unconfirmed');
    fs.writeFileSync(cache,'{invalid fixture');
    assert.throws(()=>h.captured.domain.persistExternalPhotoMetadata({url:ambiguousUrl,metadata:{width:640}}),SyntaxError);
    assert.equal(fs.readFileSync(cache,'utf8'),'{invalid fixture','unexpected failures are not hidden or repaired');
  });
});

test('manual feed catalog leaves an unrecognized store untouched', async t => {
  const directory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lumina-catalog-read-'));
  const file=path.join(directory,'manual-feeds.sqlite3');
  fs.writeFileSync(file,'',{mode:0o600});
  const app=appFixture('test',{realTransport:true,realApp:true,realPlayback:true,port:0,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}}).exports.createApplication();
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  await new Promise(resolve=>app.server.listen(0,resolve));
  const response=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/admin/manual-feeds');
  assert.equal(fs.statSync(file).size,0,'catalog reads must not initialize an unrecognized store');
  assert.equal(response.status,503);
});

test('manual feed preview refuses a foreign lookalike database without changing it', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto'), { DatabaseSync } = require('node:sqlite');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-foreign-schema-'));
  let app;
  t.after(async () => { try { await app?.stopServer(); } finally { fs.rmSync(directory, {recursive:true, force:true}); } });
  const file = path.join(directory, 'manual-feeds.sqlite3'), db = new DatabaseSync(file);
  try { db.exec("CREATE TABLE sqliteXforeign (value TEXT); INSERT INTO sqliteXforeign VALUES ('fixture')"); }
  finally { db.close(); }
  fs.chmodSync(file, 0o600);
  const before = fs.readFileSync(file);
  app = appFixture('test', { realTransport:true, realApp:true, port:0,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'} }).exports.createApplication();
  await new Promise(resolve => app.server.listen(0, resolve));
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const response = await fetch(origin + '/api/admin/manual-feeds/preview', {
    method:'POST', headers:{Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({requestId:randomUUID(),name:'Fixture feed',members:[{source:'google',id:'fixture'}]})
  });
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.equal(JSON.parse(body).code, 'unconfirmed');
  assert(!body.includes('sqliteXforeign') && !body.includes('fixture'), 'private database details remain private');
  assert.deepEqual(fs.readFileSync(file), before, 'failed preview must not rewrite the foreign database');
  const reopened = new DatabaseSync(file, {readOnly:true});
  try {
    assert.equal(reopened.prepare('SELECT value FROM sqliteXforeign').get().value, 'fixture');
    assert.equal(reopened.prepare('PRAGMA application_id').get().application_id, 0);
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, 0);
  } finally { reopened.close(); }
});

test('configured unavailable manual store fails closed; unconfigured app does not mount it', async t => {
  const missing=path.join(require('node:os').tmpdir(),'missing-lumina-'+require('node:crypto').randomUUID());
  for (const extraEnv of [{},{LUMINA_MANUAL_FEEDS_DIR:missing,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}]) {
    const app=appFixture('test',{realTransport:true,realApp:true,port:0,extraEnv}).exports.createApplication();
    t.after(()=>app.stopServer());
    await new Promise(resolve=>app.server.listen(0,resolve));
    const response=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/admin/manual-feeds');
    assert.equal(response.status,extraEnv.LUMINA_MANUAL_FEEDS_DIR ? 503 : 404);
  }
});


test('manual deletion preserves a feed selected for restart during a temporary category', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-saved-feed-'));
  const url = '/api/google-photos/media/fixture?w=2560';
  let saved = JSON.stringify({ categories: ['A'] });
  const h = appFixture('test', { realTransport: true, realApp: true, port: 0,
    extraEnv: { LUMINA_MANUAL_FEEDS_DIR: directory, LUMINA_WRITER_LOCK_FILE: '/fixture/owner.lock' },
    googleIdentityReader: () => [{ id: 'fixture', url, rating: 8 }], activeCategoryRead: () => { if (saved instanceof Error) throw saved; return saved; } });
  const app = h.exports.createApplication();
  t.after(async () => { await app.stopServer(); fs.rmSync(directory, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = base + '/api/admin/manual-feeds';
  const headers = { Origin: base, 'Content-Type': 'application/json' };
  const createFeed = async data => {
    const preview = await fetch(`${api}/preview`, {method:'POST',headers,body:JSON.stringify(data)});
    const {revision} = await preview.json();
    return fetch(api, {method:'POST',headers,body:JSON.stringify({...data,expected:revision})});
  };
  const create = await createFeed({
    requestId: randomUUID(), name: 'Restart fixture', members: [{ source: 'google', id: 'fixture' }]
  });
  assert.equal(create.status, 201); const { id } = await create.json();
  const control = await (await fetch(`${api}/${id}/playback`)).json();
  const remove = () => fetch(`${api}/${id}`, { method: 'DELETE', headers, body: JSON.stringify({ expectedRevision: control.revision }) });
  app.screensaverState.currentCategory = 'A'; // scheduler's temporary selection
  saved = JSON.stringify({ categories: [`manual:${id}`] });
  let response = await remove();
  assert.equal(response.status, 409, 'saved restart selection must prevent deletion');
  assert.equal((await response.json()).code, 'feed-in-use');
  assert.equal((await fetch(`${api}/${id}`)).status, 200);
  saved = '{invalid';
  response = await remove(); assert.equal(response.status, 409, 'invalid restart choice must fail closed');
  saved = Object.assign(new Error('private'), { code: 'EACCES' });
  response = await remove(); assert.equal(response.status, 409, 'unreadable restart choice must fail closed');
  saved = JSON.stringify({ categories: ['A'] });
  response = await remove(); assert.equal(response.status, 200);
  assert.equal((await fetch(`${api}/${id}`)).status, 404);
  const second = await createFeed({
    requestId: randomUUID(), name: 'Missing choice fixture', members: [{ source: 'google', id: 'fixture' }]
  });
  const secondId = (await second.json()).id;
  const secondControl = await (await fetch(`${api}/${secondId}/playback`)).json();
  saved = Object.assign(new Error('missing'), { code: 'ENOENT' });
  response = await fetch(`${api}/${secondId}`, { method: 'DELETE', headers, body: JSON.stringify({ expectedRevision: secondControl.revision }) });
  assert.equal(response.status, 200, 'missing restart file permits deletion');
});

test('restored mixed manual feed reconstructs playback without substituting missing sources', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto');
  const { DatabaseSync, backup } = require('node:sqlite');
  const { openPrivateManualFeedStore } = require('./services/manualFeedStore.js');
  const { createManualFeedService } = require('./services/manualFeedService.js');
  const { loadActiveCategories } = require('./config/activeCategories.js');
  const { loadCollectionsSnapshot } = require('./config/collectionsCodec.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-app-restore-'));
  const live = path.join(root, 'live'), restored = path.join(root, 'restored');
  fs.mkdirSync(live, { mode: 0o700 }); fs.mkdirSync(restored, { mode: 0o700 });
  let app;
  t.after(async () => { await app?.stopServer(); fs.rmSync(root, { recursive: true, force: true }); });
  const photo = (id, rating) => ({ id, url: `/api/google-photos/media/${id}?w=2560`, rating });
  const files = name => ({ live:path.join(live,name), restored:path.join(restored,name) });
  const metadata = files('google.json'), selection = files('selection.json'), collections = files('collections.json');
  const rows = [photo('fixture-one', 8), photo('fixture-two', 6)];
  const local = { localReferenceId:randomUUID(), url:'https://images.example.test/local', title:'Local fixture', rating:9 };
  const localSnapshot = { feeds:{ A:[local] } };
  fs.writeFileSync(metadata.live, JSON.stringify(rows), { mode: 0o600 });
  fs.writeFileSync(collections.live, JSON.stringify(localSnapshot), { mode: 0o600 });
  const store = openPrivateManualFeedStore(live);
  t.after(() => store.close());
  const service = createManualFeedService({ store, confirmLocalCollection:()=>true, observeOwners: () => ({
    local: { status:'available', collections:JSON.parse(fs.readFileSync(collections.live, 'utf8')).feeds },
    google: { status:'available', items:JSON.parse(fs.readFileSync(metadata.live, 'utf8')) }
  }) });
  const members = [{source:'google',id:rows[0].id}, {source:'local',id:local.localReferenceId}, {source:'google',id:rows[1].id}];
  const input = { requestId:randomUUID(), name:'Restore fixture', members };
  const feed = service.create({...input, expected:service.preview(input).revision});
  service.setPlaybackControl(feed.id, true, service.readPlaybackControl(feed.id).revision);
  const category = `manual:${feed.id}`;
  fs.writeFileSync(selection.live, JSON.stringify({ categories:[category] }), { mode: 0o600 });
  store.close();

  // Snapshot only after this fixture's writer has stopped; do not copy a live WAL.
  [metadata,selection,collections].forEach(({live:source,restored:target})=>fs.copyFileSync(source,target));
  const source = new DatabaseSync(path.join(live, 'manual-feeds.sqlite3'), { readOnly: true });
  try {
    const target = path.join(restored, 'manual-feeds.sqlite3');
    fs.closeSync(fs.openSync(target, 'wx', 0o600));
    await backup(source, target);
  } finally { source.close(); }
  fs.writeFileSync(metadata.live, JSON.stringify([photo('later', 2)]));
  fs.writeFileSync(collections.live, JSON.stringify({feeds:{A:[{...local,rating:1}]}}));

  const build = () => appFixture('production', { realPlayback:true, realTransport:true, realApp:true, port:0,
    extraEnv:{ LUMINA_MANUAL_FEEDS_DIR:restored, LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock' },
    snapshotLoader:options=>loadCollectionsSnapshot({...options,jsonPath:collections.restored}),
    activeCategoriesLoader:options=>loadActiveCategories({...options,path:selection.restored}),
    googleIdentityReader:()=>JSON.parse(fs.readFileSync(metadata.restored, 'utf8'))
  }).exports.createApplication();
  const inspect = async expected => {
    app = build();
    await new Promise(resolve=>app.server.listen(0,resolve));
    assert.equal(app.screensaverState.currentCategory, category);
    const root = `http://127.0.0.1:${app.server.address().port}`;
    const response = await fetch(`${root}/api/admin/manual-feeds/${feed.id}`, {headers:{Origin:root}});
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).members.map(({status})=>status), expected);
    return app.screensaverState;
  };
  let state = await inspect(['resolved','resolved','resolved']);
  assert.deepEqual(state.photosList.map(row=>({key:row.localReferenceId??row.id,rating:row.rating})), [
    {key:rows[0].id,rating:8}, {key:local.localReferenceId,rating:9}, {key:rows[1].id,rating:6}
  ]);
  assert.equal(state.activePhoto.id, 'fixture-one');
  await app.stopServer();
  assert.equal(JSON.parse(fs.readFileSync(metadata.live, 'utf8'))[0].id, 'later');
  assert.equal(JSON.parse(fs.readFileSync(collections.live, 'utf8')).feeds.A[0].rating, 1);

  // The same URL without its restored reference must not stand in for that member.
  const missing = structuredClone(localSnapshot);delete missing.feeds.A[0].localReferenceId;
  fs.writeFileSync(collections.restored, JSON.stringify(missing));
  state = await inspect(['resolved','missing','resolved']);
  assert.deepEqual(state.photosList, []);
  assert.equal(state.activePhoto, null, 'missing local reference cannot substitute its old URL');
  await app.stopServer();

  fs.writeFileSync(collections.restored, JSON.stringify(localSnapshot));
  const unrelated = {...photo('unrelated', 9), url:rows[0].url};
  fs.writeFileSync(metadata.restored, JSON.stringify([unrelated]));
  state = await inspect(['missing','resolved','missing']);
  assert.deepEqual(state.photosList, []);
  assert.equal(state.activePhoto, null, 'mismatched Google source cannot substitute an image');
  await app.stopServer();
});

test('startup restores a saved manual ID without substituting a local pool when its source or store is unavailable', async t => {
  const os=require('node:os'), {randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const {createManualFeedService}=require('./services/manualFeedService.js');
  const {normalizeActiveCategories}=require('./config/activeCategories.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-startup-'));
  const store=openPrivateManualFeedStore(directory);
  let unavailable=false;
  const google=()=>{if(unavailable) throw new Error('private');return [{id:'fixture',url:'/api/google-photos/media/fixture?w=2560',rating:8}];};
  const owners=()=>({local:{status:'available',collections:{A:[]}},google:{status:'available',items:google()}});
  const service=createManualFeedService({store,observeOwners:owners});
  const input={requestId:randomUUID(),name:'Fixture set',members:[{source:'google',id:'fixture'}]};
  const feed=service.create({...input,expected:service.preview(input).revision});
  const ctl=service.readPlaybackControl(feed.id);service.setPlaybackControl(feed.id,true,ctl.revision);store.close();
  const category='manual:'+feed.id;
  const activeCategoriesLoader=options=>normalizeActiveCategories({categories:[category]},options.availableCategories,options.fallbackCategory,options.retainUnavailable);
  const build=()=>appFixture('production',{realPlayback:true,extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    activeCategoriesLoader,googleIdentityReader:google}).exports.createApplication();
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let app=build();
  assert.equal(app.screensaverState.currentCategory,category);
  assert.equal(app.screensaverState.activePhoto.url,'/api/google-photos/media/fixture?w=2560');
  await app.stopServer();
  unavailable=true;app=build();
  assert.equal(app.screensaverState.currentCategory,category);
  assert.deepEqual(app.screensaverState.photosList,[]);assert.equal(app.screensaverState.activePhoto,null);
  await app.stopServer();
  fs.renameSync(path.join(directory,'manual-feeds.sqlite3'),path.join(directory,'retained.sqlite3'));
  app=build();
  assert.equal(app.screensaverState.currentCategory,category);
  assert.deepEqual(app.screensaverState.photosList,[]);assert.equal(app.screensaverState.activePhoto,null);
  assert.equal(fs.existsSync(path.join(directory,'manual-feeds.sqlite3')),false,'missing store is not silently recreated');
  await app.stopServer();
  const unrecognized=path.join(directory,'manual-feeds.sqlite3');
  fs.writeFileSync(unrecognized,'',{mode:0o600});
  app=build();
  try {
    assert.equal(app.screensaverState.currentCategory,category);
    assert.deepEqual(app.screensaverState.photosList,[]);assert.equal(app.screensaverState.activePhoto,null);
  } finally { await app.stopServer(); }
  assert.equal(fs.statSync(unrecognized).size,0,'playback must not initialize an unrecognized store');
});


test('manual feed preview explains duplicate URLs without changing playback', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto'), { DatabaseSync } = require('node:sqlite');
  const manualStore = require('./services/manualFeedStore.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-preview-duplicate-'));
  const db = new DatabaseSync(':memory:'), store = manualStore.initializeManualFeedStore(db);
  store.close = () => db.close();
  const members = [{source:'local',id:'local-first'},{source:'local',id:'local-second'}];
  const feed = store.create({requestId:randomUUID(),name:'Duplicate fixture',members}, () => true);
  const collections = {A:[
    {url:'https://fixture.invalid/shared',localReferenceId:'local-first',rating:8},
    {url:'https://fixture.invalid/shared',localReferenceId:'local-second',rating:8}
  ]};
  const h = appFixture('test', {realApp:true,realTransport:true,realPlayback:true,port:0,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:() => ({collections,persistedState:{}}),googleIdentityReader:() => [],
    manualStoreAdapter:{...manualStore,openPrivateManualFeedStore:() => store}});
  const app = h.exports.createApplication();
  t.after(async () => { await app.stopServer(); fs.rmSync(directory,{recursive:true,force:true}); });
  await new Promise(resolve => app.server.listen(0,resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/admin/manual-feeds/' + feed.id;
  const before = structuredClone({category:app.screensaverState.currentCategory,photos:app.screensaverState.photosList,
    active:app.screensaverState.activePhoto,members:store.read(feed.id).members});
  const preview = async () => { const response = await fetch(url); assert.equal(response.status,200); return response.json(); };
  let result = await preview();
  assert.equal(result.visibleCount,1); assert.deepEqual(result.exclusionReasons,{other:1});
  app.curatedCollections.A[0].rating = 1;
  result = await preview();
  assert.equal(result.visibleCount,1); assert.deepEqual(result.exclusionReasons,{rating:1});
  app.curatedCollections.A[0].rating = 8; app.curatedCollections.A[1].rating = 1;
  result = await preview();
  assert.equal(result.visibleCount,1); assert.deepEqual(result.exclusionReasons,{rating:1});
  assert.deepEqual({category:app.screensaverState.currentCategory,photos:app.screensaverState.photosList,
    active:app.screensaverState.activePhoto,members:store.read(feed.id).members},before);
});

test('real app dispatcher plays an enabled manual feed and clears it when disabled during source loss', async t => {
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-real-dispatch-'));
  const url='/api/google-photos/media/fixture?w=2560', url2='/api/google-photos/media/fixture-two?w=2560';let unavailable=false;
  const rows=[{id:'fixture',url,title:'Fixture',rating:8},{id:'fixture-two',url:url2,title:'Second',rating:6}];
  const initialState={currentCategory:'A',photosList:[],activePhoto:null,widgets:{},poolPolicies:{},searchKeywords:{},
    feedConfigs:{},excludedKeywords:[],hasUseApiToken:false};
  const h=appFixture('test',{realApp:true,realTransport:true,realPlayback:true,realDispatcher:true,port:0,initialState,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    googleIdentityReader:()=>{if(unavailable) throw new Error('private');return rows;}});
  const app=h.exports.createApplication();
  const {createRequire}=require('node:module'), routeFile=path.join(__dirname,'routes.js'), nativeRequire=createRequire(routeFile), routeModule={exports:{}};
  compileFunction(fs.readFileSync(routeFile,'utf8'),['module','require'],{filename:routeFile})(
    routeModule,name=>name==='./services/googlePhotos.js'?{getCachedMediaItems:()=>[]}
      :name==='./services/weather.js'?{}:nativeRequire(name));
  routeModule.exports(h.captured.routes);
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port, base=origin+'/api/admin/manual-feeds';
  const write=async(method,suffix,body)=>{
    const send=(url,value)=>fetch(base+url,{method,headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(value)});
    if(method==='POST' && suffix==='') body={...body,expected:(await (await send('/preview',body)).json()).revision};
    return send(suffix,body);
  };
  let response=await write('POST','',{requestId:randomUUID(),name:'Fixture set',members:[{source:'google',id:'fixture'},{source:'google',id:'fixture-two'}]});
  assert.equal(response.status,201);const {id}=await response.json(),category='manual:'+id;
  const playbackBefore=structuredClone({category:app.screensaverState.currentCategory,active:app.screensaverState.activePhoto,photos:app.screensaverState.photosList});
  const effectsBefore=h.effects.length, sourceBeforePreview=structuredClone(rows);
  response=await fetch(base+'/'+id);let preview=await response.json();
  assert.equal(response.status,200);assert.equal(preview.playbackEnabled,false);assert.equal(preview.visibleCount,2);assert.deepEqual(preview.exclusionReasons,{});
  const hour=new Date().getHours(), time=value=>String(value%24).padStart(2,'0')+':00';
  rows[0].timeRanges=[{start:time(hour+4),end:time(hour+5)}];
  response=await fetch(base+'/'+id);preview=await response.json();
  assert.equal(preview.visibleCount,2);assert.equal(preview.scheduledCount,1);
  delete rows[0].timeRanges;
  rows[0].rating=1;rows[1].title='Excluded fixture';app.screensaverState.excludedKeywords=['Excluded'];
  response=await fetch(base+'/'+id);preview=await response.json();assert.equal(preview.visibleCount,0);
  assert.deepEqual(preview.exclusionReasons,{rating:1,keyword:1});
  rows[0].rating=8;rows[1].title='Second';app.screensaverState.excludedKeywords=[];
  app.curatedCollections.A.push({url:rows[0].url,source:'unsplash',plus:true});
  response=await fetch(base+'/'+id);preview=await response.json();assert.equal(preview.visibleCount,1);
  assert.deepEqual(preview.exclusionReasons,{other:1});app.curatedCollections.A.pop();
  unavailable=true;response=await fetch(base+'/'+id);preview=await response.json();assert.equal(preview.visibleCount,null);assert.equal(preview.exclusionReasons,null);
  unavailable=false;
  assert.deepEqual(rows,sourceBeforePreview);assert.equal(h.effects.length,effectsBefore);
  assert.deepEqual({category:app.screensaverState.currentCategory,active:app.screensaverState.activePhoto,photos:app.screensaverState.photosList},playbackBefore);
  response=await fetch(base+'/'+id+'/playback');const control=await response.json();
  response=await write('PATCH','/'+id+'/playback',{enabled:true,expectedRevision:control.revision});
  assert.equal(response.status,200);const enabled=await response.json();
  const choose=body=>fetch(origin+'/api/state/categories',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const initial=app.screensaverState.currentCategory;
  response=await choose({categories:[category],expectedCategories:null});assert.equal(response.status,400);
  response=await choose({categories:[category],expectedCategories:['Google Photos']});assert.equal(response.status,409);
  assert.equal(app.screensaverState.currentCategory,initial);
  const choices=[[category],['A',category]];
  const raced=await Promise.all(choices.map(categories=>choose({categories,expectedCategories:['A']})));
  assert.deepEqual(raced.map(item=>item.status).sort(),[200,409]);
  assert.equal(app.screensaverState.currentCategory,choices[raced.findIndex(item=>item.status===200)].join(','));
  await h.captured.actualDispatcher.dispatchCommand({type:'select-categories',payload:{categories:['A']}},{rng:()=>0});
  response=await choose({categories:[category],expectedCategories:choices[raced.findIndex(item=>item.status===200)]});
  assert.equal(response.status,409);assert.equal(app.screensaverState.currentCategory,'A');
  await h.captured.actualDispatcher.dispatchCommand({type:'select-categories',payload:{categories:[category]}},{rng:()=>0});
  assert.equal(app.screensaverState.currentCategory,category);
  const active=rows.find(row=>row.url===app.screensaverState.activePhoto?.url);
  assert.ok(active);const remaining=rows.find(row=>row.id!==active.id), sourceBefore=structuredClone(rows);
  response=await write('POST','/'+id+'/members/remove',{members:[{source:'google',id:active.id}],expectedRevision:enabled.revision});
  assert.equal(response.status,200);const removed=await response.json();assert.equal(removed.total,1);
  enabled.revision=removed.revision;
  assert.equal(app.screensaverState.currentCategory,category);
  assert.deepEqual(app.screensaverState.photosList.map(photo=>photo.url),[remaining.url]);
  assert.equal(app.screensaverState.activePhoto.url,remaining.url);
  assert.deepEqual(rows,sourceBefore,'removing a reference must not alter source rows');
  unavailable=true;
  response=await write('PATCH','/'+id+'/playback',{enabled:true,expectedRevision:enabled.revision});
  assert.equal(response.status,200);assert.deepEqual(app.screensaverState.photosList,[]);
  assert.equal(app.screensaverState.activePhoto,null);
  unavailable=false;
  response=await write('PATCH','/'+id+'/playback',{enabled:true,expectedRevision:enabled.revision});
  assert.equal(response.status,200);assert.equal(app.screensaverState.activePhoto.url,remaining.url);
  unavailable=true;
  response=await write('PATCH','/'+id+'/playback',{enabled:false,expectedRevision:enabled.revision});
  assert.equal(response.status,200);
  assert.equal(app.screensaverState.currentCategory,category);
  assert.deepEqual(app.screensaverState.photosList,[]);assert.equal(app.screensaverState.activePhoto,null);
  assert.deepEqual(Object.keys(app.curatedCollections),['A']);
});


test('manual reference order drives real next/previous playback without changing source rows', async t => {
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-order-'));
  const rows=['first','second','third'].map(id=>({id,url:`/api/google-photos/media/${id}?w=2560`,title:id,rating:8}));
  const original=structuredClone(rows),initialState={currentCategory:'A',photosList:[],activePhoto:null,widgets:{},poolPolicies:{},searchKeywords:{},
    feedConfigs:{},excludedKeywords:[],hasUseApiToken:false};
  const h=appFixture('test',{realApp:true,realTransport:true,realPlayback:true,realDispatcher:true,port:0,initialState,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},googleIdentityReader:()=>rows});
  const app=h.exports.createApplication();
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port,base=origin+'/api/admin/manual-feeds';
  const write=async(method,suffix,body)=>{
    const send=(url,value)=>fetch(base+url,{method,headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(value)});
    if(method==='POST' && suffix==='') body={...body,expected:(await (await send('/preview',body)).json()).revision};
    return send(suffix,body);
  };
  let response=await write('POST','',{requestId:randomUUID(),name:'Ordered fixture',members:rows.map(row=>({source:'google',id:row.id}))});
  assert.equal(response.status,201);const {id}=await response.json(),category='manual:'+id;
  response=await fetch(base+'/'+id+'/playback');const initial=await response.json();
  response=await write('PATCH','/'+id+'/playback',{enabled:true,expectedRevision:initial.revision});assert.equal(response.status,200);
  const enabled=await response.json();
  await h.captured.actualDispatcher.dispatchCommand({type:'select-categories',payload:{categories:[category]}});
  assert.deepEqual(app.screensaverState.photosList.map(photo=>photo.url),rows.map(row=>row.url));
  response=await write('POST','/'+id+'/members/move',{member:{source:'google',id:'third'},position:1,expectedRevision:enabled.revision});
  assert.equal(response.status,200);const moved=await response.json();assert.equal(moved.from,3);
  const ordered=[rows[2].url,rows[0].url,rows[1].url];
  assert.deepEqual(app.screensaverState.photosList.map(photo=>photo.url),ordered);
  response=await write('POST','/'+id+'/members/remove',{members:[{source:'google',id:'first'}],expectedRevision:moved.revision});
  assert.equal(response.status,200);const removed=await response.json();
  assert.deepEqual(app.screensaverState.photosList.map(photo=>photo.url),[rows[2].url,rows[1].url]);
  response=await write('POST','/'+id+'/members/restore',{entries:[{member:{source:'google',id:'first'},position:2}],expectedRevision:removed.revision});
  assert.equal(response.status,200);assert.deepEqual(app.screensaverState.photosList.map(photo=>photo.url),ordered);
  const start=app.screensaverState.activePhoto.url,index=ordered.indexOf(start);assert.notEqual(index,-1);
  for(let step=1;step<=3;step++) {
    await h.captured.actualDispatcher.dispatchCommand({type:'advance-photo',payload:{direction:'next',strategy:'sequence'}});
    assert.equal(app.screensaverState.activePhoto.url,ordered[(index+step)%ordered.length]);
  }
  await h.captured.actualDispatcher.dispatchCommand({type:'advance-photo',payload:{direction:'prev',strategy:'sequence'}});
  assert.equal(app.screensaverState.activePhoto.url,ordered[(index+ordered.length-1)%ordered.length]);
  assert.deepEqual(rows,original);
});

test('category save failure reports uncertainty after memory changed without exposing I/O details', async () => {
  const state = { currentCategory:'A', searchKeywords:{A:[]} }, errors = [];
  let fail = true, writes = 0;
  const h = appFixture('production', {
    initialState: state,
    manualDispatch: async command => {
      state.currentCategory = command.payload.categories.join(',');
      return { snapshot: { playback: { selectedCategories: [...command.payload.categories] } } };
    },
    activeCategoryWriter: () => { writes++; if (fail) throw new Error('PRIVATE-DISK-DETAIL'); },
    consoleSink: { ...quiet, error: (...args) => errors.push(args) }
  });
  h.exports.createApplication();
  const command = { type:'select-categories', payload:{ categories:['B'] } };
  await assert.rejects(h.captured.routes.dispatchCommand(command), error =>
    /may have changed/.test(error.message) && /not confirmed/.test(error.message) && !error.message.includes('PRIVATE-DISK-DETAIL'));
  assert.equal(state.currentCategory, 'B');
  assert.equal(writes, 1);
  assert.equal(errors.length, 1);
  fail = false;
  await h.captured.routes.dispatchCommand(command);
  assert.equal(writes, 2);
});


test('late direct recrawl after stop rejects without publishing its result', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const h = appFixture('production', { recrawlModule: require('./jobs/recrawl.js'), crawlFn: () => pending });
  const app = h.exports.createApplication();
  app.startServer();
  const before = structuredClone(app.curatedCollections);
  const run = h.captured.domain.runCrawler({ categories: ['A'] });
  const rejected = assert.rejects(run, /Recrawl stopped before completion/);
  await app.stopServer();
  const effects = h.effects.length;
  finish({ updatedCollections: { A: [{ url: 'synthetic-fresh' }] }, updatedAny: true });
  await rejected;
  assert.deepEqual(app.curatedCollections, before);
  assert.equal(h.effects.length, effects, 'no persistence, feed refresh or state broadcast after stop');
  await assert.rejects(h.captured.domain.runCrawler({ categories: ['A'] }), /Recrawl stopped before completion/);
});

test('late recrawl job fails rather than publishing after the app stops', async () => {
  let finish, service;
  const pending = new Promise(resolve => { finish = resolve; });
  const recrawl = require('./jobs/recrawl.js');
  const h = appFixture('production', { crawlFn: () => pending, recrawlModule: { ...recrawl,
    createRecrawlJobService: options => (service = recrawl.createRecrawlJobService(options)) } });
  const app = h.exports.createApplication();
  app.startServer();
  const before = structuredClone(app.curatedCollections);
  await service.submit({ categories: ['A'] });
  await app.stopServer();
  finish({ updatedCollections: { A: [{ url: 'synthetic-fresh' }] }, updatedAny: true });
  await service.waitForIdle();
  assert.equal(service.getLatestJob().status, 'failed');
  assert.deepEqual(app.curatedCollections, before);
  assert.equal(h.effects.some(effect => effect[0] === 'persist'), false);
  assert.equal(h.effects.some(effect => effect[0] === 'refresh'), false);
});

for (const changed of [true, false]) {
  test(`daily refresh ${changed ? 'update' : 'no-update'} rejects a late result after stop`, async () => {
    let finish, daily, calls = 0;
    const pending = new Promise(resolve => { finish = resolve; }), effects = [];
    const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
    const h = appFixture('production', { environmentRefreshFactory: options => (
      daily = createEnvironmentRefreshRuntime({ ...options,
        fsImpl: { existsSync: () => false }, now: () => 123456, log: quiet,
        crawlCollections: () => { calls++; return pending; },
        activeFeedRuntime: { refreshActiveFeed: () => effects.push('refresh') },
        broadcastStateSync: () => effects.push('broadcast'),
        triggerImageAnalysisBackground: async () => { effects.push('analysis'); }
      })
    ) });
    const app = h.exports.createApplication(); app.startServer();
    const before = structuredClone(app.curatedCollections);
    const run = daily.updateFeedsDaily();
    const rejected = assert.rejects(run, /Daily feed refresh stopped before completion/);
    await app.stopServer();
    finish({ updatedCollections: { A: [{ url: 'synthetic-fresh' }] }, updatedAny: changed });
    await rejected;
    assert.deepEqual(app.curatedCollections, before);
    assert.equal(h.effects.some(effect => effect[0] === 'persist'), false);
    assert.deepEqual(effects, []);
    await assert.rejects(daily.updateFeedsDaily(), /Daily feed refresh stopped before completion/);
    assert.equal(calls, 1, 'a stopped lifetime cannot start a new crawl');
  });
}


test('actual app drops vision results after shutdown without saving partial work', async () => {
  const { createEnvironmentRefreshRuntime } = require('./runtime/environmentRefresh.js');
  let entered, release, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const h = appFixture('production', { visionRestriction: false, environmentRefreshFactory: createEnvironmentRefreshRuntime,
    visionAnalyze: async () => { calls++; if (calls === 2) { entered(); await held; } return tags; } });
  const app = h.exports.createApplication(), collection = h.captured.daily.collections.A;
  collection.push({ url: 'fixture-second', title: 'Fixture second' });
  const pending = app.triggerImageAnalysisBackground();
  await started;
  assert.equal(collection[0].isRain, true, 'first completed result was applied before shutdown');
  await app.stopServer();
  const before = h.effects.length;
  release();
  await assert.rejects(pending, /stopped/i);
  assert.equal(collection[1].isRain, undefined, 'late result is not applied');
  assert.equal(h.effects.length, before, 'late result causes no persistence, refresh or state emission');
  await assert.rejects(app.triggerImageAnalysisBackground(), /stopped/i);
  assert.equal(calls, 2, 'stopped app does not start provider work');
});


test('opt-in writer admission precedes config and snapshot loading', () => {
  const failure = new Error('fixture owner busy'); let loads = 0;
  const h = appFixture('production', { extraEnv: { LUMINA_WRITER_LOCK_FILE: '/fixture/lock' },
    writerOwner: path => { assert.equal(path, '/fixture/lock'); throw failure; },
    snapshotLoader: () => { loads++; throw new Error('must not load'); } });
  assert.throws(() => h.exports.createApplication(), error => error === failure);
  assert.equal(loads, 0);
  assert.deepEqual(h.imports, ['./config/env.js', './runtime/writerOwnership.js']);
});

test('isolated app holder fences a second app through shutdown', { skip: !process.env.LUMINA_OWNER_CHILD_LOCK }, async () => {
  const { spawnSync } = require('node:child_process');
  const lock = process.env.LUMINA_OWNER_CHILD_LOCK, manualDir = path.join(path.dirname(lock), 'manual');
  fs.mkdirSync(manualDir, { mode: 0o700 });
  const owner = require('./runtime/writerOwnership.js').acquireWriterOwnership;
  let reads = 0;
  const fixture = () => appFixture('production', { realTransport: true, realApp: true, port: 0,
    extraEnv: { LUMINA_WRITER_LOCK_FILE: lock, LUMINA_MANUAL_FEEDS_DIR: manualDir }, writerOwner: owner,
    snapshotLoader: () => { reads++; return { collections: { A: photos(1) }, persistedState: {} }; } });
  const app = fixture().exports.createApplication();
  assert.equal(reads, 1);
  await new Promise(resolve => app.server.listen(0, resolve));
  const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/admin/manual-feeds');
  assert.equal(response.status, 200);
  assert.equal(fs.existsSync(path.join(manualDir, 'manual-feeds.sqlite3')), false,
    'reading an absent feed catalog must not create a database');
  assert.throws(() => fixture().exports.createApplication(), /ownership unavailable/);
  assert.equal(reads, 1, 'second app must fail before reading its snapshot');
  const unguarded = appFixture('production', { snapshotLoader: () => {
    reads++; return { collections: { A: photos(1) }, persistedState: {} };
  } }).exports.createApplication();
  assert.equal(reads, 2, 'an app without either setting still bypasses this advisory lock');
  await unguarded.stopServer();
  await app.stopServer();
  assert.equal(spawnSync('/usr/bin/flock', ['--nonblock', lock, 'true']).status, 1,
    'stopServer cannot release a lock while asynchronous work may remain');
});

test('real opt-in app construction retains the shared lock until process exit', t => {
  const os = require('node:os'), { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-app-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'owner.lock');
  const environment = { ...process.env }; delete environment.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ['--test', '--test-name-pattern', '^isolated app holder fences', __filename], {
    env: { ...environment, LUMINA_OWNER_CHILD_LOCK: lock }, encoding: 'utf8', timeout: 15000
  });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /pass 1/);
  assert.equal(spawnSync('/usr/bin/flock', ['--nonblock', lock, 'true']).status, 0, 'process exit releases ownership');
});


test('direct app construction applies dotenv writer admission before snapshot loading', () => {
  const failure = new Error('fixture lock occupied'); let reads = 0;
  const h = appFixture('production', { envOnConfigImport: { LUMINA_WRITER_LOCK_FILE: '/fixture/from-env' },
    writerOwner: lock => { assert.equal(lock, '/fixture/from-env'); throw failure; },
    snapshotLoader: () => { reads++; throw new Error('snapshot must remain unread'); } });
  assert.throws(() => h.exports.createApplication(), error => error === failure);
  assert.equal(reads, 0);
  assert.deepEqual(h.imports, ['./config/env.js', './runtime/writerOwnership.js']);
});

// This mock injects defaults; the separate real-dotenv cases model a declared project owner.
test('inherited lock setting takes precedence over a dotenv setting', () => {
  const failure = new Error('fixture lock occupied');
  const h = appFixture('production', { extraEnv: { LUMINA_WRITER_LOCK_FILE: '/fixture/inherited' },
    envOnConfigImport: { LUMINA_WRITER_LOCK_FILE: '/fixture/from-env' },
    writerOwner: lock => { assert.equal(lock, '/fixture/inherited'); throw failure; } });
  assert.throws(() => h.exports.createApplication(), error => error === failure);
  assert.deepEqual(h.imports, ['./config/env.js', './runtime/writerOwnership.js']);
});


test('direct app admission observes the real dotenv parser with a private fixture file', t => {
  const os = require('node:os'), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-dotenv-owner-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dotenvFile = path.join(directory, '.env'), lock = path.join(directory, 'writer.lock');
  fs.writeFileSync(dotenvFile, `LUMINA_WRITER_LOCK_FILE=${lock}\n`, { mode: 0o600 });
  const failure = new Error('fixture lock occupied'); let reads = 0;
  const h = appFixture('production', { dotenvFile,
    writerOwner: input => { assert.equal(input, lock); throw failure; },
    snapshotLoader: () => { reads++; throw new Error('snapshot must remain unread'); } });
  assert.throws(() => h.exports.createApplication(), error => error === failure);
  assert.equal(reads, 0);
  assert.deepEqual(h.imports, ['./config/env.js', './runtime/writerOwnership.js']);
});

test('configured manual feeds refuse startup without a shared writer lock', () => {
  for (const lock of [undefined, '']) {
    let loads = 0, admissions = 0;
    const extraEnv = { LUMINA_MANUAL_FEEDS_DIR: '/fixture/manual' };
    if (lock !== undefined) extraEnv.LUMINA_WRITER_LOCK_FILE = lock;
    const h = appFixture('production', { extraEnv,
      writerOwner: () => { admissions++; },
      snapshotLoader: () => { loads++; throw new Error('snapshot must not load'); } });
    assert.throws(() => h.exports.createApplication(), /manual feeds require.*writer lock/i);
    assert.equal(loads, 0); assert.equal(admissions, 0);
    assert.deepEqual(h.imports, ['./config/env.js']);
  }
});


test('manual-feed configuration from dotenv still requires a lock before any snapshot', () => {
  let reads = 0;
  const h = appFixture('production', { envOnConfigImport: { LUMINA_MANUAL_FEEDS_DIR: '/fixture/manual' },
    snapshotLoader: () => { reads++; throw new Error('snapshot must not load'); } });
  assert.throws(() => h.exports.createApplication(), /manual feeds require.*writer lock/i);
  assert.equal(reads, 0); assert.deepEqual(h.imports, ['./config/env.js']);
});

test('manual-feed configuration requires successful lock admission before any snapshot', () => {
  const busy = new Error('fixture writer busy'); let reads = 0;
  const h = appFixture('production', { extraEnv: { LUMINA_MANUAL_FEEDS_DIR: '/fixture/manual', LUMINA_WRITER_LOCK_FILE: '/fixture/owner.lock' },
    writerOwner: lock => { assert.equal(lock, '/fixture/owner.lock'); throw busy; },
    snapshotLoader: () => { reads++; throw new Error('snapshot must not load'); } });
  assert.throws(() => h.exports.createApplication(), error => error === busy);
  assert.equal(reads, 0); assert.deepEqual(h.imports, ['./config/env.js', './runtime/writerOwnership.js']);
});

test('Gallery browses a disabled manual feed through the real application owner and route', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto');
  const { createRequire } = require('node:module');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-gallery-'));
  const rows = [
    {id:'g1',url:'/api/google-photos/media/g1?w=2560',title:'One',rating:8,privateNote:'secret'},
    {id:'g2',url:'/api/google-photos/media/g2?w=2560',title:'Two',rating:6}
  ];
  let observed = rows;
  const dispatches = [];
  const h = appFixture('test', {realTransport:true,realApp:true,port:0,realPlayback:true,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    googleIdentityReader:()=>observed,googleCacheInspector:id=>id==='g1'?'nonempty':'missing',manualDispatch:command=>dispatches.push(command)});
  const app = h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const routeFile=path.join(__dirname,'routes.js'),nativeRequire=createRequire(routeFile),routeModule={exports:{}};
  compileFunction(fs.readFileSync(routeFile,'utf8'),['module','require'],{filename:routeFile})(routeModule,
    name=>name==='./services/googlePhotos.js' ? {getCachedMediaItems:()=>[]} : name==='./services/weather.js' ? {} : nativeRequire(name));
  routeModule.exports({...h.captured.routes,app:app.app});
  const dbPath=path.join(directory,'manual-feeds.sqlite3');
  assert.equal(fs.existsSync(dbPath),false);
  const coldCache=await fetch(origin+'/api/admin/manual-feeds/1d850243-3496-41ed-872b-33845b0980e2/cache');
  assert.equal(coldCache.status,503);
  assert.equal(fs.existsSync(dbPath),false,'cache observation must not initialize an absent store');
  const input={requestId:randomUUID(),name:'Saved set',members:[{source:'google',id:'g2'},{source:'google',id:'g1'}]};
  const headers={Origin:origin,'Content-Type':'application/json'};
  const preview=await fetch(origin+'/api/admin/manual-feeds/preview',{method:'POST',headers,body:JSON.stringify(input)});
  const {revision}=await preview.json();
  const create=await fetch(origin+'/api/admin/manual-feeds',{method:'POST',headers,body:JSON.stringify({...input,expected:revision})});
  assert.equal(create.status,201);
  const feed=await create.json(), scope='manual:'+feed.id;
  const cache=await fetch(origin+'/api/admin/manual-feeds/'+feed.id+'/cache');
  assert.equal(cache.status,200);
  assert.deepEqual(await cache.json(),{capability:'manual-feed-cache-v1',id:feed.id,total:2,nonempty:1,missing:1,unavailable:0,localNotChecked:0});
  assert.equal(feed.playbackEnabled,false);
  const read=()=>fetch(origin+'/api/admin/permanent-gallery?scope='+encodeURIComponent(scope));
  let response=await read(), body=await response.json();
  assert.equal(response.status,200); assert.equal(body.status,'available');
  assert.deepEqual(body.photos.map(photo=>photo.title),['Two','One']);
  assert(!JSON.stringify(body).includes('secret'));
  assert.deepEqual(dispatches,[]);
  observed=[...rows,rows[0]];
  response=await read(); body=await response.json();
  assert.equal(body.status,'unavailable'); assert.deepEqual(body.photos,[]);
  observed=rows;
  const control=await (await fetch(origin+'/api/admin/manual-feeds/'+feed.id+'/playback')).json();
  const deleted=await fetch(origin+'/api/admin/manual-feeds/'+feed.id,{method:'DELETE',
    headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:control.revision})});
  assert.equal(deleted.status,200);
  response=await read(); body=await response.json();
  assert.equal(body.status,'unavailable'); assert.deepEqual(body.photos,[]);
  assert.deepEqual(dispatches,[]);
});

test('environment history exports only through the current route', async () => {
  const filename=path.join(__dirname,'routes.js'),module={exports:{}},nativeRequire=require('node:module').createRequire(filename);
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js'?{}:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')(), calls=[];
  module.exports({app,state:{},collections:{},getWeatherData:()=>null,setWeatherData:()=>assert.fail(),
    getEnvironmentHistory:async query=>{calls.push(['json',query.limit]);return [{value:24}];},
    exportEnvironmentHistory:async query=>{calls.push(['csv',query.limit]);return 'value\n24\n';}});
  const server=app.listen(0,'127.0.0.1');
  try {
    await new Promise(resolve=>server.once('listening',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    const json=await fetch(origin+'/api/environment/history/export?limit=2');
    assert.equal(json.status,200);assert.deepEqual(await json.json(),{readings:[{value:24}]});
    const csv=await fetch(origin+'/api/environment/history/export?format=csv&limit=2');
    assert.equal(csv.status,200);assert.match(csv.headers.get('content-type'),/^text\/csv/);assert.equal(await csv.text(),'value\n24\n');
    assert.equal((await fetch(origin+'/api/environment/export?format=csv')).status,404);
    assert.deepEqual(calls,[['json','2'],['csv','2']]);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('app local retention rechecks a feed created during a held crawl and protects it on retry',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const {crawlAllCollections}=require('./services/crawler.js'),{executeRecrawlPass}=require('./jobs/recrawl.js');
  const codec=require('./config/collectionsCodec.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-retention-crawl-app-'));
  const id=randomUUID(),collections={A:[{url:'https://example.test/old.jpg',category:'A',localReferenceId:id,rating:8,loved:false,addedAt:'2026-11-01T00:00:00.000Z'}]};
  const sourcePath=path.join(directory,'collections-fixture.json');fs.writeFileSync(sourcePath,JSON.stringify({feeds:collections}));
  const policy={A:{retentionDays:1,maxPhotos:12}},config={A:{reddit:{enabled:true,subreddits:['fixture']}}};
  let finish,started,held=true,saved,persisted=0,sequence=0,failAfterWrite=false;
  const pending=new Promise(resolve=>{finish=resolve;}),fetching=new Promise(resolve=>{started=resolve;});
  const response=()=>({ok:true,status:200,json:async()=>({data:{children:[{data:{title:'Fixture',url:`https://example.test/new-${++sequence}.jpg`}}]}})});
  const h=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:()=>({collections,persistedState:{widgets:{},feedConfigs:config,searchKeywords:{},poolPolicies:policy,excludedKeywords:[]}}),
    curationCodec:{isValidLocalReferenceTree:codec.isValidLocalReferenceTree,isSafeCrawlSnapshot:codec.isSafeCrawlSnapshot,occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds,
      readPhotoCuration:()=>{const raw=fs.readFileSync(sourcePath);return {raw,snapshot:JSON.parse(raw)};}},
    collectionWriter:rows=>{persisted++;saved=structuredClone(rows);fs.writeFileSync(sourcePath,JSON.stringify({feeds:rows}));
      if(failAfterWrite)throw new Error('fixture lost acknowledgement');},
    crawlFn:(rows,configs,keywords,excluded,policies,_clock,options)=>crawlAllCollections(rows,configs,keywords,excluded,policies,
      ()=>new Date('2026-12-04T00:00:00Z'),{...options,requestTimeoutMs:5000,fetchImpl:()=>held?(started(),pending):Promise.resolve(response())})});
  const app=h.exports.createApplication();let store;
  t.after(async()=>{store?.close();await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  const opts={...h.captured.recrawl,categories:['A'],buildActiveFeed:(_cats,rows)=>rows.A,triggerImageAnalysisBackground:async()=>{}};
  const before=structuredClone(collections),run=executeRecrawlPass(opts),rejected=assert.rejects(run,/crawl was not saved/);
  await fetching;store=openPrivateManualFeedStore(directory);
  store.create({requestId:randomUUID(),name:'Fixture feed',members:[{source:'local',id}]},()=>true);
  finish(response());await rejected;
  assert.deepEqual(collections,before,'guard refuses before changing the in-memory source');assert.equal(persisted,0);
  held=false;
  const original=fs.readFileSync(sourcePath,'utf8'),newer=JSON.parse(original);newer.feeds.A[0].rating=9;
  fs.writeFileSync(sourcePath,JSON.stringify(newer));const changed=fs.readFileSync(sourcePath,'utf8');
  await assert.rejects(executeRecrawlPass(opts),/crawl was not saved/);
  assert.equal(fs.readFileSync(sourcePath,'utf8'),changed,'a newer disk edit is not overwritten');assert.equal(persisted,0);
  const ambiguous=original.replace('"localReferenceId":','"localReferenceId":"hidden","localReferenceId":');
  assert.notEqual(ambiguous,original);fs.writeFileSync(sourcePath,ambiguous);
  await assert.rejects(executeRecrawlPass(opts),/crawl was not saved/);
  assert.equal(fs.readFileSync(sourcePath,'utf8'),ambiguous,'ambiguous raw identity is not normalized away');assert.equal(persisted,0);
  const ambiguousRating=original.replace('"rating":8','"rating":7,"rating":8');
  assert.notEqual(ambiguousRating,original);fs.writeFileSync(sourcePath,ambiguousRating);
  await assert.rejects(executeRecrawlPass(opts),/crawl was not saved/);
  assert.equal(fs.readFileSync(sourcePath,'utf8'),ambiguousRating,'ambiguous row fields are not normalized away');assert.equal(persisted,0);
  const invalidDate=JSON.parse(original);invalidDate.feeds.A[0].addedAt='not-a-date';
  fs.writeFileSync(sourcePath,JSON.stringify(invalidDate));delete collections.A[0].addedAt;
  const invalidBytes=fs.readFileSync(sourcePath,'utf8');
  await assert.rejects(executeRecrawlPass(opts),/crawl was not saved/);
  assert.equal(fs.readFileSync(sourcePath,'utf8'),invalidBytes,'a normalized-away disk date remains unchanged');assert.equal(persisted,0);
  collections.A[0].addedAt='2026-11-01T00:00:00.000Z';fs.writeFileSync(sourcePath,original);
  const duplicateOutput={A:[...collections.A,{url:collections.A[0].url}]};
  assert.throws(()=>h.captured.recrawl.withCrawlPublication(collections,duplicateOutput,()=>assert.fail('no duplicate publication')),/crawl was not saved/);
  assert.equal(persisted,0);assert.equal(fs.readFileSync(sourcePath,'utf8'),original);
  const twoPools={...collections,B:[{url:'https://example.test/other.jpg',category:'B',rating:6}]};
  const twoPoolBytes=JSON.stringify({feeds:twoPools});fs.writeFileSync(sourcePath,twoPoolBytes);
  let safePublication=0;
  h.captured.recrawl.withCrawlPublication(twoPools,{B:twoPools.B},()=>{safePublication++;});
  assert.equal(safePublication,1,'an unrelated pool remains writable');
  const alias={B:[...twoPools.B,{url:'https://example.test/alias.jpg',category:'B',localReferenceId:id}]};
  const beforeAlias=structuredClone(twoPools);let aliasPublication=0;
  assert.throws(()=>h.captured.recrawl.withCrawlPublication(twoPools,alias,()=>{aliasPublication++;}),/crawl was not saved/);
  assert.equal(aliasPublication,0,'an alias cannot reach the writer');
  assert.deepEqual(twoPools,beforeAlias);assert.equal(fs.readFileSync(sourcePath,'utf8'),twoPoolBytes);
  fs.writeFileSync(sourcePath,original);
  const categorySource=JSON.parse(original);categorySource.feeds.A[0].category='Legacy';
  fs.writeFileSync(sourcePath,JSON.stringify(categorySource));collections.A[0].category='Legacy';
  const categoryBefore=structuredClone(collections),categoryBytes=fs.readFileSync(sourcePath,'utf8');
  let untouchedCheck=0;
  h.captured.recrawl.withCrawlPublication(collections,{A:collections.A},()=>{untouchedCheck++;});
  assert.equal(untouchedCheck,1,'the unchanged row is safe before category tagging');
  await assert.rejects(executeRecrawlPass(opts),/crawl was not saved/);
  const {createEnvironmentRefreshRuntime}=require('./runtime/environmentRefresh.js');
  const daily=createEnvironmentRefreshRuntime({...h.captured.daily,isActive:()=>true,fsImpl:{existsSync:()=>false},now:()=>123456,log:quiet,
    activeFeedRuntime:{refreshActiveFeed:()=>assert.fail('no refresh')},broadcastStateSync:()=>assert.fail('no broadcast'),
    triggerImageAnalysisBackground:async()=>assert.fail('no analysis')});
  await assert.rejects(daily.updateFeedsDaily(),/crawl was not saved/);
  assert.deepEqual(collections,categoryBefore,'both merge paths refuse to retag the referenced row before mutation');
  assert.equal(fs.readFileSync(sourcePath,'utf8'),categoryBytes);assert.equal(persisted,0);
  collections.A[0].category='A';fs.writeFileSync(sourcePath,original);
  const retry=await executeRecrawlPass(opts);
  assert.equal(retry.updatedAny,true);assert.equal(persisted,1);
  assert.equal(saved.A.find(row=>row.localReferenceId===id).rating,8);
  assert.equal(saved.A.find(row=>row.localReferenceId===id).loved,false);
  failAfterWrite=true;await assert.rejects(executeRecrawlPass(opts),/saving could not be confirmed/);
  assert.equal(persisted,2,'an uncertain save is not automatically replayed');
  assert.equal(JSON.parse(fs.readFileSync(sourcePath,'utf8')).feeds.A.find(row=>row.localReferenceId===id).rating,8);
  assert.deepEqual(store.list().feeds.map(feed=>feed.memberCount),[1]);
});


test('missing selected manual-feed store must stop synthetic retention before publication',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const {normalizeActiveCategories}=require('./config/activeCategories.js');
  const {crawlAllCollections}=require('./services/crawler.js'),{executeRecrawlPass}=require('./jobs/recrawl.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-missing-selected-feed-'));
  let app,setupStore;
  t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const id=randomUUID(),collections={A:[{url:'https://example.test/old.jpg',category:'A',
    localReferenceId:id,rating:8,loved:false,addedAt:'2026-11-01T00:00:00.000Z'}]};
  const file=path.join(directory,'manual-feeds.sqlite3'),retained=path.join(directory,'fixture-retained.sqlite3');
  const store=setupStore=openPrivateManualFeedStore(directory);
  const feed=store.create({requestId:randomUUID(),name:'Fixture',members:[{source:'local',id}]},()=>true);
  const control=store.readPlaybackControl(feed.id);store.setPlaybackControl(feed.id,true,control.revision,()=>true);
  store.close();fs.renameSync(file,retained);
  const sourcePath=path.join(directory,'collections-fixture.json'),original=JSON.stringify({feeds:collections});
  fs.writeFileSync(sourcePath,original);
  let published=0,saved;
  const category='manual:'+feed.id,policy={A:{retentionDays:1,maxPhotos:12}},config={A:{}};
  const activeCategoriesLoader=options=>normalizeActiveCategories({categories:[category]},options.availableCategories,options.fallbackCategory,options.retainUnavailable);
  const h=appFixture('production',{realPlayback:true,activeCategoriesLoader,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:()=>({collections,persistedState:{widgets:{},feedConfigs:config,searchKeywords:{},poolPolicies:policy,excludedKeywords:[]}}),
    collectionWriter:rows=>{published++;saved=structuredClone(rows);fs.writeFileSync(sourcePath,JSON.stringify({feeds:rows}));},
    crawlFn:(rows,configs,keywords,excluded,policies,_clock,options)=>crawlAllCollections(rows,configs,keywords,excluded,policies,
      ()=>new Date('2026-12-04T00:00:00Z'),{...options,fetchImpl:()=>assert.fail('no provider request')})});
  app=h.exports.createApplication();
  assert.equal(app.screensaverState.currentCategory,category);
  assert.equal(fs.existsSync(file),false);
  const before=structuredClone(collections),opts={...h.captured.recrawl,categories:['A'],
    buildActiveFeed:(_categories,rows)=>rows.A,triggerImageAnalysisBackground:async()=>{}};
  try { await assert.rejects(executeRecrawlPass(opts),/references could not be checked/); }
  finally {
    if (published) t.diagnostic('Synthetic baseline published '+published+' write(s); referenced row present: '+Boolean(saved?.A?.some(row=>row.localReferenceId===id)));
  }
  assert.equal(published,0);
  assert.deepEqual(collections,before);
  assert.equal(fs.readFileSync(sourcePath,'utf8'),original);
  assert.equal(fs.existsSync(file),false,'a missing store is not silently recreated');
  assert.ok(fs.existsSync(retained),'the displaced fixture store remains intact');
  app.screensaverState.currentCategory='A';
  assert.deepEqual(h.captured.routes.withManualReferenceInventory(value=>value),
    {status:'available',complete:true,localIds:[],googleIds:[]},'deselection removes the evidence, not the missing membership');
  assert.equal(fs.existsSync(file),false);
});


// An established store may be required without changing ordinary first use.
test('expected manual-feed store stops retention when an unselected store is absent',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const {crawlAllCollections}=require('./services/crawler.js'),{executeRecrawlPass}=require('./jobs/recrawl.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-expected-store-retention-'));
  let app,setupStore;
  t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const id=randomUUID(),collections={A:[{url:'https://example.test/old.jpg',category:'A',
    localReferenceId:id,rating:8,loved:false,addedAt:'2026-11-01T00:00:00.000Z'}]};
  const file=path.join(directory,'manual-feeds.sqlite3'),retained=path.join(directory,'fixture-retained.sqlite3');
  const store=setupStore=openPrivateManualFeedStore(directory);
  store.create({requestId:randomUUID(),name:'Fixture',members:[{source:'local',id}]},()=>true);
  store.close();setupStore=null;fs.renameSync(file,retained);
  const lock=path.join(directory,'owner.lock'),dotenvFile=path.join(directory,'.env');
  fs.writeFileSync(lock,'',{mode:0o600});
  fs.writeFileSync(dotenvFile,'LUMINA_MANUAL_FEEDS_DIR='+directory+'\nLUMINA_WRITER_LOCK_FILE='+lock+'\n');
  const sourcePath=path.join(directory,'collections-fixture.json'),original=JSON.stringify({feeds:collections});
  fs.writeFileSync(sourcePath,original);
  let published=0,crawls=0,admission;
  const h=appFixture('production',{dotenvFile,realPlayback:true,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_REQUIRE_MANUAL_OWNER:'1',LUMINA_EXPECT_MANUAL_STORE:'1'},
    writerOwner:(actual,options)=>{admission={actual,options};require('./runtime/writerOwnership.js').acquireWriterOwnership(actual,options);},
    snapshotLoader:()=>({collections,persistedState:{widgets:{},feedConfigs:{A:{}},searchKeywords:{},
      poolPolicies:{A:{retentionDays:1,maxPhotos:12}},excludedKeywords:[]}}),
    collectionWriter:rows=>{published++;fs.writeFileSync(sourcePath,JSON.stringify({feeds:rows}));},
    crawlFn:(rows,configs,keywords,excluded,policies,_clock,options)=>{
      crawls++;
      return crawlAllCollections(rows,configs,keywords,excluded,policies,
        ()=>new Date('2026-12-04T00:00:00Z'),{...options,fetchImpl:()=>assert.fail('no provider request')});
    }});
  app=h.exports.createApplication();
  assert.deepEqual(admission,{actual:lock,options:{existingOnly:true}});
  assert.equal(app.screensaverState.currentCategory,'A');
  assert.equal(app.screensaverState.photosList[0].localReferenceId,id,'local playback remains available');
  const before=structuredClone(collections),opts={...h.captured.recrawl,categories:['A'],
    buildActiveFeed:(_categories,rows)=>rows.A,triggerImageAnalysisBackground:async()=>{}};
  await assert.rejects(executeRecrawlPass(opts),/references could not be checked/);
  assert.equal(crawls,0,'missing inventory is refused before the crawler starts');
  assert.equal(published,0);
  assert.deepEqual(collections,before);
  assert.equal(fs.readFileSync(sourcePath,'utf8'),original);
  assert.equal(fs.existsSync(file),false,'retention must not create a replacement store');
  assert.ok(fs.existsSync(retained),'the displaced fixture store remains intact');
});

test('expected manual-feed store refuses feed operations until a coherent store returns',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-expected-store-http-'));
  let app,setupStore;
  t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const id=randomUUID(),file=path.join(directory,'manual-feeds.sqlite3'),retained=path.join(directory,'fixture-retained.sqlite3');
  const store=setupStore=openPrivateManualFeedStore(directory);
  const feed=store.create({requestId:randomUUID(),name:'Fixture',members:[{source:'local',id}]},()=>true);
  store.close();setupStore=null;fs.renameSync(file,retained);
  const lock=path.join(directory,'owner.lock'),dotenvFile=path.join(directory,'.env');
  fs.writeFileSync(lock,'',{mode:0o600});
  fs.writeFileSync(dotenvFile,'LUMINA_MANUAL_FEEDS_DIR='+directory+'\nLUMINA_WRITER_LOCK_FILE='+lock+'\n');
  const h=appFixture('production',{dotenvFile,realApp:true,realTransport:true,realPlayback:true,port:0,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_REQUIRE_MANUAL_OWNER:'1',LUMINA_EXPECT_MANUAL_STORE:'1'},
    writerOwner:(actual,options)=>require('./runtime/writerOwnership.js').acquireWriterOwnership(actual,options)});
  app=h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port,base=origin+'/api/admin/manual-feeds';
  const list=await fetch(base);
  assert.equal(list.status,503);
  assert.equal(list.headers.get('cache-control'),'no-store');
  assert.doesNotMatch(await list.text(),/lumina-expected-store-http|sqlite3/i);
  const create=await fetch(base,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({requestId:randomUUID(),name:'Other fixture',members:[{source:'local',id}],expected:'synthetic-preview'})});
  assert.equal(create.status,503);
  assert.equal(fs.existsSync(file),false,'a feed operation must not create a replacement store');
  assert.deepEqual(h.captured.routes.readManualGallery('permanent'),{scopes:[],photos:[],unavailable:true});
  fs.renameSync(retained,file);
  const restored=await fetch(base);
  assert.equal(restored.status,200,'an explicit later read may open the restored store');
  const result=await restored.json();
  assert.ok(result.feeds.some(item=>item.id===feed.id&&item.name==='Fixture'));
});

for (const [name,extraEnv] of [
  ['empty flag',{LUMINA_EXPECT_MANUAL_STORE:''}],
  ['zero flag',{LUMINA_EXPECT_MANUAL_STORE:'0'}],
  ['unknown flag',{LUMINA_EXPECT_MANUAL_STORE:'true'}],
  ['missing owner',{LUMINA_EXPECT_MANUAL_STORE:'1'}],
  ['missing lock',{LUMINA_EXPECT_MANUAL_STORE:'1',LUMINA_MANUAL_FEEDS_DIR:'/fixture/feeds'}],
  ['relative directory',{LUMINA_EXPECT_MANUAL_STORE:'1',LUMINA_MANUAL_FEEDS_DIR:'relative',LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}]
]) {
  test('expected manual-feed store rejects '+name+' before owner admission',()=>{
    let admissions=0,reads=0;
    const h=appFixture('production',{extraEnv,writerOwner:()=>{admissions++;},snapshotLoader:()=>{reads++;throw new Error('snapshot must not load');}});
    assert.throws(()=>h.exports.createApplication(),/manual-feed (?:owner requirement|store (?:expectation|settings))/i);
    assert.equal(admissions,0);assert.equal(reads,0);
  });
}

test('expected manual-feed store remains optional for strict-owner first use',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-optional-store-http-'));
  let app;
  t.after(async()=>{try {await app?.stopServer();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const lock=path.join(directory,'owner.lock'),dotenvFile=path.join(directory,'.env'),file=path.join(directory,'manual-feeds.sqlite3');
  fs.writeFileSync(lock,'',{mode:0o600});
  fs.writeFileSync(dotenvFile,'LUMINA_MANUAL_FEEDS_DIR='+directory+'\nLUMINA_WRITER_LOCK_FILE='+lock+'\n');
  const h=appFixture('production',{dotenvFile,realApp:true,realTransport:true,realPlayback:true,port:0,
    extraEnv:{LUMINA_REQUIRE_MANUAL_OWNER:'1'},
    writerOwner:(actual,options)=>require('./runtime/writerOwnership.js').acquireWriterOwnership(actual,options),
    googleIdentityReader:()=>[{id:'g1',url:'/api/google-photos/media/g1?w=2560',title:'Fixture'}],googleCacheInspector:()=> 'nonempty'});
  app=h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port,base=origin+'/api/admin/manual-feeds';
  assert.equal((await fetch(base)).status,200);
  assert.equal(fs.existsSync(file),false,'listing alone does not initialize a store');
  const input={requestId:randomUUID(),name:'Fixture',members:[{source:'google',id:'g1'}]};
  const preview=await fetch(base+'/preview',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(input)});
  assert.equal(preview.status,200);
  assert.equal(fs.existsSync(file),true,'ordinary first use remains available without the expectation');
});

for (const [name,value,inherited,invalid] of [
  ['rejects dotenv NUL','1\0tail',{},true],
  ['honors inherited precedence','1\0tail',{LUMINA_EXPECT_MANUAL_STORE:'1'},false],
  ['accepts a valid dotenv flag','1',{},false]
]) {
  test('expected manual-feed store '+name,t=>{
    const os=require('node:os'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-expected-store-dotenv-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const dotenvFile=path.join(dir,'.env');
    fs.writeFileSync(dotenvFile,'LUMINA_EXPECT_MANUAL_STORE="'+value+'"\n'+
      'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n');
    const result=nativeRequiredOwnerProbe(dotenvFile,inherited);
    assert.equal(result.error,undefined);assert.equal(result.signal,null);
    if (invalid) { assert.equal(result.status,1);assert.match(result.stderr,/invalid manual-feed store expectation/i); }
    else { assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'admitted'); }
  });
}

test('expected manual-feed store accepts inherited owner paths without strict-owner mode',()=>{
  const reached=new Error('snapshot reached');let admission;
  const h=appFixture('production',{extraEnv:{LUMINA_EXPECT_MANUAL_STORE:'1',
    LUMINA_MANUAL_FEEDS_DIR:'/fixture/feeds',LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    writerOwner:(lock,options)=>{admission={lock,options};},snapshotLoader:()=>{throw reached;}});
  assert.throws(()=>h.exports.createApplication(),error=>error===reached);
  assert.deepEqual(admission,{lock:'/fixture/owner.lock',options:undefined});
});

test('expected manual-feed store rechecks a displaced owner before publication',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-expected-store-recheck-'));
  let app,setupStore;
  t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const id=randomUUID(),file=path.join(directory,'manual-feeds.sqlite3'),retained=path.join(directory,'fixture-retained.sqlite3');
  const store=setupStore=openPrivateManualFeedStore(directory);
  store.create({requestId:randomUUID(),name:'Fixture',members:[{source:'local',id}]},()=>true);
  store.close();setupStore=null;
  const h=appFixture('production',{realPlayback:true,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_EXPECT_MANUAL_STORE:'1',LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  app=h.exports.createApplication();
  assert.equal(app.screensaverState.currentCategory,'A','the fixture has no selected manual feed');
  assert.equal(h.captured.routes.readManualGallery('permanent').scopes.length,1,'the feed read caches its owner');
  assert.deepEqual(h.captured.routes.withManualReferenceInventory(inventory=>inventory.localIds),[id]);
  const replacement=path.join(directory,'replacement');fs.mkdirSync(replacement,{mode:0o700});
  const replacementStore=openPrivateManualFeedStore(replacement);replacementStore.close();
  fs.renameSync(file,retained);
  fs.renameSync(path.join(replacement,'manual-feeds.sqlite3'),file);
  const fresh=openPrivateManualFeedStore(directory,{existingOnly:true});
  try { assert.deepEqual(fresh.list(),{feeds:[],complete:true},'a fresh owner would accept this valid replacement'); }
  finally { fresh.close(); }
  let writes=0;
  assert.throws(()=>h.captured.recrawl.withCrawlPublication({A:[]},{A:[]},()=>{writes++;}),/references could not be checked/);
  assert.equal(writes,0,'a cached displaced owner cannot admit publication against a replacement');
  const freshFixture=appFixture('production',{realPlayback:true,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_EXPECT_MANUAL_STORE:'1',LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  const freshApp=freshFixture.exports.createApplication();
  try {
    assert.equal(freshApp.screensaverState.currentCategory,'A');
    freshFixture.captured.recrawl.withCrawlPublication({A:[]},{A:[]},()=>{writes++;});
    assert.equal(writes,1,'a fresh app can publish against the valid replacement');
  } finally {await freshApp.stopServer();}
  assert.ok(fs.existsSync(retained));
});

for (const action of ['list','detail','preview']) {
  test(`missing selected manual-feed store must not be recreated by HTTP ${action}`,async t=>{
    const os=require('node:os'),{randomUUID}=require('node:crypto');
    const {normalizeActiveCategories}=require('./config/activeCategories.js');
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-missing-selected-http-'));
    let app;
    t.after(async()=>{try {await app?.stopServer();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
    const id=randomUUID(),category='manual:'+id,file=path.join(directory,'manual-feeds.sqlite3');
    const activeCategoriesLoader=options=>normalizeActiveCategories({categories:[category]},options.availableCategories,options.fallbackCategory,options.retainUnavailable);
    const h=appFixture('production',{realApp:true,realTransport:true,realPlayback:true,port:0,activeCategoriesLoader,googleIdentityReader:()=>[],
      extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
    app=h.exports.createApplication();
    await new Promise(resolve=>app.server.listen(0,resolve));
    assert.equal(app.screensaverState.currentCategory,category);
    const origin='http://127.0.0.1:'+app.server.address().port,base=origin+'/api/admin/manual-feeds';
    const response=action==='preview'
      ? await fetch(base+'/preview',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
        body:JSON.stringify({requestId:randomUUID(),name:'Fixture',members:[{source:'google',id:'synthetic'}]})})
      : await fetch(base+(action==='detail'?'/'+id:''));
    const body=await response.text();
    if (response.status!==503) t.diagnostic('Synthetic HTTP '+action+' status '+response.status+'; replacement store created: '+fs.existsSync(file));
    assert.equal(response.status,503);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.doesNotMatch(body,/lumina-missing-selected-http|sqlite3/i);
    assert.equal(fs.existsSync(file),false,'a read must not create a replacement store');
    assert.deepEqual(h.captured.routes.readManualGallery('permanent'),{scopes:[],photos:[],unavailable:true});
  });
}

test('a selected manual ID missing from an existing store must stop inventory admission',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const {normalizeActiveCategories}=require('./config/activeCategories.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-missing-selected-id-'));
  let app,setupStore;
  t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const store=setupStore=openPrivateManualFeedStore(directory),reference=randomUUID();
  const feed=store.create({requestId:randomUUID(),name:'Present fixture',members:[{source:'local',id:reference}]},()=>true);
  store.close();
  const missing=randomUUID(),categories=['manual:'+feed.id,'manual:'+missing];
  const activeCategoriesLoader=options=>normalizeActiveCategories({categories},options.availableCategories,options.fallbackCategory,options.retainUnavailable);
  const h=appFixture('production',{realPlayback:true,activeCategoriesLoader,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  app=h.exports.createApplication();
  assert.equal(app.screensaverState.currentCategory,categories.join(','));
  let called=0;
  assert.throws(()=>h.captured.routes.withManualReferenceInventory(()=>{called++;}),/unavailable|not confirmed/i);
  assert.equal(called,0,'an incomplete selected owner cannot admit a publication');
  assert.equal(fs.existsSync(path.join(directory,'manual-feeds.sqlite3')),true);
});

test('a newly observed store missing the selected ID refuses inventory admission',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-newly-observed-feed-'));
  let app,store;
  t.after(async()=>{try {await app?.stopServer();store?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const h=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  app=h.exports.createApplication();
  assert.equal(fs.existsSync(path.join(directory,'manual-feeds.sqlite3')),false);
  store=openPrivateManualFeedStore(directory);
  store.create({requestId:randomUUID(),name:'Other fixture',members:[{source:'local',id:randomUUID()}]},()=>true);
  store.close();
  app.screensaverState.currentCategory='manual:'+randomUUID();
  let called=false;
  assert.throws(()=>h.captured.routes.withManualReferenceInventory(()=>{called=true;}),/unavailable|not confirmed/i);
  assert.equal(called,false);
});

test('healthy selected manual feeds still admit their actual references',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const {normalizeActiveCategories}=require('./config/activeCategories.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-healthy-selected-id-'));
  let app,setupStore;
  t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const store=setupStore=openPrivateManualFeedStore(directory),reference=randomUUID();
  const feed=store.create({requestId:randomUUID(),name:'Healthy fixture',members:[{source:'local',id:reference}]},()=>true);
  const unresolved=store.create({requestId:randomUUID(),name:'Unresolved fixture',members:[{source:'google',id:'unresolved-fixture'}]},()=>true);
  store.close();
  const categories=['manual:'+feed.id,'manual:'+unresolved.id];
  const activeCategoriesLoader=options=>normalizeActiveCategories({categories},options.availableCategories,options.fallbackCategory,options.retainUnavailable);
  const h=appFixture('production',{realPlayback:true,activeCategoriesLoader,googleIdentityReader:()=>[],
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  app=h.exports.createApplication();
  assert.equal(app.screensaverState.currentCategory,categories.join(','));
  const inventory=h.captured.routes.withManualReferenceInventory(value=>value);
  assert.deepEqual(inventory.localIds,[reference]);
  assert.deepEqual(inventory.googleIds,['unresolved-fixture'],'disabled and unresolved members remain protected');
  assert.throws(()=>h.captured.routes.withManualReferenceInventory(async()=>inventory),/synchronous|not confirmed/i);
});


test('a missing manual feed selected during a held crawl stops synthetic publication',async t=>{
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {crawlAllCollections}=require('./services/crawler.js'),{executeRecrawlPass}=require('./jobs/recrawl.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-missing-selected-during-crawl-'));
  let app;
  t.after(async()=>{try {await app?.stopServer();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
  const collections={A:[{url:'https://example.test/old.jpg',category:'A',rating:8,loved:false,addedAt:'2026-11-01T00:00:00.000Z'}]};
  const policy={A:{retentionDays:1,maxPhotos:12}},config={A:{reddit:{enabled:true,subreddits:['fixture']}}};
  let finish,started,published=0;
  const held=new Promise(resolve=>{finish=resolve;}),fetching=new Promise(resolve=>{started=resolve;});
  const response={ok:true,status:200,json:async()=>({data:{children:[{data:{title:'Fixture',url:'https://example.test/new.jpg'}}]}})};
  const h=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:()=>({collections,persistedState:{widgets:{},feedConfigs:config,searchKeywords:{},poolPolicies:policy,excludedKeywords:[]}}),
    collectionWriter:()=>{published++;},
    crawlFn:(rows,configs,keywords,excluded,policies,_clock,options)=>crawlAllCollections(rows,configs,keywords,excluded,policies,
      ()=>new Date('2026-12-04T00:00:00Z'),{...options,requestTimeoutMs:5000,fetchImpl:()=>{started();return held;}})});
  app=h.exports.createApplication();
  const opts={...h.captured.recrawl,categories:['A'],buildActiveFeed:(_categories,rows)=>rows.A,triggerImageAnalysisBackground:async()=>{}};
  const run=executeRecrawlPass(opts),rejected=assert.rejects(run,/references could not be checked/);
  await fetching;
  app.screensaverState.currentCategory='manual:'+randomUUID();
  finish(response);
  try { await rejected; }
  finally { if (published) t.diagnostic('Synthetic held crawl published '+published+' write(s) after the missing selection.'); }
  assert.equal(published,0);
  assert.equal(fs.existsSync(path.join(directory,'manual-feeds.sqlite3')),false);
});


for (const replacement of [false,true]) {
  test(`a cached selected feed owner must notice its database was ${replacement?'replaced':'moved'}`,async t=>{
    const os=require('node:os'),{randomUUID}=require('node:crypto');
    const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
    const {normalizeActiveCategories}=require('./config/activeCategories.js');
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-cached-manual-owner-'));
    let app,setupStore;
    t.after(async()=>{try {await app?.stopServer();setupStore?.close();} finally {fs.rmSync(directory,{recursive:true,force:true});}});
    const file=path.join(directory,'manual-feeds.sqlite3'),retained=path.join(directory,'retained.sqlite3');
    const store=setupStore=openPrivateManualFeedStore(directory);
    const feed=store.create({requestId:randomUUID(),name:'Fixture',members:[{source:'google',id:'synthetic'}]},()=>true);
    const control=store.readPlaybackControl(feed.id);store.setPlaybackControl(feed.id,true,control.revision,()=>true);store.close();
    const category='manual:'+feed.id;
    const activeCategoriesLoader=options=>normalizeActiveCategories({categories:[category]},options.availableCategories,options.fallbackCategory,options.retainUnavailable);
    const h=appFixture('production',{realApp:true,realTransport:true,realPlayback:true,port:0,activeCategoriesLoader,
      googleIdentityReader:()=>[{id:'synthetic',url:'/api/google-photos/media/synthetic?w=2560',rating:8}],
      extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
    app=h.exports.createApplication();
    await new Promise(resolve=>app.server.listen(0,resolve));
    assert.equal(app.screensaverState.currentCategory,category);
    assert.equal(app.screensaverState.activePhoto.url,'/api/google-photos/media/synthetic?w=2560');
    fs.renameSync(file,retained);
    if (replacement) {const other=openPrivateManualFeedStore(directory);other.close();}
    let admitted=false,inventoryError;
    try {h.captured.routes.withManualReferenceInventory(()=>{admitted=true;});}
    catch(error) {inventoryError=error;}
    const response=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/admin/manual-feeds');
    if(response.status!==503 || admitted) t.diagnostic('Synthetic cached-owner list status '+response.status+'; inventory admitted: '+admitted+'; inventory error: '+Boolean(inventoryError));
    assert.equal(response.status,503);
    assert.equal(admitted,false);
    assert.ok(inventoryError);
    assert.ok(fs.existsSync(retained),'the displaced fixture remains intact');
  });
}

test('app local retention refuses corrupt or busy feed owners before a crawl or publication',async t=>{
  const os=require('node:os'),{DatabaseSync}=require('node:sqlite');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-retention-owner-'));
  let crawls=0;const h=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    crawlFn:()=>{crawls++;return Promise.resolve({updatedAny:false,updatedCollections:{}});}});
  const app=h.exports.createApplication();t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  const file=path.join(directory,'manual-feeds.sqlite3'),broken=Buffer.from('not a SQLite database');
  fs.writeFileSync(file,broken,{mode:0o600});
  const crawl=()=>h.captured.recrawl.crawlCollections({A:[]},{},{},[],{});
  assert.throws(crawl,/references could not be checked/);
  assert.throws(()=>h.captured.recrawl.withCrawlPublication({A:[]},{A:[]},()=>assert.fail('no publication')),/references could not be checked/);
  assert.deepEqual(fs.readFileSync(file),broken);assert.equal(crawls,0);
  fs.unlinkSync(file);const owner=openPrivateManualFeedStore(directory);owner.close();
  const other=new DatabaseSync(file);other.exec('BEGIN IMMEDIATE');
  try { assert.throws(crawl,/references could not be checked/);assert.equal(crawls,0); }
  finally {other.exec('ROLLBACK');other.close();}
});

test('duplicate crawl publication is refused without falsely requiring saved references',async t=>{
  const os=require('node:os'),directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-retention-duplicate-'));
  const h=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  const app=h.exports.createApplication();t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  let writes=0;const publish=()=>{writes++;},dbPath=path.join(directory,'manual-feeds.sqlite3');
  const current={A:[{url:'same'}]},duplicate={A:[{url:'same'},{url:'same'}]};
  const currentBefore=structuredClone(current),duplicateBefore=structuredClone(duplicate);
  assert.equal(fs.existsSync(dbPath),false);
  assert.throws(()=>h.captured.recrawl.withCrawlPublication(current,duplicate,publish),/collection conflict, duplicate, or saved-feed reference/);
  assert.deepEqual(current,currentBefore);assert.deepEqual(duplicate,duplicateBefore);assert.equal(fs.existsSync(dbPath),false);
  assert.throws(()=>h.captured.recrawl.withCrawlPublication(duplicate,current,publish),/collection conflict, duplicate, or saved-feed reference/);
  assert.deepEqual(current,currentBefore);assert.deepEqual(duplicate,duplicateBefore);assert.equal(fs.existsSync(dbPath),false);
  assert.equal(writes,0);
});

test('app local retention reports an uncertain publication without replay',async t=>{
  const os=require('node:os'),directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-retention-uncertain-'));
  const manualStoreAdapter={...require('./services/manualFeedStore.js'),openPrivateManualFeedStore:()=>({
    withReferenceInventory:callback=>{callback({status:'available',complete:true,localIds:[],googleIds:[]});throw new Error('fixture lost commit acknowledgement');},
    close(){}
  })};
  const h=appFixture('test',{manualStoreAdapter,extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  const app=h.exports.createApplication();t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  let writes=0;assert.throws(()=>h.captured.recrawl.withCrawlPublication({A:[]},{A:[]},()=>{writes++;}),/saving could not be confirmed/);
  assert.equal(writes,1,'an uncertain publication is never replayed');
});


test('manual-feed HTTP read preserves an orphaned SQLite sidecar', async t => {
  const os=require('node:os'), directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-http-orphan-'));
  const file=path.join(directory,'manual-feeds.sqlite3'),sidecar=file+'-wal';
  const marker=Buffer.from('PRIVATE_ORPHAN_FIXTURE');
  fs.writeFileSync(sidecar,marker,{mode:0o600});
  const h=appFixture('test',{realTransport:true,realApp:true,port:0,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  const app=h.exports.createApplication();
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  for (const suffix of ['/75f2a975-826c-4cb2-8813-f30c94ff7031','']) {
    const response=await fetch(origin+'/api/admin/manual-feeds'+suffix);
    assert.equal(response.status,503);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const body=await response.text();
    assert.doesNotMatch(body,/PRIVATE_ORPHAN_FIXTURE|lumina-manual-http-orphan|sidecar/i);
    assert.equal(fs.existsSync(file),false,'neither read creates a replacement database');
    assert.deepEqual(fs.readFileSync(sidecar),marker,'neither read changes the orphaned bytes');
  }
});

test('application observes manual reference inventory without creating an absent store', async t => {
  const os=require('node:os'),{randomUUID}=require('node:crypto');
  const {openPrivateManualFeedStore}=require('./services/manualFeedStore.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-retention-app-'));
  const h=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  const app=h.exports.createApplication(), file=path.join(directory,'manual-feeds.sqlite3');
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  const inventory=h.captured.routes.withManualReferenceInventory;
  assert.deepEqual(inventory(value=>value),{status:'available',complete:true,localIds:[],googleIds:[]});
  let escapedReader;
  assert.deepEqual(inventory((_value,reader)=>{escapedReader=reader;return reader.list();}),{feeds:[],complete:true});
  assert.throws(()=>escapedReader.list(),/admission ended/);
  assert.throws(()=>inventory(()=>Promise.reject(new Error('private'))),/synchronous/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fs.existsSync(file),false,'read-only absence does not initialize SQLite');
  assert.deepEqual(h.captured.routes.readManualGallery('permanent'),{scopes:[],photos:[]});
  fs.chmodSync(directory,0o755);
  try { assert.deepEqual(h.captured.routes.readManualGallery('permanent'),{scopes:[],photos:[],unavailable:true}); }
  finally { fs.chmodSync(directory,0o700); }
  const store=openPrivateManualFeedStore(directory);
  const created=store.create({requestId:randomUUID(),name:'Fixture',members:[{source:'google',id:'SAVED'}]},()=>true);
  store.close();
  assert.deepEqual(inventory(value=>value),{status:'available',complete:true,localIds:[],googleIds:['SAVED']});
  const observed=inventory((_value,reader)=>({list:reader.list(),feed:reader.read(created.id)}));
  assert.equal(observed.list.complete,true);assert.equal(observed.list.feeds.length,1);
  assert.deepEqual(observed.feed.members,[{source:'google',id:'SAVED'}]);assert.equal(observed.feed.playbackEnabled,false);
  const healthy=appFixture('test',{extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'}});
  const healthyApp=healthy.exports.createApplication();
  try { assert.equal(healthy.captured.routes.readManualGallery('permanent').scopes.length,1); }
  finally { await healthyApp.stopServer(); }
  fs.unlinkSync(file);fs.writeFileSync(file,'',{mode:0o600});
  assert.throws(()=>inventory(value=>value),/Unsupported/);
  assert.deepEqual(h.captured.routes.readManualGallery('permanent'),{scopes:[],photos:[],unavailable:true});
  assert.equal(fs.statSync(file).size,0,'unowned empty database is not initialized');
});

test('application wires local preparation to the actual store inventory and current owners', async t => {
  const os=require('node:os'), {randomUUID}=require('node:crypto');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-app-'));
  const collections={A:photos(1)}, id=randomUUID();
  let googleAvailable=true,prepared=0,existingOnlyObserved;
  const h=appFixture('test',{realTransport:true,realApp:true,port:0,realPlayback:true,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:()=>({collections,persistedState:{}}),
    googleIdentityReader:()=>{if(!googleAvailable)throw new Error('unavailable');return [];},
    curationCodec:{prepareLocalReference:(options,selection)=>{
      prepared++;existingOnlyObserved=options.existingOnly;
      assert.equal(options.externalSourcesComplete,true);
      assert.deepEqual(options.externalCollections,options.existingOnly ? {} : {'Google Photos':[]});
      assert.deepEqual(selection,{url:'photo-0',pool:'A'});
      return options.withLocalReferenceInventory(inventory=>{
        assert.equal(inventory.complete,true);
        return {status:'assigned',reference:{source:'local',id},
          collections:{...options.collections,A:[{...options.collections.A[0],localReferenceId:id}]}};
      });
    }, readPhotoCuration:options=>({snapshot:{feeds:structuredClone(options.collections)}}),
    occurrenceRuntimeFeeds:require('./config/collectionsCodec.js').occurrenceRuntimeFeeds}});
  const app=h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+app.server.address().port, headers={Origin:origin,'Content-Type':'application/json'};
  const prepare=()=>fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',
    {method:'POST',headers,body:JSON.stringify({scope:'local:A',url:'photo-0'})});
  googleAvailable=false;assert.equal((await prepare()).status,503);assert.equal(prepared,0);
  googleAvailable=true;const response=await prepare();assert.equal(response.status,200);
  assert.deepEqual((await response.json()).reference,{source:'local',id});
  assert.equal(collections.A[0].localReferenceId,id);
  const existing=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',
    {method:'POST',headers,body:JSON.stringify({scope:'local:A',url:'photo-0',existingOnly:true})});
  assert.equal(existing.status,200);assert.equal(existingOnlyObserved,true);
  const payload={requestId:randomUUID(),name:'Local fixture',members:[{source:'local',id}]};
  const preview=await fetch(origin+'/api/admin/manual-feeds/preview',{method:'POST',headers,body:JSON.stringify(payload)});
  assert.equal(preview.status,200);const checked=await preview.json();assert.equal(checked.canCreate,true);
  const create=await fetch(origin+'/api/admin/manual-feeds',{method:'POST',headers,body:JSON.stringify({...payload,expected:checked.revision})});
  assert.equal(create.status,201);assert.equal((await create.json()).playbackEnabled,false);
});

test('local preparation refuses a retained Google source alias through actual app and codec owners', async t => {
  const os = require('node:os');
  const codec = require('./config/collectionsCodec.js');
  const { normalizeCachedMediaItem } = require('./services/googlePhotosCache.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-google-alias-'));
  const jsonPath = path.join(directory,'collections.json');
  const url = 'https://lh3.googleusercontent.com/synthetic-photo=w500?fixture=1';
  const base = 'https://lh3.googleusercontent.com/synthetic-photo?fixture=1';
  const dotUrls=['/api/google-photos/other/../media/synthetic-google#legacy',
    '/api/google-photos/media/../media/synthetic-google?size=1',
    String.fromCharCode(92)+'api/google-photos/media/synthetic-google',
    '/API/GOOGLE-PHOTOS/MEDIA/synthetic-google/'];
  const collections = { A:[{url,rating:7},...dotUrls.map(url=>({url,rating:4}))] };
  const original = JSON.stringify({feeds:collections,privatePhotoComments:{version:1,entries:{}}});
  fs.writeFileSync(jsonPath,original);
  let googleBase = base, googleId = 'synthetic-google', unavailable = false, ordinaryUnavailable = false;
  const reads = [];
  const previous = process.env.NODE_ENV; delete process.env.NODE_ENV;
  let app;
  t.after(async()=>{try { if(app) await app.stopServer(); } finally {
    fs.rmSync(directory,{recursive:true,force:true});
    if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;
  }});
  const h=appFixture('test',{realTransport:true,realApp:true,port:0,realPlayback:true,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    failAt:{googleCacheRead:()=>{if(ordinaryUnavailable) throw new Error('synthetic malformed cache');}},
    snapshotLoader:()=>({collections,persistedState:{}}),
    googleIdentityReader: options => {
      reads.push(options);
      if (unavailable) throw new Error('synthetic unavailable cache');
      const google = normalizeCachedMediaItem({id:googleId,googleBaseUrl:googleBase});
      return [{...google,...(options?.includeSourceAliases ? {identitySourceUrls:[googleBase]} : {})}];
    },
    curationCodec:{
      prepareLocalReference:(options,selection)=>codec.prepareLocalReference({...options,jsonPath},selection),
      readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
      occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds
    }});
  app=h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const result=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({scope:'local:A',url})
  });
  assert.equal(result.status,409,'the existing Google source alias makes local ownership ambiguous');
  for (const dotUrl of dotUrls) {
    const dot=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url:dotUrl})
    });
    assert.equal(dot.status,409,'browser-normalized relative proxy path cannot receive a local ID');
  }
  assert.ok(reads.some(options=>options?.includeSourceAliases === true && options?.preserveMembership === true));
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
  assert.equal(collections.A[0].localReferenceId,undefined);
  const lookup=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({scope:'local:A',url,existingOnly:true})
  });
  assert.equal(lookup.status,409,'existing-only lookup never assigns an absent identity');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory,'manual-feeds.sqlite3'),{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feed_members').get().n,0);
  } finally { db.close(); }
  unavailable=true;
  const missing=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url})
  });
  assert.equal(missing.status,503);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
  unavailable=false; googleBase='https://lh3.googleusercontent.com/synthetic-photo?fixture=2';
  const differentQuery=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url})
  });
  assert.equal(differentQuery.status,200,'different retained query identity remains a separate observation');
  const prepared=await differentQuery.json(), reference=prepared.reference;
  assert.match(reference.id,/^[0-9a-f-]{36}$/);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath,'utf8')).feeds.A[0].rating,7);
  const payload={requestId:require('node:crypto').randomUUID(),name:'Synthetic local feed',members:[reference]};
  const post=(suffix,body)=>fetch(origin+'/api/admin/manual-feeds'+suffix,{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)
  });
  const preview=await post('/preview',payload);
  assert.equal(preview.status,200);
  const observed=await preview.json();
  assert.equal(observed.canCreate,true);
  googleBase=base;
  const savedBefore=fs.readFileSync(jsonPath,'utf8');
  const create=await post('',{...payload,expected:observed.revision});
  assert.equal(create.status,409,'a later Google source alias must invalidate the local feed preview');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),savedBefore);

  // Different query identity remains usable; existing membership removal stays possible.
  googleBase='https://lh3.googleusercontent.com/synthetic-photo?fixture=2';
  const mixed={requestId:require('node:crypto').randomUUID(),name:'Mixed fixture',
    members:[reference,{source:'google',id:'synthetic-google'}]};
  const ready=await (await post('/preview',mixed)).json();
  assert.equal(ready.canCreate,true);
  const createdResponse=await post('',{...mixed,expected:ready.revision});
  assert.equal(createdResponse.status,201);
  const created=await createdResponse.json(), control=await (await fetch(origin+'/api/admin/manual-feeds/'+created.id+'/playback')).json();
  googleBase=base;
  const freshBody={scope:'local:A',url,existingOnly:true};
  const fresh=await post('/prepare-local-selection',freshBody);
  assert.equal(fresh.status,200,'existing local selection stays available for removal after an alias appears');
  const freshExisting=await fresh.json();
  assert.deepEqual(freshExisting.reference,reference);
  unavailable=true; ordinaryUnavailable=true;
  const offline=await post('/prepare-local-selection',freshBody);
  assert.equal(offline.status,200,'existing-only selection does not require a Google owner');
  const moved=await post('/'+created.id+'/members/move',{
    member:reference,position:2,sourceExpected:freshExisting.sourceExpected,expectedRevision:control.revision
  });
  assert.equal(moved.status,200,'fresh existing-only lookup can move the saved local member');
  const moveResult=await moved.json();
  const removed=await post('/'+created.id+'/members/remove',{
    members:[reference],sourceExpected:freshExisting.sourceExpected,expectedRevision:moveResult.revision
  });
  assert.equal(removed.status,200,'deliberate removal stays available');
  const removal=await removed.json();
  unavailable=false; ordinaryUnavailable=false;
  const append=await post('/'+created.id+'/members',{
    members:[reference],sourceExpected:prepared.sourceExpected,expectedRevision:removal.revision
  });
  assert.equal(append.status,409,'known new alias cannot be added silently');
  const restoreBody={entries:[{member:reference,position:1}],sourceExpected:prepared.sourceExpected,expectedRevision:removal.revision};
  const restore=await post('/'+created.id+'/members/restore',restoreBody);
  assert.equal(restore.status,409,'known new alias cannot be restored silently');
  googleBase='https://lh3.googleusercontent.com/synthetic-photo?fixture=2';
  const allowedRestore=await post('/'+created.id+'/members/restore',restoreBody);
  assert.equal(allowedRestore.status,200,'reviewed restore still works when source ownership is clear');

  const membersOnDisk=()=>{
    const handle=new DatabaseSync(path.join(directory,'manual-feeds.sqlite3'),{readOnly:true});
    try { return handle.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id = ? ORDER BY ordinal').all(created.id); }
    finally { handle.close(); }
  };
  const membersBefore=membersOnDisk();
  const currentControl=await (await fetch(origin+'/api/admin/manual-feeds/'+created.id+'/playback')).json();
  const changedUrl='https://lh3.googleusercontent.com/synthetic-changed?fixture=3';
  const changed=JSON.parse(savedBefore); changed.feeds.A[0].url=changedUrl;
  fs.writeFileSync(jsonPath,JSON.stringify(changed));
  googleId='replacement-google'; googleBase=changedUrl;
  const selectedUrl=normalizeCachedMediaItem({id:googleId,googleBaseUrl:googleBase}).url;
  const staleReplacement=await post('/'+created.id+'/members/replace-missing',{
    missing:{source:'google',id:'synthetic-google'},replacement:{source:'google',id:googleId},
    expectedRevision:currentControl.revision,observation:{scope:'google-cache',url:selectedUrl}
  });
  assert.equal(staleReplacement.status,409,'a disk/runtime local mismatch refuses Google replacement');
  assert.deepEqual(membersOnDisk(),membersBefore);
  fs.writeFileSync(jsonPath,savedBefore);
  googleId='synthetic-google'; googleBase='https://lh3.googleusercontent.com/synthetic-photo?fixture=2';

  const proxyUrl='/api/google-photos/media/legacy-local#preview';
  const legacy=JSON.parse(savedBefore);legacy.feeds.A[0].url=proxyUrl;
  fs.writeFileSync(jsonPath,JSON.stringify(legacy));collections.A[0].url=proxyUrl;
  googleId='legacy-local'; googleBase='https://lh3.googleusercontent.com/other-observation?fixture=4';
  const legacyLookup=await post('/prepare-local-selection',{scope:'local:A',url:proxyUrl,existingOnly:true});
  assert.equal(legacyLookup.status,200,'a pre-existing local proxy-shaped URL remains selectable without assigning identity');
  const legacySelection=await legacyLookup.json();
  assert.deepEqual(legacySelection.reference,reference);
  const legacyControl=await (await fetch(origin+'/api/admin/manual-feeds/'+created.id+'/playback')).json();
  const proxyPreview=await (await post('/preview',{requestId:require('node:crypto').randomUUID(),
    name:'Proxy local fixture',members:[reference]})).json();
  assert.equal(proxyPreview.canCreate,false,'proxy-shaped local identity cannot be added to a new feed');
  const proxyGoogle=await post('/'+created.id+'/members',{
    members:[{source:'google',id:'legacy-local'}],expectedRevision:legacyControl.revision
  });
  assert.equal(proxyGoogle.status,409,'same decoded Google ID conflicts despite different proxy render queries');
  const legacyRemoval=await post('/'+created.id+'/members/remove',{
    members:[reference],sourceExpected:legacySelection.sourceExpected,expectedRevision:legacyControl.revision
  });
  assert.equal(legacyRemoval.status,200,'a pre-existing proxy-shaped local reference can still be removed');
  const afterLegacyRemoval=await legacyRemoval.json();
  const proxyLocal=await post('/'+created.id+'/members',{
    members:[reference],sourceExpected:legacySelection.sourceExpected,expectedRevision:afterLegacyRemoval.revision
  });
  assert.equal(proxyLocal.status,409,'a proxy-shaped local reference cannot be newly re-added');
});

test('local addition rejects changed saved data through real app owner wiring', async t => {
  const os=require('node:os'), {randomUUID}=require('node:crypto');
  const {projectPhotoCuration}=require('./domain/photoCuration.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-append-app-'));
  const collections={A:photos(3)}, ids=[randomUUID(),randomUUID(),randomUUID()];
  const googleUrl='/api/google-photos/media/mixed-owner?w=200';
  const googleItems=[{id:'mixed-owner',url:googleUrl}];
  let saved, googleCacheUnavailable=false;
  const h=appFixture('test',{realTransport:true,realApp:true,port:0,realPlayback:true,
    failAt:{googleCacheRead:()=>{if(googleCacheUnavailable)throw new Error('Google cache unavailable');}},
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:()=>({collections,persistedState:{}}),googleIdentityReader:()=>{if(googleCacheUnavailable)throw new Error('Google cache unavailable');return googleItems;},
    curationCodec:{
      prepareLocalReference:(options,selection)=>options.withLocalReferenceInventory(()=>{
        const idIndex=Number(selection.url.slice('photo-'.length));
        const rows=options.collections.A.map(row=>row.url===selection.url?{...row,localReferenceId:ids[idIndex]}:row);
        saved=structuredClone({...options.collections,A:rows});
        return {status:'assigned',reference:{source:'local',id:ids[idIndex]},collections:{...options.collections,A:rows}};
      }),
      readPhotoCuration:options=>({snapshot:{feeds:saved},current:projectPhotoCuration({
        url:options.url,collections:options.collections,persisted:saved,externalCollections:options.externalCollections,googleProxy:options.googleProxy})}),
      occurrenceRuntimeFeeds:require('./config/collectionsCodec.js').occurrenceRuntimeFeeds
    }});
  const app=h.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,resolve));
  t.after(async()=>{await app.stopServer();fs.rmSync(directory,{recursive:true,force:true});});
  const root='http://127.0.0.1:'+app.server.address().port,headers={Origin:root,'Content-Type':'application/json'};
  const post=(path,body)=>fetch(root+path,{method:'POST',headers,body:JSON.stringify(body)});
  const prepare=async index=>{const r=await post('/api/admin/manual-feeds/prepare-local-selection',{scope:'local:A',url:'photo-'+index});assert.equal(r.status,200);return r.json();};
  const first=await prepare(0),payload={requestId:randomUUID(),name:'Local fixture',members:[first.reference]};
  const preview=await (await post('/api/admin/manual-feeds/preview',payload)).json();
  const created=await (await post('/api/admin/manual-feeds',{...payload,expected:preview.revision})).json();
  await prepare(2);
  const second=await prepare(1);
  const mixed={requestId:randomUUID(),name:'Mixed owner wiring',members:[{source:'google',id:'mixed-owner'},first.reference]};
  const mixedPreview=await (await post('/api/admin/manual-feeds/preview',mixed)).json();
  assert.equal(mixedPreview.canCreate,true);
  saved.A[0].url='independently-changed-before-mixed-create';
  const staleMixed=await post('/api/admin/manual-feeds',{...mixed,expected:mixedPreview.revision});
  assert.equal(staleMixed.status,409);assert.equal((await staleMixed.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const acceptedMixed=await post('/api/admin/manual-feeds',{...mixed,expected:mixedPreview.revision});
  assert.equal(acceptedMixed.status,201);const mixedFeed=await acceptedMixed.json();
  const beforeSelection=structuredClone(collections);
  const resolve=url=>post('/api/admin/manual-feeds/resolve-manual-selection',{id:mixedFeed.id,url});
  const localResolved=await resolve('photo-0');assert.equal(localResolved.status,200);
  const localSelection=await localResolved.json();assert.deepEqual(localSelection.reference,first.reference);assert.match(localSelection.sourceExpected,/^[a-f0-9]{64}$/);
  const googleResolved=await resolve(googleUrl);assert.equal(googleResolved.status,200);
  assert.deepEqual((await googleResolved.json()).reference,{source:'google',id:'mixed-owner'});
  assert.deepEqual(collections,beforeSelection,'resolving mixed members does not change source rows');
  const single={requestId:randomUUID(),name:'Single local copy',members:[first.reference]};
  const singlePreview=await (await post('/api/admin/manual-feeds/preview',single)).json();
  saved.A[0].url='independently-changed-before-single-create';
  const staleSingle=await post('/api/admin/manual-feeds',{...single,expected:singlePreview.revision});
  assert.equal(staleSingle.status,409);assert.equal((await staleSingle.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const acceptedSingle=await post('/api/admin/manual-feeds',{...single,expected:singlePreview.revision});
  assert.equal(acceptedSingle.status,201);assert.equal((await acceptedSingle.json()).playbackEnabled,false);
  const copy={requestId:randomUUID(),name:'Multi local copy',members:[second.reference,first.reference]};
  const copyPreview=await (await post('/api/admin/manual-feeds/preview',copy)).json();
  assert.equal(copyPreview.canCreate,true);
  saved.A[1].url='independently-changed-before-create';
  const staleCopy=await post('/api/admin/manual-feeds',{...copy,expected:copyPreview.revision});
  assert.equal(staleCopy.status,409);assert.equal((await staleCopy.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const acceptedCopy=await post('/api/admin/manual-feeds',{...copy,expected:copyPreview.revision});
  assert.equal(acceptedCopy.status,201);const copyFeed=await acceptedCopy.json();assert.equal(copyFeed.playbackEnabled,false);
  const control=async()=> (await (await fetch(root+'/api/admin/manual-feeds/'+created.id+'/playback')).json()).revision;
  const append=revision=>post('/api/admin/manual-feeds/'+created.id+'/members',
    {members:[second.reference],sourceExpected:second.sourceExpected,expectedRevision:revision});
  const revision=await control();
  saved.A[1].url='independently-changed';
  const stale=await append(revision);assert.equal(stale.status,409);assert.equal((await stale.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const accepted=await append(await control());assert.equal(accepted.status,200);
  assert.equal((await accepted.json()).total,2);
  const move=revision=>post('/api/admin/manual-feeds/'+created.id+'/members/move',
    {member:second.reference,position:1,sourceExpected:second.sourceExpected,expectedRevision:revision});
  saved.A[1].url='independently-changed-for-move';
  const staleMove=await move(await control());assert.equal(staleMove.status,409);assert.equal((await staleMove.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const moved=await move(await control());assert.equal(moved.status,200);assert.equal((await moved.json()).position,1);
  const remove=revision=>post('/api/admin/manual-feeds/'+created.id+'/members/remove',
    {members:[second.reference],sourceExpected:second.sourceExpected,expectedRevision:revision});
  saved.A[1].url='independently-changed-again';
  const staleRemove=await remove(await control());assert.equal(staleRemove.status,409);assert.equal((await staleRemove.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const removed=await remove(await control());assert.equal(removed.status,200);
  const removalResult=await removed.json();assert.equal(removalResult.total,1);
  assert.equal(collections.A[1].localReferenceId,ids[1],'removing a member must not edit the original');
  const restoreBody={entries:[{member:second.reference,position:1}],sourceExpected:second.sourceExpected,expectedRevision:removalResult.revision};
  saved.A[1].url='independently-changed-before-restore';
  const staleRestore=await post('/api/admin/manual-feeds/'+created.id+'/members/restore',restoreBody);
  assert.equal(staleRestore.status,409);assert.equal((await staleRestore.json()).code,'preview-conflict');
  saved=structuredClone(collections);const sourceBeforeRestore=structuredClone(collections);
  const restored=await post('/api/admin/manual-feeds/'+created.id+'/members/restore',restoreBody);
  assert.equal(restored.status,200);assert.equal((await restored.json()).total,2);
  const restoredFeed=await (await fetch(root+'/api/admin/manual-feeds/'+created.id)).json();
  assert.deepEqual(restoredFeed.members.map(({reference})=>reference),[second.reference,first.reference]);
  assert.deepEqual(collections,sourceBeforeRestore,'restoration leaves source rows untouched');
  const removedAgain=await remove(await control());assert.equal(removedAgain.status,200);
  const readded=await append(await control());assert.equal(readded.status,200);
  const [absent]=collections.A.splice(1,1);googleCacheUnavailable=true;
  const removeMissing=revision=>post('/api/admin/manual-feeds/'+created.id+'/members/remove',
    {members:[second.reference],missingOnly:true,expectedRevision:revision});
  const staleMissing=await removeMissing(await control());assert.equal(staleMissing.status,409,'saved/runtime disagreement must refuse missing cleanup');
  saved=structuredClone(collections);
  const cleaned=await removeMissing(await control());assert.equal(cleaned.status,200);
  assert.equal((await cleaned.json()).total,1);assert.equal(absent.localReferenceId,ids[1]);
  googleCacheUnavailable=false;
  const third=await prepare(2);
  const replacementRevision=(await (await fetch(root+'/api/admin/manual-feeds/'+copyFeed.id+'/playback')).json()).revision;
  const replacement={missing:second.reference,replacement:third.reference,sourceExpected:third.sourceExpected,expectedRevision:replacementRevision};
  saved.A[0].url='independently-changed-before-replacement';
  const staleReplace=await post('/api/admin/manual-feeds/'+copyFeed.id+'/members/replace-missing',replacement);
  assert.equal(staleReplace.status,409);assert.equal((await staleReplace.json()).code,'preview-conflict');
  saved=structuredClone(collections);
  const replaced=await post('/api/admin/manual-feeds/'+copyFeed.id+'/members/replace-missing',replacement);
  assert.equal(replaced.status,200);assert.equal((await replaced.json()).position,1);
  const result=await (await fetch(root+'/api/admin/manual-feeds/'+copyFeed.id)).json();
  assert.deepEqual(result.members.map(({reference})=>reference),[third.reference,first.reference]);
  assert.equal(result.playbackEnabled,false);assert.equal(absent.localReferenceId,ids[1]);
  const nextUrl='/api/google-photos/media/new-google-owner?w=200';
  googleItems.splice(0,1,{id:'new-google-owner',url:nextUrl});
  const googleRevision=(await (await fetch(root+'/api/admin/manual-feeds/'+mixedFeed.id+'/playback')).json()).revision;
  const googleReplacement={missing:{source:'google',id:'mixed-owner'},replacement:{source:'google',id:'new-google-owner'},
    expectedRevision:googleRevision,observation:{scope:'google-cache',url:nextUrl}};
  googleCacheUnavailable=true;
  const unavailable=await post('/api/admin/manual-feeds/'+mixedFeed.id+'/members/replace-missing',googleReplacement);
  assert.equal(unavailable.status,409,'an unavailable cache must not be mistaken for missing');
  googleCacheUnavailable=false;
  const googleReplaced=await post('/api/admin/manual-feeds/'+mixedFeed.id+'/members/replace-missing',googleReplacement);
  assert.equal(googleReplaced.status,200);assert.equal((await googleReplaced.json()).position,1);
  const mixedAfter=await (await fetch(root+'/api/admin/manual-feeds/'+mixedFeed.id)).json();
  assert.deepEqual(mixedAfter.members.map(({reference})=>reference),[{source:'google',id:'new-google-owner'},first.reference]);
  assert.equal(mixedAfter.playbackEnabled,false);
});


const recoveryRaw = {feeds:{A:[{url:'fixture-photo',rating:1,isBroken:true,title:'Original'}]}};
const readRecovery = async (f,url='fixture-photo') => {
  const response = await fetch(`${f.baseUrl}/api/admin/photo-curation?url=${encodeURIComponent(url)}&recovery=true`);
  return {response, value:await response.json()};
};
const saveRecovery = (f, expected, patch = {isBroken:false}, url = 'fixture-photo') => fetch(`${f.baseUrl}/api/admin/photo-curation`, {
  method:'PATCH',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({url,capability:'curated-fields-v1',expected,patch})
});

// Use the real snapshot codec and application composition with a complete,
// non-private configuration: public state alone omits fields the writer owns.
test('recovery works with a representative full persisted configuration', () => {
  const codec = require('./config/collectionsCodec.js');
  const feeds = {A:[{url:'fixture-photo',rating:1,isBroken:true,title:'Original'}]};
  const state = {
    widgets:{weatherLocation:false,qrcode:true,blueLightFilter:false},
    searchKeywords:{A:['landscape']},
    feedConfigs:{A:{wallhaven:{enabled:true,keywords:['landscape']}}},
    poolPolicies:{A:{enabled:true}}, autoLocation:false,
    manualLocation:{city:'Fixture',lat:12,lon:34},
    visionConfig:{apiUrl:'https://vision.example.test',model:'fixture-model'},
    scaleMode:'cover',unratedPlaybackWeight:7,splitPortrait:false,
    splitCropPercent:50,excludedKeywords:['fixture-exclusion']
  };
  const raw = {...codec.buildPersistedSnapshot(feeds,state,123),privatePhotoComments:{fixture:'private-fixture'}};
  return withBadgeFixture(async f => {
    const observed = await readRecovery(f);
    assert.equal(observed.value.editable,true,observed.value.reason);
    assert.equal((await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null})).status,200);
    let saved=f.disk();
    assert.equal(saved.feeds.A[0].rating,null);
    assert.equal(saved.feeds.A[0].isBroken,false);
    assert.deepEqual(saved.visionConfig,raw.visionConfig);
    assert.deepEqual(saved.feedConfigs,raw.feedConfigs);
    assert.deepEqual(saved.privatePhotoComments,raw.privatePhotoComments);
    const subsequent=await f.patch({widgets:{qrcode:false}});
    assert.equal(subsequent.status,200);
    saved=f.disk();
    assert.equal(saved.feeds.A[0].rating,null);
    assert.deepEqual(saved.visionConfig,raw.visionConfig);
    assert.deepEqual(saved.privatePhotoComments,raw.privatePhotoComments);
  }, {raw});
});

for (const [choice, patch, rating] of [
  ['keep', {isBroken:false}, 1], ['unrate', {isBroken:false,rating:null}, null],
  ['rescore', {isBroken:false,rating:8}, 8]
]) test(`explicit recovery can ${choice} a saved rating without touching other metadata`, () => withBadgeFixture(async f => {
  const {response,value}=await readRecovery(f);
  assert.equal(response.status,200); assert.equal(value.editable,true);
  const saved=await saveRecovery(f,value.expected,patch);
  assert.equal(saved.status,200); assert.equal(f.disk().feeds.A[0].rating,rating);
  assert.equal(f.disk().feeds.A[0].isBroken,false);
  assert.equal(f.disk().feeds.A[0].title,'Original');
  assert.equal(f.h.captured.domain.collections.A[0].rating,rating);
  const {buildBalancedFeed}=require('./domain/selectors.js');
  const playable=buildBalancedFeed({selectedCategories:['A'],collections:f.h.captured.domain.collections,rng:()=>0});
  assert.equal(playable.some(photo=>photo.url==='fixture-photo'),rating!==1,
    'keeping a ban remains excluded; explicit unrate/rescore admits the photo to playback');
  const legacy=await fetch(`${f.baseUrl}/api/photos`,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'fixture-photo',isBroken:false})});
  assert.equal(legacy.ok,false,'legacy no-precondition path must not restore');
}, {raw:recoveryRaw}));

test('recovery refuses divergent current disk edits, a stale score, or a removed row', () => withBadgeFixture(async f => {
  const first=await readRecovery(f); assert.equal(first.value.editable,true);
  const changed=f.disk(); changed.feeds.A[0].title='New title'; fs.writeFileSync(f.jsonPath,JSON.stringify(changed));
  const saved=await saveRecovery(f,first.value.expected); assert.equal(saved.status,409);
  assert.equal(f.disk().feeds.A[0].title,'New title'); assert.equal(f.disk().feeds.A[0].isBroken,true);
  changed.feeds.A[0].rating=9; fs.writeFileSync(f.jsonPath,JSON.stringify(changed));
  const stale=await saveRecovery(f,first.value.expected,{isBroken:false,rating:null});
  assert.equal(stale.status,409); assert.equal(f.disk().feeds.A[0].rating,9);
  changed.feeds.A=[]; fs.writeFileSync(f.jsonPath,JSON.stringify(changed));
  const absent=await saveRecovery(f,first.value.expected); assert.equal(absent.status,409);
  assert.deepEqual(f.disk().feeds.A,[]);
}, {raw:recoveryRaw}));

test('recovery refuses mixed, missing, or ambiguous owner observations', async () => {
  let providerRows=[];
  await withBadgeFixture(async f => {
    const initial=await readRecovery(f); assert.equal(initial.value.editable,true);
    providerRows=[{url:'/api/google-photos/proxy/external',id:'external',identitySourceUrls:['fixture-photo']}];
    const mixed=await saveRecovery(f,initial.value.expected);
    assert.equal(mixed.status,409); assert.equal(f.disk().feeds.A[0].isBroken,true);
    providerRows=null;
    const unavailable=await saveRecovery(f,initial.value.expected);
    assert.equal(unavailable.ok,false); assert.equal(f.disk().feeds.A[0].isBroken,true);
    providerRows=[null];
    const invalid=await saveRecovery(f,initial.value.expected);
    assert.equal(invalid.ok,false,'an invalid identity row is unavailable, not an empty observation');
    assert.equal(f.disk().feeds.A[0].isBroken,true);
  }, {raw:recoveryRaw,googleIdentityReader:()=>{if(providerRows===null)throw new Error('unavailable');return providerRows;}});
  await withBadgeFixture(async f => {
    const read=await readRecovery(f); assert.equal(read.value.editable,false);
    const before=fs.readFileSync(f.jsonPath);
    const response=await saveRecovery(f,read.value.expected);
    assert.equal(response.status,409); assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  }, {raw:{feeds:{A:[{url:'fixture-photo',rating:1,isBroken:true},{url:'fixture-photo',rating:7,isBroken:true}]}}});
});

test('recovery failure retains state and identical retry confirms durable save', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f), before=fs.readFileSync(f.jsonPath);
  f.fail(true);
  const failed=await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
  assert.equal(failed.ok,false); assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  assert.equal(f.h.captured.domain.collections.A[0].rating,1);
  f.fail(false);
  const retry=await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
  assert.equal(retry.status,200); assert.equal(f.disk().feeds.A[0].rating,null);
}, {raw:recoveryRaw}));

test('a newer broken report invalidates an older recovery observation', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f);
  assert.equal(observed.value.editable,true);
  const response=await fetch(`${f.baseUrl}/api/photos`,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'fixture-photo',isBroken:true})});
  assert.equal(response.status,200);
  const stale=await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
  assert.equal(stale.status,409);
  assert.equal(f.disk().feeds.A[0].isBroken,true);
  assert.equal(f.disk().feeds.A[0].rating,1);
}, {raw:recoveryRaw}));

test('an identical recovery retry cannot erase a later broken report', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f), patch={isBroken:false,rating:null};
  const saved=await saveRecovery(f,observed.value.expected,patch);
  assert.equal(saved.status,200); assert.equal(f.disk().feeds.A[0].isBroken,false);
  const broken=await fetch(`${f.baseUrl}/api/photos`,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'fixture-photo',isBroken:true})});
  assert.equal(broken.status,200); assert.equal(f.disk().feeds.A[0].isBroken,true);
  const retry=await saveRecovery(f,observed.value.expected,patch);
  assert.equal(retry.status,409); assert.equal(f.disk().feeds.A[0].isBroken,true);
  assert.equal(f.disk().feeds.A[0].rating,null);
}, {raw:recoveryRaw}));

test('a later ordinary settings save retains the safely restored photo and untouched metadata', () => withBadgeFixture(async f => {
  const read=await readRecovery(f);
  const saved=await saveRecovery(f,read.value.expected,{isBroken:false,rating:8});
  assert.equal(saved.status,200);
  const settings=await f.patch({theme:'Zen Retreat'});
  assert.equal(settings.status,200);
  assert.equal(f.disk().feeds.A[0].title,'Original');
  assert.equal(f.disk().feeds.A[0].isBroken,false);
  assert.equal(f.disk().feeds.A[0].rating,8);
}, {raw:recoveryRaw}));

test('recovery refuses lossy numbers, duplicate keys and fields lost by normalization', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f); assert.equal(observed.value.editable,true);
  const original=fs.readFileSync(f.jsonPath,'utf8');
  const changes=[
    original.replace('{"feeds"', '{"large":9007199254740993,"feeds"'),
    original.replace('{"feeds"', '{"feeds":{"Hidden":[]},"feeds"'),
    original.replace('"title":"Original"', '"title":"Original","addedAt":"not-a-timestamp"')
  ];
  for (const raw of changes) {
    assert.notEqual(raw,original);
    fs.writeFileSync(f.jsonPath,raw);
    const response=await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
    assert.equal(response.status,409); assert.equal(fs.readFileSync(f.jsonPath,'utf8'),raw);
  }
}, {raw:recoveryRaw}));

test('a snapshot replacement requires a fresh recovery observation without changing the photo', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f);
  const unrelated=await fetch(`${f.baseUrl}/api/photos`,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'unrelated-fixture-photo',isBroken:true})});
  assert.equal(unrelated.status,200);
  const stale=await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
  assert.equal(stale.status,409); assert.equal(f.disk().feeds.A[0].rating,1);
  const refreshed=await readRecovery(f);
  const saved=await saveRecovery(f,refreshed.value.expected,{isBroken:false,rating:null});
  assert.equal(saved.status,200); assert.equal(f.disk().feeds.A[0].rating,null);
}, {raw:{feeds:{A:[...recoveryRaw.feeds.A,{url:'unrelated-fixture-photo',rating:7,isBroken:true}]}}}));

test('recovery refuses a retained provider base when the local URL has a render suffix', () => withBadgeFixture(async f => {
  const url='https://lh3.googleusercontent.com/fixture-photo=w200';
  const observed=await readRecovery(f,url); assert.equal(observed.value.editable,false);
  const original=fs.readFileSync(f.jsonPath);
  const response=await saveRecovery(f,observed.value.expected,{isBroken:false},url);
  assert.equal(response.status,409); assert.deepEqual(fs.readFileSync(f.jsonPath),original);
}, {raw:{feeds:{A:[{url:'https://lh3.googleusercontent.com/fixture-photo=w200',rating:1,isBroken:true}]}},
  googleIdentityReader:()=>[{url:'/api/google-photos/proxy/id',identitySourceUrls:['https://LH3.GOOGLEUSERCONTENT.COM:443/fixture-photo=w400']}]}));

test('recovery refuses a provider alias with repeated render suffixes', () => withBadgeFixture(async f => {
  const url='https://lh3.googleusercontent.com/fixture-photo=w200=w2560-h1440';
  const observed=await readRecovery(f,url); assert.equal(observed.value.editable,false);
  const before=fs.readFileSync(f.jsonPath);
  assert.equal((await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null},url)).status,409);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}, {raw:{feeds:{A:[{url:'https://lh3.googleusercontent.com/fixture-photo=w200=w2560-h1440',rating:1,isBroken:true}]}},
  googleIdentityReader:()=>[{url:'/api/google-photos/proxy/id',identitySourceUrls:['https://lh3.googleusercontent.com/fixture-photo=w200']}]}));

test('recovery does not conflate distinct provider query identities', () => withBadgeFixture(async f => {
  const url='https://fixture.invalid/photo?id=second';
  const observed=await readRecovery(f,url); assert.equal(observed.value.editable,true);
}, {raw:{feeds:{A:[{url:'https://fixture.invalid/photo?id=second',rating:1,isBroken:true}]}},
  googleIdentityReader:()=>[{url:'/api/google-photos/proxy/id',identitySourceUrls:['https://fixture.invalid/photo?id=first']}]}));

test('recovery refuses saved fields that a later broad writer would lose', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f);
  const changed=f.disk(); changed.feeds.A[0].source='curated';
  f.h.captured.domain.collections.A[0].source='';
  fs.writeFileSync(f.jsonPath,JSON.stringify(changed));
  let response=await saveRecovery(f,observed.value.expected);
  assert.equal(response.status,409); assert.equal(f.disk().feeds.A[0].source,'curated');
  delete changed.feeds.A[0].source; delete f.h.captured.domain.collections.A[0].source;
  changed.widgets={extra:'keep-me'}; fs.writeFileSync(f.jsonPath,JSON.stringify(changed));
  response=await saveRecovery(f,observed.value.expected);
  assert.equal(response.status,409); assert.equal(f.disk().widgets.extra,'keep-me');
}, {raw:recoveryRaw}));

test('recovery observation refuses an occurrence replaced at the same URL and index', () => withBadgeFixture(async f => {
  const observed=await readRecovery(f);
  const changed=f.disk(); changed.feeds.A[0].localReferenceId='replacement';
  f.h.captured.domain.collections.A[0].localReferenceId='replacement';
  fs.writeFileSync(f.jsonPath,JSON.stringify(changed));
  const response=await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
  assert.equal(response.status,409);
  assert.equal(f.disk().feeds.A[0].localReferenceId,'replacement');
  assert.equal(f.disk().feeds.A[0].isBroken,true);
}, {raw:{feeds:{A:[{url:'fixture-photo',rating:1,isBroken:true,localReferenceId:'original'}]}}}));

test('recovery refuses an anonymous replacement with identical visible fields', () => withBadgeFixture(async f => {
  const observed = await readRecovery(f);
  const before = fs.readFileSync(f.jsonPath);
  f.h.captured.domain.collections.A[0] = {...f.h.captured.domain.collections.A[0]};
  const response = await saveRecovery(f, observed.value.expected, {isBroken:false,rating:null});
  assert.equal(response.status,409);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}, {raw:recoveryRaw}));

test('recovery does not falsely confirm an anonymous replacement already in the requested state', () => withBadgeFixture(async f => {
  const observed = await readRecovery(f);
  const replacement = {...f.h.captured.domain.collections.A[0], isBroken:false, rating:null};
  f.h.captured.domain.collections.A[0] = replacement;
  const saved = f.disk(); saved.feeds.A[0] = {...saved.feeds.A[0],isBroken:false,rating:null};
  fs.writeFileSync(f.jsonPath,JSON.stringify(saved));
  const before = fs.readFileSync(f.jsonPath);
  const response = await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null});
  assert.equal(response.status,409);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}, {raw:recoveryRaw}));

test('an exact committed recovery retry is accepted but cannot change its score', () => withBadgeFixture(async f => {
  const observed = await readRecovery(f), patch = {isBroken:false,rating:null};
  assert.equal((await saveRecovery(f,observed.value.expected,patch)).status,200);
  assert.equal((await saveRecovery(f,observed.value.expected,patch)).status,200);
  const before = fs.readFileSync(f.jsonPath);
  assert.equal((await saveRecovery(f,observed.value.expected,{isBroken:false,rating:8})).status,409);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}, {raw:recoveryRaw}));


test('an in-place mutation cannot inherit a prior recovery observation', () => withBadgeFixture(async f => {
  const observed = await readRecovery(f);
  Object.assign(f.h.captured.domain.collections.A[0], {isBroken:false,rating:null});
  const saved = f.disk(); Object.assign(saved.feeds.A[0], {isBroken:false,rating:null});
  fs.writeFileSync(f.jsonPath,JSON.stringify(saved));
  assert.equal((await saveRecovery(f,observed.value.expected,{isBroken:false,rating:null})).status,409);
}, {raw:recoveryRaw}));

test('a replacement after a recovery cannot inherit its exact-retry receipt', () => withBadgeFixture(async f => {
  const observed = await readRecovery(f), patch = {isBroken:false,rating:null};
  assert.equal((await saveRecovery(f,observed.value.expected,patch)).status,200);
  f.h.captured.domain.collections.A[0] = {...f.h.captured.domain.collections.A[0]};
  assert.equal((await saveRecovery(f,observed.value.expected,patch)).status,409);
}, {raw:recoveryRaw}));

test('screensaver HTTP accepts an already-inactive explicit off without accepting invalid input', async t => {
  const initialState = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: false };
  const h = appFixture('test', { realEnvironment: true, realApp: true, realTransport: true,
    realDispatcher: true, port: 0, initialState });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  await new Promise(resolve => app.server.listen(0, resolve));
  const url = `http://127.0.0.1:${app.server.address().port}/api/state/screensaver`;
  const post = active => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(url).origin },
    body: JSON.stringify({ active }) });
  const off = await post(false);
  assert.equal(off.status, 200); assert.equal((await off.json()).screensaverActive, false);
  assert.equal((await post('false')).status, 400);
});

test('screensaver HTTP retries an owned kiosk kill that previously threw', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: true };
  let kills = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0, isServerListening: () => true,
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() {
      if (++kills === 1) throw new Error('fixture kill failed');
      onExit(); return true;
    } }) });
  kiosk.launchKioskBrowser(true); await new Promise(setImmediate);
  const h = appFixture('test', { realEnvironment: true, realApp: true, realTransport: true,
    realDispatcher: true, port: 0, initialState: state, kioskRuntime: kiosk });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  await new Promise(resolve => app.server.listen(0, resolve));
  const url = `http://127.0.0.1:${app.server.address().port}/api/state/screensaver`;
  const off = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(url).origin },
    body: JSON.stringify({ active: false }) });
  assert.equal((await off()).status, 500); assert.equal(kills, 1);
  assert.equal((await off()).status, 200); assert.equal(kills, 2);
});

test('application stop awaits real kiosk-owner close and refuses restart of disposed lifetime', async () => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { screensaverActive: true }; let close, kills = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, setCpuGovernor: async () => {}, stopTimeoutMs: 1000,
    launchChromiumKiosk: (_p, _m, onExit) => { close = onExit; return { kill() { kills++; return true; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  const h = appFixture('production', { initialState: state, kioskRuntime: kiosk });
  const app = h.exports.createApplication(); app.startServer();
  let finished = false; const stopping = app.stopServer().then(() => { finished = true; });
  await flush();
  assert.equal(kills, 1); assert.equal(finished, false);
  assert.equal(state.screensaverActive, true); assert.equal(kiosk.isBrowserRunning(), true);
  close(); await stopping;
  assert.equal(state.screensaverActive, false); assert.equal(kiosk.isBrowserRunning(), false);
  assert.throws(() => app.startServer(), /stopped.*fresh lifetime/);
});

test('timed-out application stop remains retryable and retains its kiosk handle', async () => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { screensaverActive: true }; let close, kills = 0, launches = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, setCpuGovernor: async () => {}, stopTimeoutMs: 20,
    launchChromiumKiosk: (_p, _m, onExit) => { launches++; close = onExit; return { kill() { kills++; return true; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  const h = appFixture('production', { initialState: state, kioskRuntime: kiosk });
  const app = h.exports.createApplication(); app.startServer();
  await assert.rejects(app.stopServer(), error => error instanceof AggregateError && /close timed out/.test(error.errors[0].message));
  assert.equal(kiosk.isBrowserRunning(), true); assert.equal(state.screensaverActive, true);
  const retry = app.stopServer(); await flush();
  assert.equal(kills, 2); assert.equal(launches, 1);
  close(); await retry;
  assert.equal(kiosk.isBrowserRunning(), false); assert.equal(state.screensaverActive, false);
});


test('real HTTP and owner close the synthetic kiosk even when external cache reads fail', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: true };
  let cacheFailed = false, cacheReads = 0, close, signal;
  const signalled = new Promise(resolve => { signal = resolve; });
  const h = appFixture('test', { realEnvironment: true, realApp: true, realTransport: true, realDispatcher: true,
    port: 0, initialState: state, failAt: { googleCacheRead: () => { cacheReads++; if (cacheFailed) throw new Error('fixture cache failed'); } },
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet, setCpuGovernor: async () => {},
      launchChromiumKiosk: (_port, _mode, onExit) => { close = onExit; return { kill() { signal(); return true; } }; } }) });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  await new Promise(resolve => app.server.listen(0, resolve));
  h.captured.domain.launchKioskBrowser(true); await flush();
  const feed = [{ url: 'fixture', retained: { value: 1 } }]; state.photosList = feed;
  cacheReads = 0; cacheFailed = true;
  const root = `http://127.0.0.1:${app.server.address().port}`;
  const off = fetch(root + '/api/state/screensaver', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: root }, body: JSON.stringify({ active: false }) });
  await signalled; assert.equal(state.screensaverActive, true);
  close(); const response = await off;
  assert.equal(response.status, 200); const body = await response.json();
  assert.equal(body.screensaverActive, false); assert.equal(body.state.runtime.screensaverActive, false);
  assert.equal(body.state.runtime.browserRunning, false); assert.equal(cacheReads, 0);
  assert.equal(state.photosList, feed, 'display path preserves the feed owner');
});


test('actual idle publication survives cache-context failure and normal behavior recovers', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const { createIdleDaemonRuntime } = require('./runtime/idleDaemon.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: false, inactivityTimeout: 1000 };
  let cacheFailed = false, cacheReads = 0, idleMs = 2000, idle, launches = 0;
  const h = appFixture('test', { realDispatcher: true, initialState: state,
    failAt: { googleCacheRead: () => { cacheReads++; if (cacheFailed) throw new Error('fixture cache unavailable'); } },
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet, setCpuGovernor: async () => {},
      launchChromiumKiosk: (_port, _mode, close) => { launches++; return { kill() { close(); return true; } }; } }),
    idleFactory: options => { idle = createIdleDaemonRuntime({ ...options, log: quiet, getIdleTime: async () => idleMs,
      isAudioPlaying: async () => false, isSessionInhibited: async () => false }); return idle; } });
  const app = h.exports.createApplication(); app.server.listen(0); t.after(() => app.stopServer());
  const feed = [{ url: 'fixture', retained: { value: 1 } }]; state.photosList = feed;
  cacheFailed = true;
  assert.throws(() => h.captured.actualDispatcher.broadcastStateSync(), /fixture cache unavailable/, 'negative control: the full context really fails');
  const readsBefore = cacheReads;
  await idle.tick(); await idle.tick(); await idle.tick(); await flush();
  const emitted = () => h.effects.filter(([name, event]) => name === 'emit' && event === 'state-sync').map(([, , value]) => value);
  assert.equal(launches, 1); assert.equal(state.screensaverActive, true);
  assert.equal(cacheReads, readsBefore, 'idle publication uses no unrelated cache context');
  assert.equal(emitted().at(-1).screensaverActive, true);
  assert.equal(emitted().at(-1).runtime.browserRunning, true);
  assert.equal(state.photosList, feed, 'idle publication preserves the feed owner');
  cacheFailed = false; h.captured.actualDispatcher.broadcastStateSync();
  idleMs = 0; await idle.tick(); await flush();
  assert.equal(state.screensaverActive, false); assert.equal(emitted().at(-1).screensaverActive, false);
  await idle.tick(); // Observe continued recent activity after the owner's suppression.
  idleMs = 2000; await idle.tick(); await idle.tick(); await idle.tick(); await flush();
  assert.equal(launches, 2); assert.equal(emitted().at(-1).screensaverActive, true);
});

test('local preparation keeps a published reference coherent when inventory COMMIT is unconfirmed', async t => {
  const os=require('node:os'),{DatabaseSync}=require('node:sqlite');
  const codec=require('./config/collectionsCodec.js'),manualStore=require('./services/manualFeedStore.js');
  for (const mode of ['before','after']) await t.test(mode,async t=>{
    const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-inventory-'));
    const jsonPath=path.join(directory,'collections.json'),url='https://fixture.invalid/synthetic-local';
    const collections={A:[{url,rating:6}]};
    const source=JSON.stringify({feeds:collections,extension:{keep:'synthetic'},privatePhotoComments:{version:1,entries:{}}});
    fs.writeFileSync(jsonPath,source);
    const db=new DatabaseSync(':memory:');let failure=null,failed=0;
    const adapter={
      exec(sql){if(sql==='COMMIT' && failure){const kind=failure;failure=null;failed++;if(kind==='after')db.exec(sql);throw new Error('synthetic inventory acknowledgement failure');}return db.exec(sql);},
      prepare(...args){return db.prepare(...args);}
    };
    const store=manualStore.initializeManualFeedStore(adapter);store.close=()=>db.close();
    const manualStoreAdapter={...manualStore,openPrivateManualFeedStore:()=>store};
    const h=appFixture('test',{realTransport:true,realApp:true,port:0,realPlayback:true,manualStoreAdapter,
      extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
      snapshotLoader:()=>({collections,persistedState:{}}),googleIdentityReader:()=>[],
      curationCodec:{
        prepareLocalReference:(options,selection)=>codec.prepareLocalReference({...options,jsonPath},selection),
        readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
        occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds
      }});
    const app=h.exports.createApplication();
    t.after(async()=>{try{await app.stopServer();}finally{fs.rmSync(directory,{recursive:true,force:true});
      if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}});
    await new Promise(resolve=>app.server.listen(0,resolve));
    const origin='http://127.0.0.1:'+app.server.address().port;
    const prepare=()=>fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url})
    });
    failure=mode;
    const first=await prepare();assert.equal(first.status,503);assert.equal(failed,1);
    const saved=fs.readFileSync(jsonPath,'utf8'),row=JSON.parse(saved).feeds.A[0];
    assert.match(row.localReferenceId,/^[0-9a-f-]{36}$/);
    assert.equal(saved.replace(',"localReferenceId": "'+row.localReferenceId+'"',''),source);
    assert.equal(collections.A[0].localReferenceId,row.localReferenceId,'published disk reference must also reach runtime');
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);

    const changed=JSON.parse(saved);changed.feeds.A[0].rating=9;
    const newer=JSON.stringify(changed);fs.writeFileSync(jsonPath,newer);
    assert.equal((await prepare()).status,409,'a newer disk-only edit is not overwritten');
    assert.equal(fs.readFileSync(jsonPath,'utf8'),newer);
    collections.A[0].rating=9;
    const retry=await prepare();assert.equal(retry.status,200);
    const confirmed=await retry.json();assert.equal(confirmed.reference.id,row.localReferenceId);
    assert.equal(fs.readFileSync(jsonPath,'utf8'),newer,'retry reuses the reference and preserves newer data');
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);
  });
});

test('explicit duplicate local choice binds owner, row and raw bytes through real app HTTP and SQLite', async t => {
  const os=require('node:os'),{DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const codec=require('./config/collectionsCodec.js'),manualStore=require('./services/manualFeedStore.js');
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-duplicate-choice-'));
  const jsonPath=path.join(directory,'collections.json'),url='https://fixture.invalid/shared';
  const source='{"extension":{"opaque":9007199254740993,"nested":{"v":1,"v":2}},"feeds":{"A":[{"url":"'+url+'","rating":4},{"url":"'+url+'","rating":2}],"B":[{"url":"'+url+'","rating":8}]},"privatePhotoComments":{"version":1,"entries":{"url:'+url+'":"private synthetic comment"}}}';
  fs.writeFileSync(jsonPath,source);
  const collections=JSON.parse(source).feeds,db=new DatabaseSync(':memory:');
  const store=manualStore.initializeManualFeedStore(db);store.close=()=>db.close();
  let alias=false;
  const h=appFixture('test',{realTransport:true,realApp:true,realEnvironment:true,port:0,realPlayback:true,
    manualStoreAdapter:{...manualStore,openPrivateManualFeedStore:()=>store},
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
    snapshotLoader:()=>({collections,persistedState:{}}),
    googleIdentityReader:()=>alias?[{id:'external-fixture',url:'https://fixture.invalid/other',identitySourceUrls:[url]}]:[],
    curationCodec:{
      prepareLocalReference:(options,selection)=>codec.prepareLocalReference({...options,jsonPath},selection),
      readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
      occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds
    }});
  const app=h.exports.createApplication();
  t.after(async()=>{try{await app.stopServer();}finally{fs.rmSync(directory,{recursive:true,force:true});
    if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}});
  await new Promise(resolve=>app.server.listen(0,resolve));
  const origin='http://127.0.0.1:'+app.server.address().port,headers={Origin:origin,'Content-Type':'application/json'};
  const post=(suffix,body)=>fetch(origin+'/api/admin/manual-feeds'+suffix,{method:'POST',headers,body:JSON.stringify(body)});
  const observe=async()=>{
    const response=await fetch(origin+'/api/admin/photo-occurrence?url='+encodeURIComponent(url));
    assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);
    return response.json();
  };
  const token=(view,pool,index)=>{
    const row=view.occurrences.find(item=>item.pool===pool && item.index===index);assert.ok(row);
    return {index:row.index,expected:row.expected,savedExpected:row.savedExpected,rawExpected:view.rawExpected};
  };
  const view=await observe();assert.equal(view.editable,true);assert.equal(view.count,3);
  assert(!JSON.stringify(view).includes('private synthetic comment'),'private comment is not in the observation');
  const choice=token(view,'A',1),body={scope:'local:A',url,occurrence:choice};
  assert.equal((await post('/prepare-local-selection',{scope:'local:A',url})).status,409,'old clients still refuse ambiguous URLs');
  assert.equal((await post('/prepare-local-selection',{...body,scope:'local:B'})).status,409);
  assert.equal((await post('/prepare-local-selection',{...body,occurrence:{...choice,expected:'0'.repeat(64)}})).status,409);
  fs.writeFileSync(jsonPath,source+' ');
  assert.equal((await post('/prepare-local-selection',body)).status,409,'raw-only edit invalidates the selection');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),source+' ');
  fs.writeFileSync(jsonPath,source);
  alias=true;
  assert.equal((await post('/prepare-local-selection',body)).status,409,'a later observed external alias refuses assignment');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),source);
  alias=false;
  const result=await post('/prepare-local-selection',body);assert.equal(result.status,200);
  const prepared=await result.json(), id=prepared.reference.id, saved=fs.readFileSync(jsonPath,'utf8');
  assert.match(id,/^[0-9a-f-]{36}$/);
  assert.equal(saved.replace(',"localReferenceId": "'+id+'"',''),source,'all other bytes survive');
  assert.equal(collections.A[1].localReferenceId,id);assert.equal(collections.A[0].localReferenceId,undefined);
  assert.equal(collections.B[0].localReferenceId,undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0,'preparing creates no feed');
  const fresh=await observe(), reused=await post('/prepare-local-selection',{...body,occurrence:token(fresh,'A',1)});
  assert.equal(reused.status,200);assert.deepEqual((await reused.json()).reference,prepared.reference);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),saved,'reuse does not rewrite');
  const payload={requestId:randomUUID(),name:'Synthetic duplicate choice',members:[prepared.reference]};
  const preview=await post('/preview',payload);assert.equal(preview.status,200);
  const observed=await preview.json();assert.equal(observed.canCreate,true);
  assert.equal(observed.revision.split('.').at(-1),prepared.sourceExpected,'preview preserves the chosen source observation');
  assert(!JSON.stringify(observed).includes('private synthetic comment'));
  const created=await post('',{...payload,expected:observed.revision});assert.equal(created.status,201);
  const feed=await created.json();
  const selected=await post('/resolve-manual-selection',{id:feed.id,url});
  assert.equal(selected.status,200);const selectedBody=await selected.json();
  assert.deepEqual(selectedBody.reference,prepared.reference);assert.match(selectedBody.sourceExpected,/^[a-f0-9]{64}$/);
  const displayed=await post('/resolve-manual-selection',{id:feed.id,url,includeObservation:true});
  assert.equal(displayed.status,200);const displayedBody=await displayed.json();
  assert.equal(displayedBody.sourceExpected,selectedBody.sourceExpected);
  assert.deepEqual(displayedBody.observation,{pool:'A',position:1});
  const additional=Array.from({length:21},()=>({url,rating:4}));
  const later=JSON.parse(saved);later.feeds.A.unshift(...additional);fs.writeFileSync(jsonPath,JSON.stringify(later));
  collections.A.unshift(...additional);
  const laterChoice=await post('/resolve-manual-selection',{id:feed.id,url,includeObservation:true});
  assert.equal(laterChoice.status,200,'a saved ID stays manageable after moving past the bounded review list');
  const laterBody=await laterChoice.json();assert.deepEqual(laterBody.reference,prepared.reference);
  assert.deepEqual(laterBody.observation,{pool:'A',position:22});assert.notEqual(laterBody.sourceExpected,displayedBody.sourceExpected);
  const another={requestId:randomUUID(),name:'Stale source observation',members:[prepared.reference]};
  const laterPreview=await (await post('/preview',another)).json();
  const staleRevision=laterPreview.revision.slice(0,laterPreview.revision.lastIndexOf('.')+1)+displayedBody.sourceExpected;
  assert.equal((await post('',{...another,expected:staleRevision})).status,409,'old source stamp cannot create a feed after the row moved');
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,1);
});

test('explicit duplicate choice remains reviewable after unconfirmed inventory COMMIT', async t => {
  const os=require('node:os'),{DatabaseSync}=require('node:sqlite');
  const codec=require('./config/collectionsCodec.js'),manualStore=require('./services/manualFeedStore.js');
  for (const mode of ['before','after']) await t.test(mode,async t=>{
    const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-choice-commit-'));
    const jsonPath=path.join(directory,'collections.json'),url='https://fixture.invalid/duplicate';
    const collections={A:[{url,rating:6},{url,rating:3}],B:[{url,rating:8}]};
    const source=JSON.stringify({feeds:collections,extension:{keep:'synthetic'},privatePhotoComments:{version:1,entries:{}}});
    fs.writeFileSync(jsonPath,source);
    const db=new DatabaseSync(':memory:');let failure=null;
    const adapter={
      exec(sql){if(sql==='COMMIT' && failure){const kind=failure;failure=null;if(kind==='after')db.exec(sql);throw new Error('synthetic inventory failure');}return db.exec(sql);},
      prepare(...args){return db.prepare(...args);}
    };
    const store=manualStore.initializeManualFeedStore(adapter);store.close=()=>db.close();
    const h=appFixture('test',{realTransport:true,realApp:true,realEnvironment:true,port:0,realPlayback:true,
      manualStoreAdapter:{...manualStore,openPrivateManualFeedStore:()=>store},
      extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
      snapshotLoader:()=>({collections,persistedState:{}}),googleIdentityReader:()=>[],
      curationCodec:{
        prepareLocalReference:(options,selection)=>codec.prepareLocalReference({...options,jsonPath},selection),
        readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
        occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds
      }});
    const app=h.exports.createApplication();
    t.after(async()=>{try{await app.stopServer();}finally{fs.rmSync(directory,{recursive:true,force:true});
      if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}});
    await new Promise(resolve=>app.server.listen(0,resolve));
    const origin='http://127.0.0.1:'+app.server.address().port,headers={Origin:origin,'Content-Type':'application/json'};
    const observe=async()=>{
      const v=await (await fetch(origin+'/api/admin/photo-occurrence?url='+encodeURIComponent(url))).json();
      const row=v.occurrences.find(item=>item.pool==='A' && item.index===1);
      return {index:row.index,expected:row.expected,savedExpected:row.savedExpected,rawExpected:v.rawExpected};
    };
    const prepare=occurrence=>fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
      method:'POST',headers,body:JSON.stringify({scope:'local:A',url,occurrence})
    });
    const reviewed=await observe();failure=mode;
    assert.equal((await prepare(reviewed)).status,503);
    const saved=fs.readFileSync(jsonPath,'utf8'),id=JSON.parse(saved).feeds.A[1].localReferenceId;
    assert.match(id,/^[0-9a-f-]{36}$/);assert.equal(collections.A[1].localReferenceId,id);
    assert.equal(saved.replace(',"localReferenceId": "'+id+'"',''),source);
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);
    assert.equal((await prepare(reviewed)).status,409,'the original raw/row observations are stale');
    const fresh=await observe(),confirmed=await prepare(fresh);assert.equal(confirmed.status,200);
    assert.equal((await confirmed.json()).reference.id,id,'a deliberate fresh review reuses the existing ID');
    assert.equal(fs.readFileSync(jsonPath,'utf8'),saved);
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);
  });
});


test('Picker review local owner returns proxy IDs only while saved and runtime collections match',t=>{
  const directory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lumina-review-local-owner-'));
  const jsonPath=path.join(directory,'collections.json'),codec=require('./config/collectionsCodec.js');
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const h=appFixture('test',{curationCodec:{readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
    occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds}});
  h.exports.createApplication();
  const collections=h.captured.routes.collections;
  collections.A=[{url:'/api/google-photos/media/LOCAL%5fID?w=64'},{url:'https://other.invalid/api/google-photos/media/ABSOLUTE?w=64'},{url:'https://example.invalid/elsewhere'}];
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:collections}));const before=fs.readFileSync(jsonPath);
  assert.deepEqual([...h.captured.routes.readLocalGoogleIdsForReview()],['LOCAL_ID','ABSOLUTE']);
  assert.deepEqual(fs.readFileSync(jsonPath),before,'observation does not write the local owner');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[{url:'/different'}]}}));const changed=fs.readFileSync(jsonPath);
  assert.throws(()=>h.captured.routes.readLocalGoogleIdsForReview(),/Local review owner unavailable/);
  assert.deepEqual(fs.readFileSync(jsonPath),changed);
});


test('HTTP state negotiates gzip without changing state or commands', async () => {
  const http = require('node:http'), { gunzipSync, brotliDecompressSync } = require('node:zlib');
  const routeFile = path.join(__dirname, 'routes.js'), nativeRequire = createRequire(routeFile), routeModule = { exports: {} };
  compileFunction(fs.readFileSync(routeFile, 'utf8'), ['module', 'require'], { filename: routeFile })(
    routeModule, name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] }
      : name === './services/weather.js' ? {} : nativeRequire(name)
  );
  const commands = [];
  const h = appFixture('test', {
    realEnvironment: true, realApp: true, realTransport: true, port: 0, routeAdapter: routeModule.exports,
    manualDispatch: command => {
      commands.push(command);
      if (command.type === 'select-categories') h.state.currentCategory = command.payload.categories;
      else if (command.type === 'set-screensaver-active') h.state.screensaverActive = command.payload.active;
      else Object.assign(h.state, command.payload);
      return { displayIntent: true };
    }
  });
  const application = h.exports.createApplication();
  h.state.photosList = photos(3000);
  await new Promise(resolve => application.server.listen(0, resolve));
  const port = application.server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const request = (route, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method,
      headers: { ...headers, ...(body ? { Origin: origin, 'Content-Type': 'application/json' } : {}) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  try {
    const plain = await request('/api/state');
    const encoded = await request('/api/state', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(encoded.status, 200);
    assert.equal(encoded.headers['content-encoding'], 'gzip');
    assert.match(encoded.headers.vary || '', /accept-encoding/i);
    assert.deepEqual(JSON.parse(gunzipSync(encoded.bytes)), JSON.parse(plain.bytes));
    assert.ok(encoded.bytes.length < plain.bytes.length / 2);
    const brotli = await request('/api/state', { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(brotli.headers['content-encoding'], 'br');
    assert.deepEqual(JSON.parse(brotliDecompressSync(brotli.bytes)), JSON.parse(plain.bytes));
    const cached = await request('/api/state', { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': plain.headers.etag } });
    assert.equal(cached.status, 304); assert.equal(cached.bytes.length, 0);
    assert.match(cached.headers.vary || '', /accept-encoding/i);

    const refused = await request('/api/state', { headers: { 'Accept-Encoding': 'gzip;q=0, identity;q=1' } });
    assert.equal(refused.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(refused.bytes), JSON.parse(plain.bytes));
    for (const encoding of ['gzip', 'br']) {
      const head = await request('/api/state', { method: 'HEAD', headers: { 'Accept-Encoding': encoding } });
      assert.equal(head.status, 200); assert.equal(head.bytes.length, 0);
      assert.equal(head.headers['content-length'], undefined, 'HEAD must not claim the uncompressed length');
    }
    const unrelated = await request('/api/config', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.ok(unrelated.bytes.length > 64 * 1024, 'unrelated response must exceed the compression threshold');
    assert.equal(unrelated.headers['content-encoding'], undefined);
    const invalid = await request('/api/state', { method: 'PATCH', body: { nightPercentage: -1 },
      headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(invalid.status, 400); assert.equal(invalid.headers['content-encoding'], undefined);
    const patched = await request('/api/state', { method: 'PATCH', body: { theme: 'dark' },
      headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(patched.status, 200); assert.equal(patched.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(gunzipSync(patched.bytes)).theme, 'dark');
    assert.equal(commands.length, 1, 'no HTTP request is replayed');
    const categories = await request('/api/state/categories', { method: 'POST', body: { categories: ['A'] },
      headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(categories.status, 200); assert.equal(categories.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(gunzipSync(categories.bytes)).state.currentCategory, 'A');
    const screen = await request('/api/state/screensaver', { method: 'POST', body: { active: true },
      headers: { 'Accept-Encoding': 'br' } });
    assert.equal(screen.status, 200); assert.equal(screen.headers['content-encoding'], 'br');
    assert.equal(JSON.parse(brotliDecompressSync(screen.bytes)).state.screensaverActive, true);
    assert.deepEqual(commands.map(command => command.type), ['patch-state', 'select-categories', 'set-screensaver-active']);

    // Pool edits also return the large state; exercise the real route with fixture data.
    application.curatedCollections.A = photos(3000);
    const plainPhotos = await request('/api/pools/A/photos');
    const gzipPhotos = await request('/api/pools/A/photos', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(plainPhotos.status, 200);
    assert.ok(plainPhotos.bytes.length > 64 * 1024);
    assert.equal(plainPhotos.headers['content-encoding'], undefined);
    assert.equal(gzipPhotos.headers['content-encoding'], 'gzip');
    assert.match(gzipPhotos.headers.vary || '', /accept-encoding/i);
    assert.deepEqual(JSON.parse(gunzipSync(gzipPhotos.bytes)), JSON.parse(plainPhotos.bytes));
    const brPhotos = await request('/api/pools/A/photos', { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(brPhotos.headers['content-encoding'], 'br');
    assert.deepEqual(JSON.parse(brotliDecompressSync(brPhotos.bytes)), JSON.parse(plainPhotos.bytes));
    const noEncoding = await request('/api/pools/A/photos', { headers: { 'Accept-Encoding': 'gzip;q=0, identity;q=1' } });
    assert.equal(noEncoding.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(noEncoding.bytes), JSON.parse(plainPhotos.bytes));
    const headPool = await request('/api/pools/A/photos', { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(headPool.status, 200); assert.equal(headPool.bytes.length, 0);
    assert.equal(headPool.headers['content-length'], undefined);

    const beforePoolCommands = commands.length, body = { policy: { maxPhotos: 500 } };
    const plainPool = await request('/api/pools/A', { method: 'PATCH', body });
    const gzipPool = await request('/api/pools/A', { method: 'PATCH', body, headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(plainPool.status, 200); assert.equal(gzipPool.status, 200);
    assert.equal(plainPool.headers['content-encoding'], undefined);
    assert.equal(gzipPool.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(gunzipSync(gzipPool.bytes)), JSON.parse(plainPool.bytes));
    assert.deepEqual(commands.slice(beforePoolCommands).map(command => command.type), ['set-pool-policy', 'set-pool-policy']);

    const { chromium } = require('@playwright/test');
    const browser = await chromium.launch({ executablePath: process.env.LUMINA_CHROMIUM_PATH || '/usr/bin/chromium-browser',
      headless: true, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.goto(origin + '/api/state');
      const observed = await page.evaluate(async () => {
        const response = await fetch('/api/state');
        const data = await response.json();
        return { encoding: response.headers.get('content-encoding'), photos: data.photosList.length, theme: data.theme };
      });
      assert.deepEqual(observed, { encoding: 'br', photos: 3000, theme: 'dark' });
    } finally { await browser.close(); }
  } finally {
    application.server.closeAllConnections();
    await new Promise(resolve => application.server.close(resolve));
  }
});

test('local pool export uses the application collection owner', () => {
  const calls=[];
  const h=appFixture('test',{curationCodec:{exportLocalPoolMetadata:options=>{calls.push(options);return 'synthetic-export';}}});
  h.exports.createApplication();
  assert.equal(h.captured.routes.readLocalPoolExport(false),'synthetic-export');
  assert.equal(h.captured.routes.readLocalPoolExport(true),'synthetic-export');
  assert.deepEqual(calls.map(call=>call.includePrivateComments),[false,true]);
  assert.ok(calls.every(call=>call.jsonPath===path.join(__dirname,'../curated_collections.json')));
});


test('unsafe local managed JSON keeps playback available and refuses changed metadata',()=>withBadgeFixture(async f=>{
  const original=fs.readFileSync(f.jsonPath,'utf8');
  const rows=f.h.captured.domain.collections.A;
  f.h.state.currentCategory='A';f.h.state.photosList=rows;f.h.state.activePhoto=rows[0];
  f.listeners.get('report-photo-metadata')({url:'fixture-image',orientation:'landscape',width:1024});
  await new Promise(setImmediate);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),original);
  assert.equal(f.h.captured.domain.collections.A[0].width,undefined,'unsaved library observation stays unpublished');
  assert.equal(f.h.state.photosList[0].width,1024,'playback retains its observed dimensions');
  assert.ok(f.h.effects.some(([type,event])=>type==='emit' && event==='state-sync'));
  await reportBroken(f,'fixture-image',500);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),original);
  assert.notEqual(f.h.captured.domain.collections.A[0].isBroken,true);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
},{rawText:'{"feeds":{"A":[{"url":"fixture-image","rating":8,"other":1e400},{"url":"healthy-fixture","rating":8}]}}'}));

test('assembled local curation refuses a changed reference before allowing a fresh edit',()=>withBadgeFixture(async f=>{
  const url='curated-fixture',endpoint=f.baseUrl+'/api/admin/photo-curation';
  const read=async()=>{const response=await fetch(endpoint+'?url='+encodeURIComponent(url));assert.equal(response.status,200);return response.json();};
  const write=async(payload)=>{const response=await fetch(endpoint,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});return {status:response.status,body:await response.json()};};
  const before=await read();
  const next=f.disk();next.feeds.A[0].localReferenceId='source-b';
  fs.writeFileSync(f.jsonPath,JSON.stringify(next));
  f.h.captured.domain.collections.A[0].localReferenceId='source-b';
  const saved=fs.readFileSync(f.jsonPath,'utf8');
  const payload=patch=>({url,patch,expected:before.expected,capability:before.capability});
  assert.equal((await write(payload({rating:8}))).status,409);
  assert.equal((await write(payload({rating:6}))).status,409);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),saved);
  assert.equal(f.h.captured.domain.collections.A[0].rating,6);
  const fresh=await read();
  assert.equal((await write({...payload({rating:8}),expected:fresh.expected})).status,200);
  assert.equal(f.disk().feeds.A[0].rating,8);
  assert.equal(f.disk().feeds.A[0].localReferenceId,'source-b');
  assert.equal(f.h.captured.domain.collections.A[0].rating,8);
},{raw:{feeds:{A:[{url:'curated-fixture',rating:6,loved:false,localReferenceId:'source-a'}]}}}));


// Declared project owner must not be silently replaced by an inherited setting.
for (const [name, override] of [
  ['lock changed', { LUMINA_WRITER_LOCK_FILE: '/fixture/other.lock' }],
  ['lock empty', { LUMINA_WRITER_LOCK_FILE: '' }],
  ['manual feed changed', { LUMINA_MANUAL_FEEDS_DIR: '/fixture/other-feeds' }],
  ['manual feed empty', { LUMINA_MANUAL_FEEDS_DIR: '' }],
  ['both empty', { LUMINA_WRITER_LOCK_FILE: '', LUMINA_MANUAL_FEEDS_DIR: '' }]
]) {
  test(`declared project owner refuses inherited ${name} before any owner or snapshot`, t => {
    const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-declared-owner-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dotenvFile = path.join(dir, '.env');
    fs.writeFileSync(dotenvFile, 'LUMINA_WRITER_LOCK_FILE=/fixture/declared.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/declared-feeds\n');
    let admissions = 0, reads = 0;
    const h = appFixture('production', { dotenvFile, extraEnv: override,
      writerOwner: () => { admissions++; }, snapshotLoader: () => { reads++; throw new Error('snapshot must remain unread'); } });
    assert.throws(() => h.exports.createApplication(), /owner settings.*conflict/i);
    assert.equal(admissions, 0, 'no lock owner is admitted');
    assert.equal(reads, 0, 'no collection snapshot is read');
    assert.deepEqual(h.imports, ['./config/env.js']);
  });
}


// Matching declarations and environment-only setup must remain usable.
for (const declared of [true, false]) {
  test(`owner admission preserves ${declared ? 'matching dotenv' : 'environment-only'} settings`, t => {
    const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-owner-matching-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dotenvFile = path.join(dir, '.env');
    if (declared) fs.writeFileSync(dotenvFile, 'LUMINA_WRITER_LOCK_FILE=/fixture/declared.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/declared-feeds\n');
    const expectedFailure = new Error('fixture snapshot reached'); let lock, reads = 0;
    const h = appFixture('production', { dotenvFile,
      extraEnv: { LUMINA_WRITER_LOCK_FILE: '/fixture/declared.lock', LUMINA_MANUAL_FEEDS_DIR: '/fixture/declared-feeds' },
      writerOwner: value => { lock = value; }, snapshotLoader: () => { reads++; throw expectedFailure; } });
    assert.throws(() => h.exports.createApplication(), error => error === expectedFailure);
    assert.equal(lock, '/fixture/declared.lock'); assert.equal(reads, 1);
  });
}

test('actual dotenv read failure prevents application construction', t => {
  const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-unreadable-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let reads = 0;
  const dotenvFile = path.join(dir, '.env'); fs.mkdirSync(dotenvFile);
  assert.throws(() => appFixture('production', { dotenvFile,
    snapshotLoader: () => { reads++; throw new Error('snapshot must remain unread'); } }), /project environment.*read/i);
  assert.equal(reads, 0);
});


// A declared owner and a second app must share the same real kernel fence.
test('declared project owner refuses conflicting or occupied ownership across processes', { timeout: 20000 }, async t => {
  const os = require('node:os'), { spawn, spawnSync } = require('node:child_process'), { once } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-owner-process-'));
  const lock = path.join(dir, 'owner.lock'), feeds = path.join(dir, 'feeds'), ready = path.join(dir, 'ready');
  const dotenvFile = path.join(dir, '.env'), ownerModule = path.join(__dirname, 'runtime/writerOwnership.js');
  fs.writeFileSync(dotenvFile, `LUMINA_WRITER_LOCK_FILE=${JSON.stringify(lock)}\nLUMINA_MANUAL_FEEDS_DIR=${JSON.stringify(feeds)}\n`);
  const childCode = "const fs=require('node:fs'); require(process.argv[1]).acquireWriterOwnership(process.argv[2]); fs.writeFileSync(process.argv[3],'ready'); process.stdin.resume();";
  let holder = spawn(process.execPath, ['-e', childCode, ownerModule, lock, ready], { stdio: ['pipe', 'ignore', 'pipe'] });
  t.after(async () => {
    if (holder && holder.exitCode === null && holder.signalCode === null) {
      const exited = once(holder, 'exit'); holder.kill('SIGKILL'); await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(ready) && holder.exitCode === null && holder.signalCode === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(fs.existsSync(ready), 'the disposable holder acquired its lock');
  const owner = require('./runtime/writerOwnership.js').acquireWriterOwnership;
  for (const override of [
    { LUMINA_WRITER_LOCK_FILE: path.join(dir, 'other.lock') },
    { LUMINA_MANUAL_FEEDS_DIR: '' },
    { LUMINA_WRITER_LOCK_FILE: '', LUMINA_MANUAL_FEEDS_DIR: '' }
  ]) {
    let admissions = 0, reads = 0;
    const h = appFixture('production', { dotenvFile, extraEnv: override,
      writerOwner: value => { admissions++; return owner(value); }, snapshotLoader: () => { reads++; } });
    assert.throws(() => h.exports.createApplication(), /owner settings.*conflict/i);
    assert.equal(admissions, 0); assert.equal(reads, 0);
  }
  let reads = 0;
  const matching = appFixture('production', { dotenvFile, writerOwner: owner, snapshotLoader: () => { reads++; } });
  assert.throws(() => matching.exports.createApplication(), /writer ownership unavailable/i);
  assert.equal(reads, 0, 'a matching contender is fenced before reading its snapshot');
  const exited = once(holder, 'exit'); holder.kill('SIGKILL'); await exited; holder = null;
  const afterCrash = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).acquireWriterOwnership(process.argv[2]);', ownerModule, lock], { timeout: 5000, encoding: 'utf8' });
  assert.equal(afterCrash.status, 0, afterCrash.stderr);
});


test('HTTP state publishes canonical photo frame without flat aliases',()=>withBadgeFixture(async f=>{
  const {createDomainDispatcher}=require('./domain/dispatch.js');
  const photo={url:'fixture:canonical',title:'Synthetic',rating:8,googleBaseUrl:'SYNTHETIC_PRIVATE'};
  f.h.state.currentCategory='A';
  f.h.state.photosList=[photo];
  f.h.state.activePhoto=photo;
  const dispatcher=createDomainDispatcher(f.h.captured.domain);
  dispatcher.refreshSnapshot();
  const response=await fetch(f.baseUrl+'/api/state');
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(Object.hasOwn(body,'activePhoto'),false);
  assert.equal(Object.hasOwn(body,'activeSecondPhoto'),false);
  assert.equal(body.currentFrame.primary.url,photo.url);
  assert.equal(body.currentFrame.primary.rating,8);
  assert.equal(Object.hasOwn(body.currentFrame.primary,'googleBaseUrl'),false);
  assert.equal(f.h.state.activePhoto.googleBaseUrl,'SYNTHETIC_PRIVATE');
}));

test('local feed HTTP journey keeps occurrence identity through reopen and explicit replacement', async t => {
  const os = require('node:os'), { randomUUID } = require('node:crypto');
  const codec = require('./config/collectionsCodec.js');
  const { normalizeActiveCategories } = require('./config/activeCategories.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-local-journey-'));
  let app, selectedCategory = 'A';
  t.after(async () => {
    try { if (app) await app.stopServer(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const jsonPath = path.join(directory, 'collections.json'), url = 'https://fixture.invalid/same-photo';
  const note = 'PRIVATE-SYNTHETIC-NOTE';
  fs.writeFileSync(jsonPath, JSON.stringify({
    feeds: { A: [{ url, title: 'Original fixture', rating: 8, loved: true }] },
    privatePhotoComments: { version: 1, entries: { ['url:' + url]: note } }
  }));
  // The real codec is synchronous; do not leave the process environment changed across awaits.
  const withFixturePersistence = operation => {
    const previousEnv = process.env.NODE_ENV;
    try { delete process.env.NODE_ENV; return operation(); }
    finally { if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv; }
  };
  const open = async () => {
    const h = appFixture('production', {
      realApp: true, realEnvironment: true, realTransport: true, realPlayback: true, port: 0,
      extraEnv: { LUMINA_MANUAL_FEEDS_DIR: directory, LUMINA_WRITER_LOCK_FILE: '/fixture/owner.lock' },
      snapshotLoader: options => codec.loadCollectionsSnapshot({ ...options, jsonPath }),
      activeCategoriesLoader: options => normalizeActiveCategories({ categories: [selectedCategory] },
        options.availableCategories, options.fallbackCategory, options.retainUnavailable),
      googleIdentityReader: () => [],
      curationCodec: {
        prepareLocalReference: (options, selection) => withFixturePersistence(() => codec.prepareLocalReference({ ...options, jsonPath }, selection)),
        readPhotoCuration: options => codec.readPhotoCuration({ ...options, jsonPath }),
        occurrenceRuntimeFeeds: codec.occurrenceRuntimeFeeds
      }
    });
    app = h.exports.createApplication();
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    assert.equal(app.server.address().address, '127.0.0.1');
    const origin = 'http://127.0.0.1:' + app.server.address().port;
    const base = origin + '/api/admin/manual-feeds';
    const get = async suffix => {
      const response = await fetch(base + suffix);
      return { status: response.status, body: await response.json() };
    };
    const post = async (suffix, body) => {
      const response = await fetch(base + suffix, {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    const patch = async (suffix, body) => {
      const response = await fetch(base + suffix, {
        method: 'PATCH', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };
    return { get, post, patch };
  };
  const close = async () => { await app.stopServer(); app = null; };
  let client = await open();
  const prepared = await client.post('/prepare-local-selection', { scope: 'local:A', url });
  assert.equal(prepared.status, 200);
  const original = prepared.body.reference;
  assert.equal(original.source, 'local');
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].localReferenceId, original.id);

  const create = async name => {
    const request = { requestId: randomUUID(), name, members: [original] };
    const preview = await client.post('/preview', request);
    assert.equal(preview.status, 200); assert.equal(preview.body.canCreate, true);
    const body = { ...request, expected: preview.body.revision };
    const saved = await client.post('', body);
    assert.equal(saved.status, 201); assert.equal(saved.body.playbackEnabled, false);
    const retry = await client.post('', body);
    assert.equal(retry.status, 200); assert.equal(retry.body.reconciled, true);
    assert.equal(retry.body.id, saved.body.id);
    return saved.body.id;
  };
  const first = await create('Fixture first'), second = await create('Fixture second');
  assert.notEqual(first, second);
  assert.equal((await client.get('')).body.feeds.length, 2);
  const firstControl = await client.get('/' + first + '/playback');
  const enabled = await client.patch('/' + first + '/playback', { enabled: true, expectedRevision: firstControl.body.revision });
  assert.equal(enabled.status, 200); assert.equal(enabled.body.enabled, true);
  selectedCategory = 'manual:' + first;
  await close();

  client = await open();
  assert.equal(app.screensaverState.currentCategory, selectedCategory);
  assert.equal(app.screensaverState.activePhoto.url, url);
  assert.equal(app.screensaverState.activePhoto.rating, 8);
  for (const id of [first, second]) {
    const read = await client.get('/' + id);
    assert.equal(read.status, 200); assert.equal(read.body.playbackEnabled, id === first);
    assert.deepEqual(read.body.members.map(member => member.reference), [original]);
    assert.deepEqual(read.body.members.map(member => member.status), ['resolved']);
    assert(!JSON.stringify(read.body).includes(note), 'private note is not exposed');
  }
  await close();

  // Simulate a source replacement only while the fixture app is stopped.
  const before = JSON.parse(fs.readFileSync(jsonPath));
  withFixturePersistence(() => codec.saveCollectionsSnapshot({
    jsonPath, collections: { A: [{ url, title: 'Different fixture', rating: 3, loved: false }] }, state: {}
  }));
  const after = JSON.parse(fs.readFileSync(jsonPath));
  assert.deepEqual(after.privatePhotoComments, before.privatePhotoComments);
  assert.equal(after.feeds.A[0].localReferenceId, undefined);

  client = await open();
  assert.equal(app.screensaverState.currentCategory, selectedCategory);
  assert.deepEqual(app.screensaverState.photosList, [], 'a missing occurrence must have no playable rows');
  assert.equal(app.screensaverState.activePhoto, null, 'a missing occurrence must not start a same-URL replacement');
  for (const id of [first, second]) {
    const read = await client.get('/' + id);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.members.map(member => member.reference), [original]);
    assert.deepEqual(read.body.members.map(member => member.status), ['missing'], 'a matching URL is not identity');
  }
  const next = await client.post('/prepare-local-selection', { scope: 'local:A', url });
  assert.equal(next.status, 200);
  assert.equal(next.body.reference.source, 'local');
  assert.notEqual(next.body.reference.id, original.id);
  const control = await client.get('/' + first + '/playback');
  assert.equal(control.status, 200); assert.equal(control.body.enabled, true);
  const body = { missing: original, replacement: next.body.reference,
    expectedRevision: control.body.revision, sourceExpected: next.body.sourceExpected };
  const replacementPath = '/' + first + '/members/replace-missing';
  const bytes = fs.readFileSync(jsonPath);
  assert.equal((await client.post(replacementPath, { ...body, sourceExpected: '0'.repeat(64) })).status, 409);
  assert.equal((await client.post(replacementPath, { ...body, expectedRevision: 'stale-revision' })).status, 409);
  assert.deepEqual((await client.get('/' + first)).body.members.map(member => member.reference), [original]);
  assert.deepEqual((await client.get('/' + second)).body.members.map(member => member.reference), [original]);
  assert.deepEqual(fs.readFileSync(jsonPath), bytes, 'refused replacements preserve source bytes');
  const replaced = await client.post(replacementPath, body);
  assert.equal(replaced.status, 200); assert.equal(replaced.body.position, 1);
  assert.deepEqual(fs.readFileSync(jsonPath), bytes, 'replacement preserves source bytes');
  const firstRead = await client.get('/' + first), secondRead = await client.get('/' + second);
  assert.deepEqual(firstRead.body.members.map(member => [member.reference, member.status]), [[next.body.reference, 'resolved']]);
  assert.deepEqual(secondRead.body.members.map(member => [member.reference, member.status]), [[original, 'missing']]);
  assert.equal(firstRead.body.playbackEnabled, true); assert.equal(secondRead.body.playbackEnabled, false);
  await close();

  client = await open();
  assert.equal(app.screensaverState.currentCategory, selectedCategory);
  assert.equal(app.screensaverState.activePhoto.url, url);
  assert.equal(app.screensaverState.activePhoto.rating, 3);
  assert.deepEqual((await client.get('/' + first)).body.members.map(member => [member.reference, member.status]),
    [[next.body.reference, 'resolved']]);
  assert.deepEqual((await client.get('/' + second)).body.members.map(member => [member.reference, member.status]),
    [[original, 'missing']]);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments.entries['url:' + url], note);
});

const localRecoveryWorkerPattern = '^local reference process recovery worker$';
const localRecoveryProxyVariables = ['NODE_USE_ENV_PROXY','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY',
  'http_proxy','https_proxy','all_proxy','no_proxy'];
const localRecoveryWorkerLaunch = process.env.LUMINA_LOCAL_RECOVERY_WORKER === '1'
  && process.execArgv.some((value,index)=>value === '--test-name-pattern' && process.execArgv[index+1] === localRecoveryWorkerPattern);

test('local reference process recovery worker', {skip:process.platform !== 'linux' || !localRecoveryWorkerLaunch,timeout:45000}, async t => {
  const os = require('node:os'), {spawnSync} = require('node:child_process'), {randomUUID} = require('node:crypto');
  assert.ok(!Object.hasOwn(process.env,'NODE_OPTIONS'),'worker runner options are isolated');
  for (const key of localRecoveryProxyVariables) assert.ok(!Object.hasOwn(process.env,key),`${key} is isolated from the worker`);
  const codec = require('./config/collectionsCodec.js');
  const {normalizeActiveCategories} = require('./config/activeCategories.js');
  const acquireOwner = require('./runtime/writerOwnership.js').acquireWriterOwnership;
  const manualStore = require('./services/manualFeedStore.js');
  const directory = fs.realpathSync(process.env.LUMINA_LOCAL_RECOVERY_DIR);
  assert.equal(path.dirname(directory),fs.realpathSync(os.tmpdir()));
  assert.match(path.basename(directory),/^lumina-local-process-[A-Za-z0-9]+$/);
  const directoryStat = fs.statSync(directory);
  assert.equal(directoryStat.uid,process.getuid());assert.equal(directoryStat.mode & 0o077,0);
  const input = JSON.parse(process.env.LUMINA_LOCAL_RECOVERY_INPUT), phase = process.env.LUMINA_LOCAL_RECOVERY_PHASE;
  const jsonPath = path.join(directory,'collections.json'), manual = path.join(directory,'manual'), lock = path.join(directory,'owner.lock');
  const database = path.join(manual,'manual-feeds.sqlite3');
  assert.equal(fs.realpathSync(jsonPath),jsonPath);assert.equal(fs.realpathSync(manual),manual);
  let ownerCalls = 0, storeCalls = 0;
  const owner = (actual,...options) => {
    assert.equal(actual,lock);assert.equal(fs.realpathSync(path.dirname(actual)),directory);
    ownerCalls++;return acquireOwner(actual,...options);
  };
  const storeAdapter = {...manualStore,openPrivateManualFeedStore:(actual,...options) => {
    assert.equal(actual,manual);assert.equal(fs.realpathSync(actual),manual);
    try {
      const stat = fs.lstatSync(database);
      assert(stat.isFile(),'fixture database must be a regular file before open');assert.equal(stat.uid,process.getuid());assert.equal(stat.mode & 0o077,0);assert.equal(stat.nlink,1);
      assert.equal(fs.realpathSync(database),database);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      assert(['create','mixed-create'].includes(phase),'only a first phase may create the fixture database');
    }
    storeCalls++;return manualStore.openPrivateManualFeedStore(actual,...options);
  }};
  const assertContended = () => {
    const named = fs.statSync(lock);
    const held = fs.readdirSync('/proc/self/fd').some(fd => {
      try {
        const stat = fs.statSync('/proc/self/fd/'+fd);
        return stat.dev === named.dev && stat.ino === named.ino
          && fs.readFileSync('/proc/self/fdinfo/'+fd,'utf8').split('\n')
            .some(line=>line.includes('FLOCK') && line.includes('WRITE'));
      } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
      }
    });
    assert(held,'the worker holds an exclusive flock on the fixture inode');
    const contender = spawnSync('/usr/bin/flock',['--nonblock','--conflict-exit-code','73',lock,'/usr/bin/true'],
      {encoding:'utf8',timeout:5000,killSignal:'SIGKILL'});
    assert.equal(contender.error,undefined);assert.equal(contender.signal,null);
    assert.equal(contender.status,73,'the active fixture owner holds the lock');
  };
  const url = 'https://fixture.invalid/same-photo', note = 'PRIVATE-SYNTHETIC-NOTE';
  const googleId = 'synthetic-google', googleBase = 'https://lh3.googleusercontent.com/synthetic-only?fixture=1';
  let googleReads = 0;
  const googleIdentityReader = options => {
    if (!phase.startsWith('mixed-')) return [];
    googleReads++;
    if (phase === 'mixed-retry') throw new Error('synthetic Google owner unavailable');
    const google = require('./services/googlePhotosCache.js').normalizeCachedMediaItem({id:googleId,googleBaseUrl:googleBase});
    return [{...google,...(options?.includeSourceAliases ? {identitySourceUrls:[googleBase]} : {})}];
  };
  // The selected category is injected fixture input, not evidence of persisted selection.
  const selected = input.first ? 'manual:'+input.first : 'A';
  const persist = operation => {
    const previous = process.env.NODE_ENV;
    try { delete process.env.NODE_ENV; return operation(); }
    finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=previous; }
  };
  const h = appFixture('production',{
    realApp:true,realEnvironment:true,realTransport:true,realPlayback:true,port:0,
    extraEnv:{LUMINA_MANUAL_FEEDS_DIR:manual,LUMINA_WRITER_LOCK_FILE:lock},writerOwner:owner,manualStoreAdapter:storeAdapter,
    snapshotLoader:options=>codec.loadCollectionsSnapshot({...options,jsonPath}),
    activeCategoriesLoader:options=>normalizeActiveCategories({categories:[selected]},options.availableCategories,options.fallbackCategory,options.retainUnavailable),
    googleIdentityReader,
    curationCodec:{
      prepareLocalReference:(options,selection)=>persist(()=>codec.prepareLocalReference({...options,jsonPath},selection)),
      readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
      occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds
    }
  });
  let app = h.exports.createApplication();
  t.after(async()=>{if(app) await app.stopServer();});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  assert.equal(ownerCalls,1);assertContended();
  const origin = 'http://127.0.0.1:'+app.server.address().port, base = origin+'/api/admin/manual-feeds';
  const call = async (method,suffix,body) => {
    const response = await fetch(base+suffix,{method,headers:{Origin:origin,'Content-Type':'application/json'},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
  const get = suffix => call('GET',suffix), post = (suffix,body) => call('POST',suffix,body),
    patch = (suffix,body) => call('PATCH',suffix,body);
  const readFeed = async id => {
    const response = await get('/'+id);
    assert.equal(response.status,200);
    assert(!JSON.stringify(response.body).includes(note),'feed response does not expose the private note');
    return response.body;
  };
  const members = feed => feed.members.map(member=>[member.reference,member.status]);
  const phases = {
    'mixed-create': async () => {
      const prepared = await post('/prepare-local-selection',{scope:'local:A',url});
      assert.equal(prepared.status,200);assert.equal(prepared.body.reference.source,'local');
      const beforeCreate = fs.readFileSync(jsonPath);
      const request = {requestId:randomUUID(),name:'Mixed retry fixture',
        members:[{source:'google',id:googleId},prepared.body.reference]};
      const preview = await post('/preview',request);
      assert.equal(preview.status,200);assert.equal(preview.body.canCreate,true);
      assert.deepEqual(preview.body.members.map(member=>member.reference),request.members);
      const reviewed = {...request,expected:preview.body.revision};
      // Model a client that discards a successful response after the server commits.
      const response = await fetch(base,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(reviewed)});
      assert.equal(response.status,201);await response.arrayBuffer();
      assert.deepEqual(fs.readFileSync(jsonPath),beforeCreate);
      return {request:reviewed};
    },
    'mixed-retry': async () => {
      const fresh = {requestId:randomUUID(),name:'Fresh outage fixture',members:input.request.members};
      const beforePreview = googleReads, preview = await post('/preview',fresh);
      assert.equal(preview.status,200);assert.equal(preview.body.canCreate,false);
      assert.deepEqual(preview.body.members.map(member=>member.status),['unavailable','resolved']);
      assert(googleReads > beforePreview,'fresh preview observes the unavailable Google owner');
      const beforeRetry = googleReads, retry = await post('',input.request);
      assert.equal(retry.status,200);assert.equal(retry.body.reconciled,true);
      assert.equal(retry.body.id,input.id);assert.equal(retry.body.playbackEnabled,false);
      assert.equal(googleReads,beforeRetry,'exact committed retry does not re-read the Google owner');
      const renamed = await post('',{...input.request,name:'Changed fixture name'});
      const reordered = await post('',{...input.request,members:[...input.request.members].reverse()});
      for (const conflict of [renamed,reordered]) {
        assert.equal(conflict.status,409);assert.equal(conflict.body.code,'request-conflict');
      }
      assert.equal(googleReads,beforeRetry);
    },
    'mixed-verify': async () => {
      const listing = await get('');
      assert.equal(listing.status,200);assert.equal(listing.body.feeds.length,1);
      assert.equal(listing.body.feeds[0].id,input.id);assert.equal(listing.body.feeds[0].playbackEnabled,false);
      const feed = await readFeed(input.id);
      assert.equal(feed.name,input.request.name,'rejected renames do not modify the committed feed');
      assert.deepEqual(members(feed),input.request.members.map(reference=>[reference,'resolved']));
      assert.equal(feed.playbackEnabled,false);
    },
    create: async () => {
      const prepared = await post('/prepare-local-selection',{scope:'local:A',url});
      assert.equal(prepared.status,200);
      const original = prepared.body.reference;assert.equal(original.source,'local');
      const create = async name => {
        const request = {requestId:randomUUID(),name,members:[original]};
        const preview = await post('/preview',request);
        assert.equal(preview.status,200);assert.equal(preview.body.canCreate,true);
        const saved = await post('',{...request,expected:preview.body.revision});
        assert.equal(saved.status,201);return saved.body.id;
      };
      const first = await create('Process fixture first'), second = await create('Process fixture second');
      assert.notEqual(first,second);
      const control = await get('/'+first+'/playback');
      const enabled = await patch('/'+first+'/playback',{enabled:true,expectedRevision:control.body.revision});
      assert.equal(enabled.status,200);assert.equal(enabled.body.enabled,true);
      const firstFeed = await readFeed(first), secondFeed = await readFeed(second);
      assert.deepEqual(members(firstFeed),[[original,'resolved']]);assert.deepEqual(members(secondFeed),[[original,'resolved']]);
      assert.equal(firstFeed.playbackEnabled,true);assert.equal(secondFeed.playbackEnabled,false);
      return {first,second,original};
    },
    reopen: async () => {
      assert.equal(app.screensaverState.currentCategory,selected);
      assert.equal(app.screensaverState.activePhoto.url,url);assert.equal(app.screensaverState.activePhoto.rating,8);
      const firstFeed = await readFeed(input.first), secondFeed = await readFeed(input.second);
      assert.deepEqual(members(firstFeed),[[input.original,'resolved']]);assert.deepEqual(members(secondFeed),[[input.original,'resolved']]);
      assert.equal(firstFeed.playbackEnabled,true);assert.equal(secondFeed.playbackEnabled,false);
    },
    replace: async () => {
      assert.equal(app.screensaverState.currentCategory,selected);
      assert.deepEqual(app.screensaverState.photosList,[]);assert.equal(app.screensaverState.activePhoto,null);
      const firstFeed = await readFeed(input.first), secondFeed = await readFeed(input.second);
      assert.deepEqual(members(firstFeed),[[input.original,'missing']]);assert.deepEqual(members(secondFeed),[[input.original,'missing']]);
      assert.equal(firstFeed.playbackEnabled,true);assert.equal(secondFeed.playbackEnabled,false);
      const prepared = await post('/prepare-local-selection',{scope:'local:A',url});
      assert.equal(prepared.status,200);assert.notEqual(prepared.body.reference.id,input.original.id);
      const control = await get('/'+input.first+'/playback');
      const body = {missing:input.original,replacement:prepared.body.reference,
        expectedRevision:control.body.revision,sourceExpected:prepared.body.sourceExpected};
      const bytes = fs.readFileSync(jsonPath);
      const replaced = await post('/'+input.first+'/members/replace-missing',body);
      assert.equal(replaced.status,200);assert.equal(replaced.body.position,1);
      assert.deepEqual(fs.readFileSync(jsonPath),bytes,'replacement does not rewrite source JSON');
      const changedFirst = await readFeed(input.first), unchangedSecond = await readFeed(input.second);
      assert.deepEqual(members(changedFirst),[[prepared.body.reference,'resolved']]);
      assert.deepEqual(members(unchangedSecond),[[input.original,'missing']]);
      assert.equal(changedFirst.playbackEnabled,true);assert.equal(unchangedSecond.playbackEnabled,false);
      return {replacement:prepared.body.reference};
    },
    verify: async () => {
      assert.equal(app.screensaverState.currentCategory,selected);
      assert.equal(app.screensaverState.activePhoto.url,url);assert.equal(app.screensaverState.activePhoto.rating,3);
      const firstFeed = await readFeed(input.first), secondFeed = await readFeed(input.second);
      assert.deepEqual(members(firstFeed),[[input.replacement,'resolved']]);assert.deepEqual(members(secondFeed),[[input.original,'missing']]);
      assert.equal(firstFeed.playbackEnabled,true);assert.equal(secondFeed.playbackEnabled,false);
    }
  };
  assert(Object.hasOwn(phases,phase),'unknown fixture phase');
  const output = {phase,pid:process.pid,...await phases[phase]()};
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments.entries['url:'+url],note);
  assert(storeCalls > 0,'the real fixture store was opened through the guarded adapter');
  assert.equal(fs.realpathSync(database),database);assert(fs.lstatSync(database).isFile());
  await app.stopServer();app=null;
  assertContended();
  t.diagnostic('LOCAL_RECOVERY_RECEIPT '+JSON.stringify(output));
});

const createLocalRecoveryRunner = directory => {
  const {spawnSync} = require('node:child_process'), lock = path.join(directory,'owner.lock');
  let identity;
  return (phase,input) => {
    const environment = {...process.env,LUMINA_LOCAL_RECOVERY_WORKER:'1',LUMINA_LOCAL_RECOVERY_PHASE:phase,
      LUMINA_LOCAL_RECOVERY_DIR:directory,LUMINA_LOCAL_RECOVERY_INPUT:JSON.stringify(input)};
    for (const key of ['NODE_TEST_CONTEXT','NODE_OPTIONS','NODE_V8_COVERAGE',...localRecoveryProxyVariables]) delete environment[key];
    environment.FORCE_COLOR='0';
    // Direct node:test filtering keeps the owned worker as the spawned PID.
    const child = spawnSync(process.execPath,['--test-name-pattern',localRecoveryWorkerPattern,__filename],
      {env:environment,encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
    assert.equal(child.error,undefined);assert.equal(child.signal,null);assert.equal(child.status,0,child.stdout+child.stderr);
    const match = child.stdout.match(/LOCAL_RECOVERY_RECEIPT (\{[^\n]+\})/);
    assert.ok(match,'the intended child phase actually completed');
    const result = JSON.parse(match[1]);assert.equal(result.phase,phase);
    assert.equal(result.pid,child.pid);assert.notEqual(result.pid,process.pid);
    const stat = fs.lstatSync(lock);
    assert(stat.isFile());assert.equal(stat.uid,process.getuid());assert.equal(stat.mode & 0o077,0);assert.equal(stat.nlink,1);
    const current = [stat.dev,stat.ino];
    if (identity) assert.deepEqual(current,identity,'all phases use the same lock inode'); else identity=current;
    const contender = spawnSync('/usr/bin/flock',['--nonblock','--conflict-exit-code','73',lock,'/usr/bin/true'],
      {encoding:'utf8',timeout:5000,killSignal:'SIGKILL'});
    assert.equal(contender.error,undefined);assert.equal(contender.signal,null);
    assert.equal(contender.status,0,'process exit releases the existing fixture lock');
    return result;
  };
};

test('local reference recovery persists across fresh app processes', {skip:process.platform !== 'linux' || localRecoveryWorkerLaunch,timeout:180000}, t => {
  const os = require('node:os');
  const codec = require('./config/collectionsCodec.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-process-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  fs.mkdirSync(path.join(directory,'manual'),{mode:0o700});
  const url = 'https://fixture.invalid/same-photo', note = 'PRIVATE-SYNTHETIC-NOTE';
  const jsonPath = path.join(directory,'collections.json');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[{url,title:'Original fixture',rating:8,loved:true}]},
    privatePhotoComments:{version:1,entries:{['url:'+url]:note}}}),{mode:0o600});
  const run = createLocalRecoveryRunner(directory);
  const first = run('create',{});
  const common = {first:first.first,second:first.second,original:first.original};
  run('reopen',common);
  const before = JSON.parse(fs.readFileSync(jsonPath));
  assert.equal(before.feeds.A[0].localReferenceId,first.original.id);
  const previous = process.env.NODE_ENV;
  try {
    delete process.env.NODE_ENV;
    codec.saveCollectionsSnapshot({jsonPath,collections:{A:[{url,title:'Different fixture',rating:3,loved:false}]},state:{}});
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=previous; }
  const after = JSON.parse(fs.readFileSync(jsonPath));
  assert.deepEqual(after.privatePhotoComments,before.privatePhotoComments);
  assert.equal(after.feeds.A[0].localReferenceId,undefined);
  const replaced = run('replace',common);
  run('verify',{...common,replacement:replaced.replacement});
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments.entries['url:'+url],note);
});


test('mixed manual-feed exact create retry survives fresh app processes', {skip:process.platform !== 'linux' || localRecoveryWorkerLaunch,timeout:180000}, t => {
  const os = require('node:os'), {DatabaseSync} = require('node:sqlite');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-process-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  fs.mkdirSync(path.join(directory,'manual'),{mode:0o700});
  const url = 'https://fixture.invalid/same-photo', note = 'PRIVATE-SYNTHETIC-NOTE';
  const jsonPath = path.join(directory,'collections.json');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[{url,title:'Mixed local fixture',rating:8,loved:true}]},
    privatePhotoComments:{version:1,entries:{['url:'+url]:note}}}),{mode:0o600});
  const run = createLocalRecoveryRunner(directory), created = run('mixed-create',{});
  const afterCreate = fs.readFileSync(jsonPath), database = path.join(directory,'manual/manual-feeds.sqlite3');
  const db = new DatabaseSync(database,{readOnly:true});
  let id;
  try {
    const feeds = db.prepare('SELECT id,playback_enabled FROM manual_feeds').all();
    assert.equal(feeds.length,1);id=feeds[0].id;assert.equal(feeds[0].playback_enabled,0);
    const stored = db.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(id);
    assert.deepEqual(stored.map(row=>[row.source,row.source_id]),created.request.members.map(member=>[member.source,member.id]));
  } finally {db.close();}
  const common = {id,request:created.request};
  run('mixed-retry',common);assert.deepEqual(fs.readFileSync(jsonPath),afterCreate);
  run('mixed-verify',common);assert.deepEqual(fs.readFileSync(jsonPath),afterCreate);
  const reopened = new DatabaseSync(database,{readOnly:true});
  try {assert.equal(reopened.prepare('SELECT count(*) n FROM manual_feeds').get().n,1);}
  finally {reopened.close();}
  const saved = JSON.parse(afterCreate);
  assert.equal(saved.feeds.A[0].rating,8);
  assert.equal(saved.privatePhotoComments.entries['url:'+url],note);
});

test('private notes projection uses the application collection owner', () => {
  const calls=[];
  const h=appFixture('test',{curationCodec:{exportPrivatePhotoNotes:options=>{calls.push(options);return 'synthetic-note-projection';}}});
  h.exports.createApplication();
  assert.equal(typeof h.captured.routes.readSavedPhotoNotes,'function');
  assert.equal(h.captured.routes.readSavedPhotoNotes(),'synthetic-note-projection');
  assert.equal(calls.length,1);
  assert.equal(calls[0].jsonPath,path.join(__dirname,'../curated_collections.json'));
});


test('assembled private notes review enforces the real access boundary', async t => {
  const os = require('node:os');
  const codec = require('./config/collectionsCodec.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-private-notes-app-'));
  const jsonPath = path.join(directory, 'collections.json');
  let application, reads = 0;
  t.after(async () => {
    try {
      if (application?.server.listening) {
        application.server.closeAllConnections();
        await new Promise(resolve => application.server.close(resolve));
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const raw = JSON.stringify({ feeds: { A: [{ url: 'PRIVATE_FIXTURE_POOL' }] },
    privatePhotoComments: { version: 1, entries: { 'url:fixture': 'PRIVATE_FIXTURE_NOTE' } } });
  fs.writeFileSync(jsonPath, raw);
  const h = appFixture('test', { realEnvironment: true, realApp: true, realTransport: true, port: 0,
    curationCodec: { exportPrivatePhotoNotes: options => {
      reads++;
      return codec.exportPrivatePhotoNotes({ ...options, jsonPath });
    } } });
  application = h.exports.createApplication();
  await new Promise(resolve => application.server.listen(0, resolve));
  assert.equal(application.server.address().address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + application.server.address().port;
  const target = origin + '/api/admin/private-photo-notes/review';
  const post = (headers, body = { includePrivateComments: true }) => fetch(target, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ Origin: 'https://attacker.invalid' })).status, 403);
  assert.equal(reads, 0, 'the application boundary denies before reading private notes');
  const invalid = await post({ Origin: origin }, { includePrivateComments: false });
  assert.equal(invalid.status, 400);
  assert.equal(reads, 0, 'a non-opt-in request does not read private notes');
  const response = await post({ Origin: origin });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-lumina-private-notes'), 'v1');
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { format: 'lumina-private-photo-notes-v1',
    entries: { 'url:fixture': 'PRIVATE_FIXTURE_NOTE' } });
  assert.doesNotMatch(body, /PRIVATE_FIXTURE_POOL/);
  assert.equal(reads, 1);
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), raw);
});


test('application disposal refuses a late manual-on while the owned kiosk is closing', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: false };
  const closes = [], timers = []; let kills = 0;
  const h = appFixture('production', { initialState: state, realDispatcher: true,
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet,
      setCpuGovernor: async () => {}, stopTimeoutMs: 1000, retryDelayMs: 1100,
      setTimeoutImpl: (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
      clearTimeoutImpl: timer => { timer.cleared = true; },
      launchChromiumKiosk: (_port, _mode, onExit) => { closes.push(onExit); return { kill() { kills++; return true; } }; } }) });
  const app = h.exports.createApplication();
  t.after(async () => { for (const close of closes) close(); await app.stopServer(); });
  app.startServer();
  h.captured.domain.launchKioskBrowser(true); await flush();
  assert.equal(closes.length, 1);
  const stopping = app.stopServer(); await flush();
  assert.equal(kills, 1, 'the owned child is signalled before accepting its close');
  const lateOn = { type: 'set-screensaver-active', payload: { active: true } };
  await assert.rejects(h.captured.routes.dispatchCommand(lateOn), /stopped/i);
  await assert.rejects(h.captured.sockets.dispatchCommand(lateOn), /stopped/i);
  await assert.rejects(h.captured.routes.dispatchCommand({ type: 'select-categories', payload: { categories: ['A'] } }), /stopped/i);
  closes[0](); await stopping; await flush();
  const { browserRunning, manualOverride } = h.captured.domain.getDisplayContext();
  assert.deepEqual({ launches: closes.length, browserRunning, manualOverride, active: state.screensaverActive },
    { launches: 1, browserRunning: false, manualOverride: false, active: false },
    'disposal must not retain active intent or create a replacement child');
  assert.equal(timers.filter(timer => timer.delay === 1100 && !timer.cleared).length, 0, 'disposal must not schedule a retry');
});

test('application disposal cancels a kiosk launch queued before the child exists', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { screensaverActive: false }; let launches = 0;
  const h = appFixture('production', { initialState: state,
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet,
      setCpuGovernor: async () => {},
      launchChromiumKiosk: (_port, _mode, onExit) => { launches++; return { kill() { onExit(); return true; } }; } }) });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  app.startServer();
  h.captured.domain.launchKioskBrowser(true);
  await app.stopServer(); await flush();
  assert.equal(launches, 0, 'a queued launch must not spawn after disposal begins');
  assert.equal(h.captured.domain.getDisplayContext().browserRunning, false);
});


test('application disposal rejects a new kiosk launch before cleanup microtasks run', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  let launches = 0;
  const h = appFixture('production', { initialState: { screensaverActive: false },
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet, setCpuGovernor: async () => {},
      launchChromiumKiosk: (_port, _mode, onExit) => { launches++; return { kill() { onExit(); return true; } }; } }) });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  app.startServer();
  const stopping = app.stopServer();
  assert.equal(h.captured.domain.launchKioskBrowser(true), false, 'disposal closes launch admission synchronously');
  await stopping; await flush();
  assert.equal(launches, 0);
  assert.equal(h.captured.domain.getDisplayContext().manualOverride, false);
});

test('failed application disposal retains its kiosk for retry without accepting a new manual-on', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: false };
  let kills = 0, launches = 0, close;
  const h = appFixture('production', { initialState: state, realDispatcher: true,
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet, setCpuGovernor: async () => {},
      setTimeoutImpl: () => ({}), clearTimeoutImpl: () => {},
      launchChromiumKiosk: (_port, _mode, onExit) => { launches++; close = onExit; return { kill() {
        if (++kills === 1) return false;
        onExit(); return true;
      } }; } }) });
  const app = h.exports.createApplication();
  t.after(async () => { close?.(); await app.stopServer(); });
  app.startServer(); h.captured.domain.launchKioskBrowser(true); await flush();
  await assert.rejects(app.stopServer(), /cleanup incomplete/i);
  assert.equal(h.captured.domain.getDisplayContext().browserRunning, true);
  await assert.rejects(h.captured.routes.dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } }), /stopped/i);
  await app.stopServer(); await flush();
  assert.equal(kills, 2, 'retry reaches the same owned child');
  assert.equal(launches, 1, 'failed disposal must not admit a replacement');
  assert.equal(h.captured.domain.getDisplayContext().browserRunning, false);
});


test('application disposal suppresses a replacement already requested during ordinary kiosk off', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: false };
  const closes = []; let kills = 0;
  const h = appFixture('production', { initialState: state, realDispatcher: true,
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet, setCpuGovernor: async () => {},
      setTimeoutImpl: () => ({}), clearTimeoutImpl: () => {},
      launchChromiumKiosk: (_port, _mode, onExit) => { closes.push(onExit); return { kill() { kills++; return true; } }; } }) });
  const app = h.exports.createApplication();
  t.after(async () => { for (const close of closes) close(); await app.stopServer(); });
  app.startServer(); h.captured.domain.launchKioskBrowser(true); await flush();
  const off = h.captured.routes.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } });
  await flush(); assert.equal(kills, 1);
  await h.captured.routes.dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } });
  assert.equal(h.captured.domain.getDisplayContext().manualOverride, true, 'newer manual-on is established before disposal');
  const stopping = app.stopServer();
  closes[0]();
  const { browserRunning, manualOverride } = h.captured.domain.getDisplayContext();
  const published = h.effects.filter(([kind, event]) => kind === 'emit' && event === 'state-sync').at(-1)?.[2]?.runtime;
  assert.deepEqual({ browserRunning, manualOverride, active: state.screensaverActive,
    publishedRunning: published?.browserRunning, publishedManual: published?.manualOverride, publishedActive: published?.screensaverActive },
  { browserRunning: false, manualOverride: false, active: false, publishedRunning: false, publishedManual: false, publishedActive: false },
  'disposal must publish inactive state rather than schedule a replacement');
  await Promise.all([off, stopping]); await flush();
  assert.equal(closes.length, 1);
});


test('application disposal rejects a stale pre-listen kiosk retry before cleanup', async t => {
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const timers = []; let launches = 0;
  const h = appFixture('production', { initialState: { screensaverActive: false },
    kioskFactory: options => createKioskControlRuntime({ ...options, log: quiet, setCpuGovernor: async () => {},
      setTimeoutImpl: (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
      clearTimeoutImpl: timer => { timer.cleared = true; },
      launchChromiumKiosk: () => { launches++; return { kill() { return true; } }; } }) });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  assert.equal(h.captured.domain.launchKioskBrowser(true), false);
  assert.equal(timers.length, 1, 'pre-listen launch scheduled one retry');
  const stopping = app.stopServer();
  timers[0].fn();
  assert.equal(timers.length, 1, 'a retry delivered after disposal cannot reschedule itself');
  await stopping;
  assert.equal(launches, 0);
  assert.equal(h.captured.domain.getDisplayContext().manualOverride, false);
});

test('remote command admission rejects after disposal before dispatch or selection save', async t => {
  let dispatched = 0, saved = 0;
  const h = appFixture('production', { manualDispatch: async () => {
    dispatched++; return { snapshot: { playback: { selectedCategories: ['B'] } } };
  }, activeCategoryWriter: () => { saved++; } });
  const app = h.exports.createApplication(); t.after(() => app.stopServer());
  app.startServer();
  const selection = { type: 'select-categories', payload: { categories: ['B'] } };
  await h.captured.routes.dispatchCommand(selection);
  assert.deepEqual({ dispatched, saved }, { dispatched: 1, saved: 1 });
  let inspected = 0;
  const lateSelection = { get type() { inspected++; return 'select-categories'; }, payload: { categories: ['B'] } };
  const stopping = app.stopServer();
  const route = h.captured.routes.dispatchCommand(lateSelection);
  const socket = h.captured.sockets.dispatchCommand(lateSelection);
  await Promise.all([assert.rejects(route, /stopped/i), assert.rejects(socket, /stopped/i), stopping]);
  assert.deepEqual({ inspected, dispatched, saved }, { inspected: 0, dispatched: 1, saved: 1 },
    'disposal rejects before the selection decorator, dispatch or save');
});


// Required-owner mode is an explicit deployment expectation, not the default.
for (const [name, contents, inherited] of [
  ['absent dotenv', null, {}],
  ['empty dotenv', '', {}],
  ['manual directory only', 'LUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n', {}],
  ['lock only', 'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\n', {}],
  ['blank lock', 'LUMINA_WRITER_LOCK_FILE=\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n', {}],
  ['blank manual directory', 'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=\n', {}],
  ['relative lock', 'LUMINA_WRITER_LOCK_FILE=relative.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n', {}],
  ['relative manual directory', 'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=relative-feeds\n', {}],
  ['inherited pair without project declarations', null, { LUMINA_WRITER_LOCK_FILE: '/fixture/owner.lock', LUMINA_MANUAL_FEEDS_DIR: '/fixture/feeds' }],
  ['malformed lock declaration', 'LUMINA_WRITER_LOCK_FILE /fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n', {}],
  ['NUL in lock declaration', 'LUMINA_WRITER_LOCK_FILE="/fixture/owner\0lock"\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n', {}]
]) {
  test(`required manual owner refuses ${name} before owner admission and snapshot`, t => {
    const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-owner-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dotenvFile = path.join(dir, '.env');
    if (contents !== null) fs.writeFileSync(dotenvFile, contents, { mode: 0o600 });
    let admissions = 0, reads = 0;
    const h = appFixture('production', { dotenvFile, extraEnv: { LUMINA_REQUIRE_MANUAL_OWNER: '1', ...inherited },
      writerOwner: () => { admissions++; },
      snapshotLoader: () => { reads++; throw new Error('snapshot must remain unread'); } });
    assert.throws(() => h.exports.createApplication(), /required manual-feed owner settings/i);
    assert.equal(admissions, 0);
    assert.equal(reads, 0);
  });
}

for (const flag of ['', '0', 'true', 'unexpected']) {
  test(`required manual owner rejects invalid explicit flag ${JSON.stringify(flag)} before admission`, t => {
    const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-flag-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dotenvFile = path.join(dir, '.env');
    fs.writeFileSync(dotenvFile, 'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n');
    let admissions = 0, reads = 0;
    const h = appFixture('production', { dotenvFile, extraEnv: { LUMINA_REQUIRE_MANUAL_OWNER: flag },
      writerOwner: () => { admissions++; },
      snapshotLoader: () => { reads++; throw new Error('snapshot must remain unread'); } });
    assert.throws(() => h.exports.createApplication(), /invalid manual-feed owner requirement/i);
    assert.equal(admissions, 0); assert.equal(reads, 0);
  });
}

test('required manual owner passes the declared lock in existing-only mode before snapshot', t => {
  const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-matching-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dotenvFile = path.join(dir, '.env');
  fs.writeFileSync(dotenvFile, 'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n');
  const reached = new Error('fixture snapshot reached'); let admission, reads = 0;
  const h = appFixture('production', { dotenvFile, extraEnv: { LUMINA_REQUIRE_MANUAL_OWNER: '1' },
    writerOwner: (lock, options) => { admission = { lock, options }; },
    snapshotLoader: () => { reads++; throw reached; } });
  assert.throws(() => h.exports.createApplication(), error => error === reached);
  assert.deepEqual(admission, { lock: '/fixture/owner.lock', options: { existingOnly: true } });
  assert.equal(reads, 1);
});

test('required manual owner remains optional for an unconfigured project', t => {
  const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-optional-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reached = new Error('fixture snapshot reached'); let admissions = 0;
  const h = appFixture('production', { dotenvFile: path.join(dir, '.env'),
    writerOwner: () => { admissions++; }, snapshotLoader: () => { throw reached; } });
  assert.throws(() => h.exports.createApplication(), error => error === reached);
  assert.equal(admissions, 0);
});


for (const conflict of [false, true]) {
  test('required manual owner handles inherited configuration ' + (conflict ? 'conflict' : 'match'), t => {
    const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-inherited-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dotenvFile = path.join(dir, '.env');
    fs.writeFileSync(dotenvFile, 'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n');
    const reached = new Error('fixture snapshot reached'); let admissions = 0;
    const h = appFixture('production', { dotenvFile,
      extraEnv: { LUMINA_REQUIRE_MANUAL_OWNER: '1', LUMINA_WRITER_LOCK_FILE: conflict ? '/fixture/other.lock' : '/fixture/owner.lock',
        LUMINA_MANUAL_FEEDS_DIR: '/fixture/feeds' },
      writerOwner: () => { admissions++; }, snapshotLoader: () => { throw reached; } });
    if (conflict) {
      assert.throws(() => h.exports.createApplication(), /owner settings conflict/i);
      assert.equal(admissions, 0);
    } else {
      assert.throws(() => h.exports.createApplication(), error => error === reached);
      assert.equal(admissions, 1);
    }
  });
}


test('required manual owner refuses a missing real lock before snapshot', t => {
  const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-real-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'owner.lock'), feeds = path.join(dir, 'feeds');
  const dotenvFile = path.join(dir, '.env');
  fs.writeFileSync(dotenvFile, 'LUMINA_WRITER_LOCK_FILE=' + lock + '\nLUMINA_MANUAL_FEEDS_DIR=' + feeds + '\n');
  const result = nativeRequiredOwnerProbe(dotenvFile, { LUMINA_REQUIRE_MANUAL_OWNER: '1' }, true);
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'missing-lock');
  assert.equal(fs.existsSync(lock), false);
});


// Isolated native process: dotenv uses real process.env, while application I/O
// is stopped before its first adapter or snapshot. The child exits before cleanup.
function nativeRequiredOwnerProbe(dotenvFile, inherited = {}, realOwner = false) {
  const { spawnSync } = require('node:child_process');
  const appPath = path.join(__dirname, 'app.js'), envPath = path.join(__dirname, 'config/env.js');
  const script = `
    const fs = require('node:fs'), path = require('node:path'), { compileFunction } = require('node:vm');
    const [appPath, envPath, dotenvPath, dotenvFile, ownerPath, realOwner] = process.argv.slice(1);
    function load(filename, dependencies, globals) {
      const module = { exports: {} };
      const fixtureRequire = request => {
        if (request === 'express') throw new Error('fixture admitted');
        if (!Object.hasOwn(dependencies, request)) throw new Error('Unexpected fixture dependency: ' + request);
        return dependencies[request];
      };
      compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', ...Object.keys(globals)], { filename })(
        module, fixtureRequire, ...Object.values(globals)
      );
      return module.exports;
    }
    try {
      const envOwner = load(envPath, { fs, path, dotenv: require(dotenvPath) }, {
        __dirname: path.join(path.dirname(dotenvFile), 'server/config'), process
      });
      const writer = realOwner === '1' ? require(ownerPath) : { acquireWriterOwnership: () => {} };
      const app = load(appPath, { './config/env.js': envOwner, path, './runtime/writerOwnership.js': writer }, {
        __dirname: path.dirname(appPath), process, console
      });
      app.createApplication();
      process.stdout.write('unexpected-success');
    } catch (error) {
      if (error.code === 'ENOENT' && error.path === path.join(path.dirname(dotenvFile), 'owner.lock')) process.stdout.write('missing-lock');
      else if (/invalid manual-feed owner requirement/i.test(error.message)) process.stdout.write('invalid');
      else if (error.message === 'fixture admitted') process.stdout.write('admitted');
      else { console.error(error); process.exitCode = 1; }
    }
  `;
  return spawnSync(process.execPath, ['-e', script, appPath, envPath, require.resolve('dotenv'), dotenvFile, path.join(__dirname, 'runtime/writerOwnership.js'), realOwner ? '1' : '0'], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', ...inherited }, encoding: 'utf8', timeout: 10000
  });
}

for (const [name, value, inherited, expected] of [
  ['rejects a native dotenv NUL', '1\0tail', {}, 'invalid'],
  ['honors inherited precedence over ignored malformed dotenv', '1\0tail', { LUMINA_REQUIRE_MANUAL_OWNER: '1' }, 'admitted'],
  ['accepts a valid dotenv flag', '1', {}, 'admitted']
]) {
  test('required manual owner ' + name, t => {
    const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-native-owner-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dotenvFile = path.join(dir, '.env');
    fs.writeFileSync(dotenvFile, 'LUMINA_REQUIRE_MANUAL_OWNER="' + value + '"\n' +
      'LUMINA_WRITER_LOCK_FILE=/fixture/owner.lock\nLUMINA_MANUAL_FEEDS_DIR=/fixture/feeds\n');
    const result = nativeRequiredOwnerProbe(dotenvFile, inherited);
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  });
}


test('required manual owner refuses a missing real lock with a dotenv-only flag', t => {
  const os = require('node:os'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-dotenv-required-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'owner.lock'), dotenvFile = path.join(dir, '.env');
  fs.writeFileSync(dotenvFile, 'LUMINA_REQUIRE_MANUAL_OWNER=1\nLUMINA_WRITER_LOCK_FILE=' + lock +
    '\nLUMINA_MANUAL_FEEDS_DIR=' + path.join(dir, 'feeds') + '\n');
  const result = nativeRequiredOwnerProbe(dotenvFile, {}, true);
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'missing-lock');
  assert.equal(fs.existsSync(lock), false);
});

test('assembled API JSON failures stay generic and do not reach the default logger', async t => {
  let noteReads = 0, dispatches = 0;
  const h = appFixture('test', { realEnvironment:true, realApp:true, realTransport:true, port:0,
    manualDispatch:()=>{ dispatches++; },
    curationCodec:{ exportPrivatePhotoNotes:()=>{ noteReads++; return '{"format":"lumina-private-photo-notes-v1","entries":{}}'; } } });
  const application = h.exports.createApplication();
  const forwarded = [];
  application.app.set('env', 'production');
  application.app.use((error, _req, res, _next) => {
    forwarded.push(error.type); res.status(598).json({ error:'unexpected parser propagation' });
  });
  t.after(async () => {
    if (application.server.listening) {
      application.server.closeAllConnections();
      await new Promise(resolve => application.server.close(resolve));
    }
  });
  await new Promise(resolve => application.server.listen(0, resolve));
  const origin = 'http://127.0.0.1:' + application.server.address().port;
  const request = (method, path, body, headers = {}) => fetch(origin + path, {
    method, headers:{ Origin:origin, 'Content-Type':'application/json', ...headers }, body
  });
  for (const [method, path] of [
    ['PUT', '/api/admin/photo-comment'],
    ['POST', '/api/admin/private-photo-notes/review'],
    ['POST', '/api/admin/local-pools/export'],
    ['PUT', '/API/ADMIN/PHOTO-COMMENT/'],
    ['POST', '/api/environment/settings'],
    ['POST', '/api'],
    ['POST', '/API/']
  ]) {
    const response = await request(method, path, 'SYNTHETIC');
    assert.equal(response.status, 400, method + ' ' + path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error:'Invalid JSON request.' });
  }
  const objectError = await request('PUT', '/api/admin/photo-comment', '{"comment":SYNTHETIC}');
  assert.equal(objectError.status, 400);
  assert.equal(objectError.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await objectError.json(), { error:'Invalid JSON request.' });
  const oversizedBody = '{"comment":"' + 'X'.repeat(105 * 1024) + '"}';
  const oversized = await request('PUT', '/api/admin/photo-comment', oversizedBody);
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await oversized.json(), { error:'Invalid JSON request.' });
  const charset = await request('PUT', '/api/admin/photo-comment', '{}',
    { 'Content-Type':'application/json; charset=x-unsupported' });
  assert.equal(charset.status, 415);
  assert.equal(charset.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await charset.json(), { error:'Invalid JSON request.' });
  const encoding = await request('PUT', '/api/admin/photo-comment', '{}',
    { 'Content-Encoding':'unsupported-fixture' });
  assert.equal(encoding.status, 415);
  assert.equal(encoding.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await encoding.json(), { error:'Invalid JSON request.' });
  const gallery = await request('POST', '/api/admin/permanent-gallery', 'SYNTHETIC');
  assert.equal(gallery.status, 400);
  assert.deepEqual(await gallery.json(), { error:'Invalid gallery request.' });
  const galleryOversized = await request('POST', '/api/admin/permanent-gallery', oversizedBody);
  assert.equal(galleryOversized.status, 413);
  assert.equal(galleryOversized.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await galleryOversized.json(), { error:'Invalid gallery request.' });
  const galleryCharset = await request('POST', '/api/admin/permanent-gallery', '{}',
    { 'Content-Type':'application/json; charset=x-unsupported' });
  assert.equal(galleryCharset.status, 400);
  assert.equal(galleryCharset.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await galleryCharset.json(), { error:'Invalid gallery request.' });
  const denied = await request('PUT', '/api/admin/photo-comment', 'SYNTHETIC',
    { Origin:'https://attacker.invalid' });
  assert.equal(denied.status, 403);
  assert.equal(noteReads, 0);
  assert.equal(dispatches, 0, 'invalid requests do not reach the command dispatcher');
  assert.equal(h.captured.commentExpected, undefined);
  assert.deepEqual(forwarded, [], 'API parser failures must not reach the default error logger');
  const corrupt = await request('PUT', '/api/admin/photo-comment', 'SYNTHETIC',
    { 'Content-Encoding':'gzip' });
  assert.equal(corrupt.status, 598, 'unrecognized transport errors keep their existing path');
  assert.equal(forwarded.length, 1);
  assert.notEqual(forwarded[0], 'entity.parse.failed');
  forwarded.length = 0;
  const nonApi = await request('POST', '/synthetic-non-api', 'SYNTHETIC');
  assert.equal(nonApi.status, 598);
  assert.deepEqual(forwarded, ['entity.parse.failed'], 'unrelated parser errors retain their existing path');
  const valid = await request('POST', '/api/admin/private-photo-notes/review',
    JSON.stringify({ includePrivateComments:true }));
  assert.equal(valid.status, 200);
  assert.equal(noteReads, 1);
  assert.deepEqual(await valid.json(), { format:'lumina-private-photo-notes-v1', entries:{} });
});


test('application shutdown requests bounded CPU policy drain from the kiosk owner', async () => {
  const calls = [];
  const kioskRuntime = { getRuntimeContext: () => ({}),
    killKioskBrowser: (...args) => { calls.push(args); return Promise.resolve(true); } };
  const h = appFixture('production', { kioskRuntime }), app = h.exports.createApplication();
  await app.stopServer();
  assert.deepEqual(calls, [[true, { awaitCpuPolicy: true }]]);
});


test('application shutdown waits for the real kiosk owner while other cleanup proceeds', async () => {
  let release, kiosk, onExit;
  const held = new Promise(resolve => { release = resolve; }), calls = [];
  const { createKioskControlRuntime } = require('./runtime/kioskControl.js');
  const h = appFixture('production', { kioskFactory: options => {
    kiosk = createKioskControlRuntime({ ...options, isServerListening: () => true, log: quiet,
      setCpuGovernor: profile => { calls.push(profile); return profile === 'schedutil' ? held : Promise.resolve(); },
      launchChromiumKiosk: (_port, _mode, exit) => { onExit = exit; return { kill() { onExit(); return true; } }; } });
    return kiosk;
  } });
  const app = h.exports.createApplication();
  try {
    app.startServer(); kiosk.launchKioskBrowser(true); await new Promise(setImmediate);
    let settled = false;
    const stopping = app.stopServer().then(() => { settled = true; });
    await new Promise(setImmediate);
    assert.deepEqual(calls, ['performance', 'schedutil']);
    assert.equal(h.calls.includes('http.close'), true, 'other owned resources close while policy work is pending');
    assert.equal(settled, false, 'native application teardown must await the bounded policy drain');
    release(); await stopping;
  } finally { release(); }
});


test('application shutdown reports a rejected CPU policy drain while closing other resources', async () => {
  const failure = new Error('CPU policy drain timed out; work may still be running.');
  const kioskRuntime = { getRuntimeContext: () => ({}), killKioskBrowser: () => Promise.reject(failure) };
  const h = appFixture('production', { kioskRuntime }), app = h.exports.createApplication();
  app.startServer();
  await assert.rejects(app.stopServer(), error => error instanceof AggregateError && error.errors.includes(failure));
  for (const name of ['idle.stop', 'pool.stop', 'sensor.stop', 'io.close', 'http.close']) {
    assert.equal(h.calls.includes(name), true, name);
  }
});


test('unconfirmed local reference pauses local writes until a fresh app loads', async t => {
  const os = require('node:os'), {DatabaseSync} = require('node:sqlite');
  const codec = require('./config/collectionsCodec.js'), manual = require('./services/manualFeedStore.js');
  const previous = process.env.NODE_ENV; delete process.env.NODE_ENV;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-uncertain-'));
  const jsonPath = path.join(directory,'collection.json'), url = 'https://fixture.invalid/reference';
  const initial = {feeds:{A:[{url,rating:8}]},extension:{keep:'synthetic'},
    privatePhotoComments:{version:1,entries:{['url:'+url]:'PRIVATE_SYNTHETIC'}}};
  fs.writeFileSync(jsonPath,JSON.stringify(initial));
  let application, writes = 0, failRead = false, renames = 0, failedReads = 0;
  const faultFs = {...fs,
    renameSync(from,to) { fs.renameSync(from,to); renames++; failRead = true; throw new Error('lost acknowledgement'); },
    readFileSync(file,...args) {
      if (file === jsonPath && failRead) { failRead = false; failedReads++; throw new Error('temporary read failure'); }
      return fs.readFileSync(file,...args);
    }
  };
  const start = async (collections, faulty) => {
    const db = new DatabaseSync(':memory:'), store = manual.initializeManualFeedStore(db);
    store.close = () => db.close();
    const h = appFixture('test', {realTransport:true,realApp:true,port:0,realPlayback:true,
      manualStoreAdapter:{...manual,openPrivateManualFeedStore:()=>store},
      extraEnv:{LUMINA_MANUAL_FEEDS_DIR:directory,LUMINA_WRITER_LOCK_FILE:'/fixture/owner.lock'},
      snapshotLoader:()=>({collections,persistedState:{}}),googleIdentityReader:()=>[],
      collectionWriter:(rows,state,options={})=>{writes++;return codec.saveCollectionsSnapshot({jsonPath,collections:rows,state,...options});},
      curationCodec:{
        prepareLocalReference:(options,selection)=>codec.prepareLocalReference({...options,jsonPath,...(faulty?{fsImpl:faulty===true?faultFs:faulty}:{})},selection),
        readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
        occurrenceRuntimeFeeds:codec.occurrenceRuntimeFeeds
      }});
    application = h.exports.createApplication();
    await new Promise(resolve=>application.server.listen(0,resolve));
    const origin = 'http://127.0.0.1:'+application.server.address().port;
    const prepare = ()=>fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url})
    });
    return {h,db,prepare};
  };
  t.after(async()=>{try {await application?.stopServer();} finally {
    fs.rmSync(directory,{recursive:true,force:true});
    if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;
  }});
  const collections = structuredClone(initial.feeds), first = await start(collections,true);
  first.h.state.currentCategory='A'; first.h.state.photosList=[]; first.h.state.activePhoto=null;
  const occurrence = first.h.captured.routes.readOccurrenceCuration(url);
  assert.equal(occurrence.editable,true);
  const observed = occurrence.occurrences[0];
  const response = await first.prepare();
  assert.equal(response.status,503);
  const saved = fs.readFileSync(jsonPath), savedRow = JSON.parse(saved).feeds.A[0];
  assert.match(savedRow.localReferenceId,/^[0-9a-f-]{36}$/);
  assert.equal(collections.A[0].localReferenceId,undefined);
  assert.equal(renames,1); assert.equal(failedReads,1);
  assert.throws(()=>first.h.captured.domain.persistCollections(collections,first.h.state),/restart/i,
    'the legacy sink must not replace the unconfirmed saved reference');
  assert.throws(()=>first.h.captured.domain.persistDisplayPreference(collections,first.h.state),/restart/i);
  assert.throws(()=>first.h.captured.domain.savePhotoComment({url,comment:'do not save',expected:'',generation:'a'.repeat(64)}),/restart/i);
  assert.throws(()=>first.h.captured.domain.commitPhotoCuration({url,patch:{rating:9}}),/restart/i);
  assert.throws(()=>first.h.captured.routes.writeOccurrenceCuration({url,pool:observed.pool,index:observed.index,
    expected:observed.expected,savedExpected:observed.savedExpected,patch:{rating:9}}),/restart/i);
  assert.equal(writes,0); assert.deepEqual(fs.readFileSync(jsonPath),saved);
  assert.equal(first.h.captured.domain.getRuntimeContext({readOnly:true}).collectionWriteUncertain,true);
  assert.ok(first.h.effects.some(([kind,,,runtime])=>kind==='snapshot' && runtime.collectionWriteUncertain===true),
    'the owner attempts to publish the pause to connected clients');
  assert.equal(first.db.prepare('SELECT count(*) n FROM manual_feeds').get().n,0);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(response.headers.get('x-lumina-local-reference'),'restart-required');
  const body = await response.json();
  assert.equal(body.code,'local-reference-restart-required');
  assert.match(body.error,/restart/i);
  assert.doesNotMatch(JSON.stringify(body),/PRIVATE_SYNTHETIC|fixture\.invalid|collection\.json/);
  assert.equal((await first.prepare()).status,503);
  assert.deepEqual(fs.readFileSync(jsonPath),saved);

  await application.stopServer(); application = null;
  const reloaded=codec.loadCollectionsSnapshot({jsonPath,defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
  assert.equal(Object.hasOwn(reloaded,'parseError'),false);
  const fresh = await start(reloaded.collections,false);
  const recovered = await fresh.prepare();
  assert.equal(recovered.status,200);
  assert.equal((await recovered.json()).reference.id,savedRow.localReferenceId);
  assert.deepEqual(fs.readFileSync(jsonPath),saved,'fresh review reuses rather than rewriting the saved reference');
  assert.equal(fresh.h.captured.domain.getRuntimeContext({readOnly:true}).collectionWriteUncertain,false);

  await application.stopServer(); application = null;
  fs.writeFileSync(jsonPath,JSON.stringify(initial));
  const rigidCollections=structuredClone(initial.feeds), rigid=await start(rigidCollections,false);
  Object.defineProperty(rigidCollections,'A',{writable:false});
  const unpublished=await rigid.prepare();
  assert.equal(unpublished.status,503);
  const afterPublicationFailure=fs.readFileSync(jsonPath);
  assert.match(JSON.parse(afterPublicationFailure).feeds.A[0].localReferenceId,/^[0-9a-f-]{36}$/);
  assert.equal(rigidCollections.A[0].localReferenceId,undefined);
  assert.equal(rigid.h.captured.domain.getRuntimeContext({readOnly:true}).collectionWriteUncertain,true,
    'failed in-memory publication must pause local writes');
  assert.throws(()=>rigid.h.captured.domain.persistCollections(rigidCollections,rigid.h.state),/restart/i);
  assert.deepEqual(fs.readFileSync(jsonPath),afterPublicationFailure);

  await application.stopServer(); application = null;
  fs.writeFileSync(jsonPath,JSON.stringify(initial));
  let rejectPublication=false;
  const throwingCollections=new Proxy(structuredClone(initial.feeds),{
    set(target,key,value,receiver) {
      if (rejectPublication && key==='A') throw new Error('synthetic publication failure');
      return Reflect.set(target,key,value,receiver);
    }
  });
  const throwing=await start(throwingCollections,false);
  rejectPublication=true;
  assert.equal((await throwing.prepare()).status,503);
  const afterThrownPublication=fs.readFileSync(jsonPath);
  assert.match(JSON.parse(afterThrownPublication).feeds.A[0].localReferenceId,/^[0-9a-f-]{36}$/);
  assert.equal(throwing.h.captured.domain.getRuntimeContext({readOnly:true}).collectionWriteUncertain,true);
  assert.throws(()=>throwing.h.captured.domain.persistCollections(throwingCollections,throwing.h.state),/restart/i);
  assert.deepEqual(fs.readFileSync(jsonPath),afterThrownPublication);

  await application.stopServer(); application = null;
  fs.writeFileSync(jsonPath,JSON.stringify(initial));
  const beforeRename=fs.readFileSync(jsonPath), stableCollections=structuredClone(initial.feeds);
  let refusedRenames=0;
  const noRename={...fs,renameSync(){refusedRenames++;throw new Error('synthetic pre-rename failure');}};
  const stable=await start(stableCollections,noRename);
  stable.h.state.currentCategory='A'; stable.h.state.photosList=[]; stable.h.state.activePhoto=null;
  const stableView=stable.h.captured.routes.readOccurrenceCuration(url);
  assert.equal(stableView.editable,true);
  const stableRow=stableView.occurrences[0];
  assert.equal((await stable.prepare()).status,503);
  assert.equal(refusedRenames,2,'the existing same-assignment retry remains intact');
  assert.deepEqual(fs.readFileSync(jsonPath),beforeRename);
  assert.equal(stableCollections.A[0].localReferenceId,undefined);
  assert.throws(()=>stable.h.captured.domain.commitPhotoCuration({url,patch:{rating:9}}),/restart/i);
  assert.throws(()=>stable.h.captured.routes.writeOccurrenceCuration({url,pool:stableRow.pool,index:stableRow.index,
    expected:stableRow.expected,savedExpected:stableRow.savedExpected,patch:{rating:9}}),/restart/i);
  assert.deepEqual(fs.readFileSync(jsonPath),beforeRename);
});

test('known Google aliases veto local curation at review and save without changing first-use fallback',()=>{
  const {normalizeCachedMediaItem}=require('./services/googlePhotosCache.js');
  const url='https://lh3.googleusercontent.com/fictional=w500?fixture=1';
  const alias='https://lh3.googleusercontent.com/fictional?fixture=1';
  const other='https://lh3.googleusercontent.com/fictional?fixture=2';
  const first=normalizeCachedMediaItem({id:'DUPLICATE',googleBaseUrl:other});
  const second=normalizeCachedMediaItem({id:'DUPLICATE',googleBaseUrl:alias});
  let mode='clear';const observations=[];
  const google={
    isGooglePhotoProxyUrl:value=>Boolean(require('./domain/googlePhotoProxy.js').getGooglePhotoMediaItemId(value)),
    getCachedMediaItems:()=>[first],
    getCachedMediaItemsForIdentity:options=>{
      observations.push(options);
      if(mode==='unavailable')throw new Error('fictional cache unavailable');
      if(mode==='incomplete-first')return [null,{...second,identitySourceUrls:[alias]}];
      if(mode==='incomplete-last')return [{...second,identitySourceUrls:[alias]},null];
      if(mode==='sparse-first' || mode==='sparse-last'){
        const rows=Array(2);rows[mode==='sparse-first'?1:0]={...second,identitySourceUrls:[alias]};return rows;
      }
      if(mode==='sparse-alias-first' || mode==='sparse-alias-last'){
        const aliases=Array(2);aliases[0]=other;
        const incomplete={...first,identitySourceUrls:aliases},matching={...second,identitySourceUrls:[alias]};
        return mode==='sparse-alias-first'?[incomplete,matching]:[matching,incomplete];
      }
      const matching = mode==='overlap' ? alias
        : mode==='host' ? 'https://LH3.GOOGLEUSERCONTENT.COM:443/fictional?fixture=1#fragment' : null;
      return [{...first,identitySourceUrls:[other]},...(matching?[{...second,
        ...(mode==='host'?{googleBaseUrl:undefined}:{}),identitySourceUrls:[matching]}]:[])];
    }
  };
  const raw={feeds:{A:[{url,rating:7,localReferenceId:'00000000-0000-4000-8000-000000000101'}],
    B:[{url,rating:7,localReferenceId:'00000000-0000-4000-8000-000000000104'}]},
    privatePhotoComments:{version:1,entries:{'url:fictional':'kept'}},
    privateObservationLinks:{version:1,revision:'00000000-0000-4000-8000-000000000102',links:[{
      id:'00000000-0000-4000-8000-000000000103',
      local:{source:'local',id:'00000000-0000-4000-8000-000000000101'},
      google:{source:'google',id:'DUPLICATE'},sourcePairFingerprint:'f'.repeat(64)}]},extension:{keep:true}};
  return withBadgeFixture(async f=>{
    const routes=f.h.captured.routes;
    f.h.state.photosList=[];f.h.state.activePhoto=null;f.h.state.activeSecondPhoto=null;
    const initial=routes.readOccurrenceCuration(url),wide=routes.readPhotoCuration(url);
    assert.equal(initial.editable,true);assert.equal(wide.editable,true);assert.equal(initial.occurrences.length,2);
    const selected=initial.occurrences[0],before=fs.readFileSync(f.jsonPath,'utf8'),runtimeBefore=JSON.stringify(f.h.captured.domain.collections);
    mode='overlap';
    const refused=routes.writeOccurrenceCuration({url,pool:selected.pool,index:selected.index,
      expected:selected.expected,savedExpected:selected.savedExpected,patch:{rating:8}});
    assert.equal(refused,null,'an alias arriving after review must refuse the one-row save without another read');
    for(const rating of [8,7]){
      const result=f.h.captured.domain.commitPhotoCuration({url,capability:'curated-fields-v1',expected:wide.expected,patch:{rating}});
      assert.equal(result.conflict,true,'a matching no-op must not confirm across the new owner');
    }
    const blocked=routes.readOccurrenceCuration(url);
    assert.equal(blocked.editable,false);assert.match(blocked.reason,/mixed/i);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before,'refusal preserves feeds, notes and links');
    assert.equal(JSON.stringify(f.h.captured.domain.collections),runtimeBefore,'refusal does not publish a runtime edit');
    const externalOnly=routes.readPhotoCuration(alias);
    assert.equal(externalOnly.legacyEditable,false,'an alias alone never creates a legacy external edit');
    mode='host';
    assert.equal(routes.readOccurrenceCuration(url).editable,false,'host, default port and fragment normalization retain a known match');
    for(const order of ['incomplete-first','incomplete-last','sparse-first','sparse-last','sparse-alias-first','sparse-alias-last']){
      mode=order;
      assert.equal(routes.readOccurrenceCuration(url).editable,true,'an incomplete adapter observation remains unknown regardless of row order');
    }
    mode='clear';
    assert.equal(routes.readOccurrenceCuration(url).editable,true,'a different query identity remains distinct');
    mode='unavailable';
    assert.equal(routes.readOccurrenceCuration(url).editable,true,'unknown cache retains existing first-use behavior, not proof of sole ownership');
    assert.ok(observations.some(options=>options?.includeSourceAliases===true && options?.requireUnambiguousDocument===true));
  },{raw,googleAdapter:google});
});

for(const operation of ['occurrence-read','wide-read','occurrence-write','wide-write','wide-noop']){
  let armed=false,triggerAt=0,calls=0;
  const google={
    isGooglePhotoProxyUrl:()=>{if(armed && ++calls===triggerAt){armed=false;require('./config/atomicFile.js').invalidateMutationGeneration();}return false;},
    getCachedMediaItems:()=>[],
    getCachedMediaItemsForIdentity:()=>[]
  };
  test('local curation rejects reentrant admission changes: '+operation,()=>withBadgeFixture(async f=>{
    const url='https://fixture.invalid/reentrant',routes=f.h.captured.routes;
    f.h.state.photosList=[];f.h.state.activePhoto=null;f.h.state.activeSecondPhoto=null;
    const row=routes.readOccurrenceCuration(url).occurrences[0],wide=routes.readPhotoCuration(url);
    const before=fs.readFileSync(f.jsonPath,'utf8'),runtime=JSON.stringify(f.h.captured.domain.collections);
    armed=true;triggerAt=operation.startsWith('wide-') && !operation.endsWith('read') ? 2 : 1;calls=0;
    let result;
    if(operation==='occurrence-read')result=routes.readOccurrenceCuration(url);
    else if(operation==='wide-read')result=routes.readPhotoCuration(url);
    else if(operation==='occurrence-write')result=routes.writeOccurrenceCuration({url,pool:row.pool,index:row.index,
      expected:row.expected,savedExpected:row.savedExpected,patch:{rating:8}});
    else result=f.h.captured.domain.commitPhotoCuration({url,capability:'curated-fields-v1',expected:wide.expected,
      patch:{rating:operation==='wide-noop'?7:8}});
    assert.equal(armed,false,'the reentrant adapter actually ran');
    if(operation.endsWith('read'))assert.equal(result.editable,false);
    else if(operation==='occurrence-write')assert.equal(result,null);
    else assert.equal(result.conflict,true);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
    assert.equal(JSON.stringify(f.h.captured.domain.collections),runtime);
  },{raw:{feeds:{A:[{url:'https://fixture.invalid/reentrant',rating:7}]}},googleAdapter:google}));
}

let restore=null,restoreIdentityReads=0;
const googleRestore={
  isGooglePhotoProxyUrl:()=>false,
  getCachedMediaItems:()=>{if(restore){const run=restore;restore=null;run();}return [];},
  getCachedMediaItemsForIdentity:()=>{restoreIdentityReads++;return [{id:'RESTORED',url:'/api/google-photos/media/RESTORED?w=2560&h=1440',
    identitySourceUrls:['https://fixture.invalid/restored']}];}
};
test('local curation rechecks a local row restored by a reentrant browse adapter',()=>withBadgeFixture(async f=>{
  const url='https://fixture.invalid/restored',collections=f.h.captured.domain.collections;
  const original=collections.A[0],readsBefore=restoreIdentityReads;collections.A=[];restore=()=>{
    collections.A=[original];require('./config/atomicFile.js').invalidateMutationGeneration();
  };
  const view=f.h.captured.routes.readPhotoCuration(url);
  assert.equal(view.editable,false,'restored local ownership cannot inherit an older no-alias observation');
  assert.equal(restoreIdentityReads,readsBefore+1,'the restored local row is checked against the later identity observation');
},{raw:{feeds:{A:[{url:'https://fixture.invalid/restored',rating:7}]}},googleAdapter:googleRestore}));


test('legacy alias adapter remains conservatively distinct from an empty derived key',()=>{
  const url='https://fixture.invalid/photo';
  const {GOOGLE_IDENTITY_BASE_VETO}=require('./domain/googlePhotoProxy.js');
  assert.equal(typeof GOOGLE_IDENTITY_BASE_VETO,'symbol');
  let current=false;
  const google={
    isGooglePhotoProxyUrl:()=>false,
    getCachedMediaItems:()=>[],
    getCachedMediaItemsForIdentity:()=>{
      const row={url:'/api/google-photos/media/fixture',googleBaseUrl:url,
        identitySourceUrls:[url+'=w200?identity=other']};
      return [current?Object.defineProperty(row,GOOGLE_IDENTITY_BASE_VETO,{value:''}):row];
    }
  };
  return withBadgeFixture(async f=>{
    assert.equal(f.h.captured.routes.readPhotoCuration(url).editable,false,'an older adapter retains the conservative base veto');
    current=true;
    assert.equal(f.h.captured.routes.readPhotoCuration(url).editable,true,'an explicit empty derived key preserves distinct queries');
  },{raw:{feeds:{A:[{url,rating:7}]}},googleAdapter:google});
});
