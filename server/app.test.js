// Offline composition/resource-boundary regressions. The primary fixture is
// closed; badge composition below adds only task-owned files/loopback listeners.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const tags = Object.freeze({ isNight: false, isRain: true, isSunny: false, isCloudy: true, isSnowy: false });
const photos = count => Array.from({ length: count }, (_, i) => ({ url: `photo-${i}`, title: `Title ${i}` }));
const quiet = { log() {}, warn() {}, error() {} };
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
function appFixture(mode, { historyEnabled = false, failAt = {}, realTransport = false, port, collectionWriter, weatherService = {}, sentimentService = {}, environmentRefreshFactory, initialState, snapshotLoader, environmentSettings, environmentRead, historyStore, curationCodec = {}, consoleSink = quiet, visionRestriction } = {}) {
  const captured = {}, timers = [], intervals = [], effects = [], calls = [], imports = [], history = [];
  const hit = name => { calls.push(name); failAt[name]?.(); };
  const state = initialState ?? {};
  const collections = { A: photos(1) };
  const processFixture = { env: { NODE_ENV: mode } };
  const vision = loadIsolated(path.join(__dirname, 'jobs/visionAnalysis.js'), {
    './jobService.js': require('./jobs/jobService.js'), '../utils/asyncReduce.js': require('./utils/asyncReduce.js')
  }, { process: processFixture, console: quiet });
  const capture = (name, result) => options => { captured[name] = options; return result; };
  const noop = () => {};
  const app = { use: noop };
  let io = { engine: { use: noop }, emit: (...args) => effects.push(['emit', ...args]), close: async () => hit('io.close') };
  const server = realTransport
    ? require('node:http').createServer((_request, response) => response.end('fixture'))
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
  const dispatcher = { dispatchCommand: noop, broadcastStateSync: noop, refreshSnapshot: noop };
  const activeFeed = { getActiveCategories: () => ['A'], refreshActiveFeedIfIncluded: categories => effects.push(['refresh', categories]) };
  const fakeJob = { getLatestJob: () => null };
  const dependencies = {
    express: Object.assign(() => app, { json: noop, static: noop }), http: { createServer: () => server },
    'socket.io': { Server: function (_server, options) { if (realTransport) io = new (require('socket.io').Server)(server, options); return io; } }, './accessBoundary.js': require('./accessBoundary.js'), path, os: { networkInterfaces: () => ({}) },
    './config/configLoader.js': { port: port ?? (realTransport ? 0 : undefined), sensorHistory: { enabled: historyEnabled } }, './config/env.js': { readEnvVar: () => '', persistEnvVars: entries => effects.push(['persist-env', entries]) },
    './jobs/recrawl.js': { createRecrawlJobService: capture('recrawl', fakeJob), executeRecrawlPass: capture('recrawlPass', Promise.resolve()) },
    './jobs/jobService.js': require('./jobs/jobService.js'),
    './jobs/visionAnalysis.js': {
      createImageAnalysisRunner: options => { captured.runnerOptions = options; captured.runner = vision.createImageAnalysisRunner({ ...options, analysisRestricted: visionRestriction ?? options.analysisRestricted }); return captured.runner; },
      createVisionAnalysisJobService: capture('manual', fakeJob)
    },
    './services/photoComments.js': { createPhotoCommentStore: capture('comments', { read: () => ({ key: 'url:fixture', comment: '' }), write: (_photo, comment, expected) => { assert.equal(typeof expected,'string'); captured.commentExpected=expected; return { key: 'url:fixture', comment }; } }) },
    './services/notifier.js': { sendEmailAlert: () => hit('email') }, './config/state.js': { screensaverState: state, buildFeedConfigsFromKeywords: () => ({}) },
    './config/collections.js': { defaultCuratedCollections: collections, saveCuratedCollections: collectionWriter ?? ((...args) => effects.push(['persist', ...args])) },
    './config/collectionsCodec.js': { ...curationCodec, loadCollectionsSnapshot: snapshotLoader ?? (() => ({ collections, persistedState: { visionConfig: { apiUrl: 'https://vision.example.test' } } })) },
    './config/activeCategories.js': { loadActiveCategories: () => ['A'], createActiveCategoryDispatcher: ({ dispatchCommand }) => dispatchCommand },
    './domain/dispatch.js': { createDomainDispatcher: capture('domain', dispatcher) },
    './domain/poolRetention.js': { applyPoolPolicy: () => values => values },
    './domain/selectors.js': { selectSmartPhotoFromFeed: options => require('./domain/selectors.js').selectSmartPhotoFromFeed({ ...options, rng: () => 0.3 }), getPhotoByUrl: require('./domain/selectors.js').getPhotoByUrl, buildBalancedFeed: ({ collections: values }) => values.A },
    './domain/snapshot.js': { syncLegacySnapshot: (...args) => effects.push(['snapshot', ...args]), publicSnapshot: require('./domain/snapshot.js').publicSnapshot },
    './runtime/occurrencePublication.js': require('./runtime/occurrencePublication.js'),
    './runtime/activeFeed.js': { createActiveFeedRuntime: () => activeFeed },
    './runtime/poolSchedule.js': { createPoolScheduleRuntime: () => ({ start: () => hit('pool.start'), stop: () => hit('pool.stop') }) },
    './runtime/environmentRefresh.js': { createEnvironmentRefreshRuntime: options => {
      captured.daily = options;
      return environmentRefreshFactory ? environmentRefreshFactory(options)
        : { updateFeedsDaily: async () => {}, updateServerWeather: noop, updateNewsSentiment: noop };
    } },
    './runtime/idleDaemon.js': { createIdleDaemonRuntime: () => ({ notifyActivity: noop, start: () => hit('idle.start'), stop: () => hit('idle.stop') }) },
    './runtime/kioskControl.js': { createKioskControlRuntime: () => ({ getRuntimeContext: () => ({}), killKioskBrowser: () => hit('kiosk.stop') }) },
    './services/system.js': {}, './services/weather.js': weatherService, './services/googlePhotos.js': { isGooglePhotoProxyUrl:value=>Boolean(require('./services/googlePhotosCache.js').getGooglePhotoMediaItemId(value)), getCachedMediaItems: options => { captured.googleReadOptions=options; return []; } },
    './services/sentiment.js': sentimentService, './services/ecowitt.js': { createEcowittRuntime: capture('ecowitt', {}) }, './services/sensorHistory.js': { ...require('./services/sensorHistory.js'), createSensorHistoryStore: options => { hit('history.open'); history.push(options); return historyStore ?? { close: () => hit('history.close'), record: () => hit('history.record') }; } },
    './config/localSettings.js': {}, './services/sensorPlatform.js': { createSensorPlatform: () => ({ read: async () => environmentRead?.(), start: () => hit('sensor.start'), stop: () => hit('sensor.stop') }) },
    './domain/environmentSettings.js': { normalizeEnvironmentSettings: () => environmentSettings ?? ({}), toRuntimeSettings: () => ({}) },
    './services/crawler.js': {}, './utils/fn.js': require('./utils/fn.js'),
    './services/vision.js': { analyzeImageContent: async (...args) => { effects.push(['analyze', ...args]); return tags; } },
    './routes.js': capture('routes'), './sockets.js': capture('sockets')
  };
  const exports = loadIsolated(path.join(__dirname, 'app.js'), dependencies, {
    process: processFixture, console: consoleSink, __dirname,
    setTimeout: (fn, delay) => { const handle = { fn, delay }; timers.push(handle); return handle; },
    setInterval: (fn, delay) => { const handle = { fn, delay }; intervals.push(handle); return handle; },
    clearTimeout: handle => { hit('timeout.clear'); handle.cleared = true; },
    clearInterval: handle => { hit('interval.clear'); handle.cleared = true; }
  }, request => imports.push(request));
  return { exports, captured, timers, intervals, effects, state, calls, imports, history };
}

test('app binds and exports the same runner for daily, recrawl, manual and legacy callbacks and reads config live', async () => {
  const { exports, captured, timers, effects, state } = appFixture('test');
  const trigger = exports.triggerImageAnalysisBackground;
  assert.equal(trigger, captured.runner);
  for (const caller of ['daily', 'recrawl', 'manual', 'sockets']) assert.equal(captured[caller].triggerImageAnalysisBackground, trigger);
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
  exports.startServer();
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


test('bare app import and export inventory do not load any effectful dependency', () => {
  const imports = [];
  const exports = loadIsolated(path.join(__dirname, 'app.js'), {}, {}, name => imports.push(name));
  assert.equal(typeof exports.createApplication, 'function');
  assert.ok(Object.keys(exports).includes('startServer'));
  assert.ok(Object.keys(exports).includes('screensaverState'));
  assert.deepEqual(imports, []);
});

test('explicit construction defers owned history, daemon schedules and listening until start', () => {
  const h = appFixture('production', { historyEnabled: true });
  assert.deepEqual(h.imports, [], 'the legacy facade is initially lazy');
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

test('legacy getters share one default application and stable function/state identities without starting it', () => {
  const h = appFixture('production', { historyEnabled: true });
  const first = h.exports.triggerImageAnalysisBackground;
  assert.equal(first, h.exports.triggerImageAnalysisBackground);
  assert.equal(first, h.captured.runner);
  assert.equal(h.exports.screensaverState, h.state);
  assert.equal(h.exports.server, h.exports.server);
  assert.equal(h.exports.startServer, h.exports.startServer);
  assert.deepEqual([h.timers, h.intervals, h.history, h.calls], [[], [], [], []]);
});

test('server entrypoint retains the startServer facade and helper re-export identities', () => {
  const h = appFixture('production');
  const facade = loadIsolated(path.join(__dirname, '../server.js'), {
    dotenv: { config() {} }, './server/app.js': h.exports
  });
  assert.equal(h.calls.filter(name => name === 'listen').length, 1);
  assert.equal(facade.tagPhotosWithKeywords, h.exports.tagPhotosWithKeywords);
  assert.equal(facade.screensaverState, h.exports.screensaverState);
  assert.equal(facade.curatedCollections, h.exports.curatedCollections);
  assert.equal(facade.updateServerWeather, h.exports.updateServerWeather);
});


test('the lazy facade retains writable and configurable CommonJS export behavior', () => {
  const h = appFixture('test');
  const replacement = () => ['replacement'];
  h.exports.tagPhotosWithKeywords = replacement;
  assert.equal(h.exports.tagPhotosWithKeywords, replacement);
  assert.equal(h.exports.screensaverState, h.state);
  assert.deepEqual(h.timers, []);
  delete h.exports.tagPhotosWithKeywords;
  assert.equal(Object.hasOwn(h.exports, 'tagPhotosWithKeywords'), false);
});

test('typed consumers retain concrete legacy callable exports rather than an any or missing-member facade', () => {
  const ts = require('typescript');
  const filename = path.resolve(__dirname, '../facade-consumer.fixture.ts');
  const source = [
    "import app = require('./server/app.js');",
    'const start: () => void = app.startServer;',
    'const factory = app.createApplication;',
    'const stop: () => Promise<void> = app.stopServer;',
    'const tag = app.tagPhotosWithKeywords;',
    '// @ts-expect-error The zero-argument start contract must not degrade to any.',
    "app.startServer('unexpected');"
  ].join('\n');
  const options = { allowJs: true, checkJs: false, strict: true, noEmit: true, skipLibCheck: true,
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10 };
  const host = ts.createCompilerHost(options), read = host.readFile.bind(host), exists = host.fileExists.bind(host);
  host.readFile = name => path.resolve(name) === filename ? source : read(name);
  host.fileExists = name => path.resolve(name) === filename || exists(name);
  const program = ts.createProgram([filename], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(error => error.file && path.resolve(error.file.fileName) === filename);
  assert.deepEqual(diagnostics.map(error => ts.flattenDiagnosticMessageText(error.messageText, ' ')), []);
});


const flush = () => new Promise(setImmediate);
const sourceEntrypoint = (h, process) => loadIsolated(path.join(__dirname, '../server.js'), {
  dotenv: { config() {} }, './server/app.js': h.exports
}, { process, console: quiet }, () => {}, true);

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

test('native entrypoint owns signal shutdown, while ordinary facade imports own no process handlers', async () => {
  const h = appFixture('production'), signals = new Map(), exits = [];
  sourceEntrypoint(h, { once: (name, fn) => signals.set(name, fn), exit: code => exits.push(code) });
  assert.deepEqual([...signals.keys()], ['SIGTERM', 'SIGINT']);
  signals.get('SIGTERM')(); await flush();
  assert.deepEqual(exits, [0]);
  assert.equal(h.exports.server.listening, false);
  assert.equal(h.calls.includes('io.close'), true);
});

test('native entrypoint exits failed startup only after owned cleanup', async () => {
  const h = appFixture('production', { failAt: { listen: () => { throw new Error('listen failed'); } } }), exits = [];
  sourceEntrypoint(h, { once() {}, exit: code => exits.push([code, h.calls.includes('io.close')]) });
  await flush(); assert.deepEqual(exits, [[1, true]]);
});

test('a fatal asynchronous server error exits through the same native cleanup owner', async () => {
  const h = appFixture('production'), exits = [];
  sourceEntrypoint(h, { once() {}, exit: code => exits.push(code) });
  h.exports.server.emit('error', Object.assign(new Error('fatal'), { code: 'EACCES' }));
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
    for (const name of ['history.open','idle.start','pool.start','sensor.start','email']) assert(!h.calls.includes(name));
    const origin = `http://127.0.0.1:${occupied.address().port}`;
    assert.equal(await (await fetch(origin)).text(), 'incumbent');
  } finally {
    await app.stopServer();
    occupied.closeAllConnections();
    await new Promise(resolve => occupied.close(resolve));
  }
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
  sourceEntrypoint(h, { once() {}, exit: code => exits.push([code, h.calls.includes('io.close')]) });
  h.exports.server.emit('error', Object.assign(new Error('busy'), { code:'EADDRINUSE' }));
  await flush(); assert.deepEqual(exits, [[1, true]]);
  assert.equal(h.timers.some(({ delay }) => delay === 1000), false);
});

test('null startup failures still close the bound listener and exit', async () => {
  const h = appFixture('production', {failAt:{'sensor.start':()=>{throw null;}}}), exits = [];
  sourceEntrypoint(h, {once() {}, exit:code=>exits.push(code)});
  await flush(); assert.deepEqual(exits, [1]);
  assert.equal(h.exports.server.listening, false);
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
  assert.deepEqual(h.effects, [['persist', app.curatedCollections, h.state], ['persist', app.curatedCollections, h.state, { throwOnError: true, rejectDuplicateUrls: true }], ['persist', app.curatedCollections, h.state, { rejectDuplicateUrls: true }], ['persist-env', entries]]);
});


test('composition binds private comments to the existing file and known-photo effect only', () => {
  const h = appFixture('test');
  h.exports.createApplication();
  assert.equal(h.captured.comments.jsonPath, path.join(__dirname, '../curated_collections.json'));
  assert.deepEqual(h.captured.domain.savePhotoComment({ url: 'photo-0', comment: 'Note', expected: '' }), { key: 'url:fixture', comment: 'Note' });
  assert.throws(() => h.captured.domain.savePhotoComment({ url: 'unknown', comment: 'Note' }), /identity no longer available/);
  assert.deepEqual(h.captured.routes.readPhotoComment({ url: 'photo-0' }), { key: 'url:fixture', comment: '' });
  assert.equal(h.captured.commentExpected,'');assert.deepEqual(h.captured.googleReadOptions,{readOnly:true,includeUnavailable:true});
  assert.deepEqual(h.effects, []);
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
  const fakeApp = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [method, (url, handler) => routes.set(method + url, handler)]));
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
    const policySpec = commands.SOCKET_COMMAND_LISTENER_SPECS.find(spec => spec.event === 'update-pool-policy');
    assert.ok(policySpec);
    const failure = new Error('Fixture socket failure'), logs = [], emitted = [], listeners = new Map();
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
      : ['./services/notifier.js', './services/googlePhotos.js', './services/system.js', './socketLegacyCompatibility.js'].includes(name)
        ? {} : nativeRequire(name),
      { log() {}, error: (...args) => logs.push(args) });
    moduleFixture.exports({
      io: { on: (_event, connected) => connected({ id: 'fixture', on: (event, handler) => listeners.set(event, handler), emit: (...args) => emitted.push(args) }) },
      state: {}, collections: {}, getLocalIpAddresses: () => [], port: 0,
      dispatchCommand: () => mode === 'null' ? Promise.reject(null) : mode === 'dispatch' ? Promise.reject(failure) : Promise.resolve({})
    });
    // Deliberately ignore the promise, just like Socket.IO/EventEmitter.
    listeners.get('update-pool-policy')({ name: 'A', policy: { maxPhotos: 500 } });
    setTimeout(() => {
      assert.equal(logs.length, 1);
      assert.match(logs[0][0], /update-pool-policy/);
      assert.equal(logs[0][1], mode === 'null' ? 'null' : failure.message);
      assert.equal(emitted.some(([event]) => event === 'state-sync'), true, 'initial sync only');
      assert.equal(emitted.length, 2, 'no success emitted after failure');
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
async function withBadgeFixture(run, { raw, disabledWriter = false, oldCodec = false, oldDefault = false, oldWeight = false, disableConsentGuard = false, disabledMetadataGuard = false, sharedDir, socketConsole = quiet } = {}) {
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
      './configLoader.js': { location: {} }, '../utils/keywordSpecs.js': require('./utils/keywordSpecs.js')
    }).screensaverState;
    if (oldDefault) defaults.widgets.qrcode = true;
    return defaults;
  };
  const reconstruct = () => {
    const h = appFixture('test', { initialState: defaultState(), collectionWriter: writerModule.exports.saveCuratedCollections,
      snapshotLoader: options => codec.loadCollectionsSnapshot({ ...options, jsonPath }),
      curationCodec:{readPhotoCuration:options=>codec.readPhotoCuration({...options,jsonPath}),
        commitOccurrenceCuration:(options,payload)=>codec.commitOccurrenceCuration({...options,jsonPath},payload),
        commitPhotoCuration:(options,payload)=>{if(failWrite)throw new Error('Fixture curation disk unavailable');return codec.commitPhotoCuration({...options,jsonPath},payload);}} });
    h.exports.createApplication();
    return h;
  };
  if (raw !== undefined) fs.writeFileSync(jsonPath, JSON.stringify(raw));
  else {
    // The fixture models an already-started owner; production creates this only after bind.
    const initial = codec.loadCollectionsSnapshot({jsonPath,defaultCollections:{A:photos(1)},
      defaultState:defaultState(),buildFeedConfigsFromKeywords:()=>({})});
    codec.createInitialCollectionsSnapshot(jsonPath,initial);
  }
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
    name => ['./services/googlePhotos.js', './services/notifier.js', './services/system.js'].includes(name) ? {} : createRequire(socketsFile)(name), socketConsole);
  let connection;
  const listeners = new Map(), socketEvents = [];
  sockets.exports({ ...h.captured.sockets, io: { on: (_event, callback) => { connection = callback; }, emit() {} },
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
  await f.listeners.get('update-vision-config')({ model: 'legacy' });
  assert.equal(f.h.state.visionModelRevision, revision);
  assert.equal((await model('apiKey', 'SYNTHETIC', f.h.state.visionModelRevision)).status, 400);
  assert.equal((await model('model', 'stale', '')).status, 400);
  const beforeRestart = f.h.state.visionModelRevision;
  require('./domain/dispatch.js').createDomainDispatcher(f.h.captured.domain);
  assert.notEqual(f.h.state.visionModelRevision, beforeRestart);
  assert.equal((await model('model', 'stale', beforeRestart)).status, 409);
}));

test('unguarded delayed and old-tab model writes preserve guarded models and other settings', () => withBadgeFixture(async f => {
  const { createRequire } = require('node:module');
  const filename = path.join(__dirname, 'socketLegacyCompatibility.js'), module = { exports: {} };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(module, name =>
    name === './config/collections.js' ? { saveCuratedCollections() {} } :
      ['./services/googlePhotos.js', './config/env.js'].includes(name) ? {} : createRequire(filename)(name));
  const legacy = module.exports.createSocketLegacyCompatibility({ io: { emit() {} }, state: f.h.state, collections: {}, broadcast() {} });
  for (const field of ['model', 'fallbackModel']) {
    const other = field === 'model' ? 'fallbackModel' : 'model';
    const delayed = { [field]: 'stale', [other]: '' };
    assert.equal((await f.model(other, `saved-${other}`)).status, 200);
    assert.equal((await f.model(field, `saved-${field}`)).status, 200);
    const revision = f.h.state.visionModelRevision;
    assert.equal((await f.patch({ theme: 'legacy-theme', visionConfig: delayed })).status, 200);
    await f.listeners.get('update-vision-config')(delayed);
    await legacy.statePatch({ payload: { theme: 'legacy-compatible', visionConfig: { ...delayed, extra: 'retained' } } });
    for (const key of ['model', 'fallbackModel']) {
      assert.equal(f.h.state.visionConfig[key], `saved-${key}`);
      assert.equal(f.disk().visionConfig[key], `saved-${key}`);
    }
    assert.equal(f.h.state.visionModelRevision, revision);
    assert.equal(f.h.state.theme, 'legacy-compatible');
    assert.equal(f.h.state.visionConfig.extra, 'retained');
    const oldTab = { ...delayed, apiUrl: '', apiKey: '', fallbackUrl: '', fallbackApiKey: '' };
    assert.equal((await f.patch({ theme: 'refused', visionConfig: oldTab })).status, 500);
    await f.listeners.get('update-vision-config')(oldTab);
    await assert.rejects(legacy.statePatch({ payload: { visionConfig: oldTab } }), /only be changed in local configuration/);
    assert.equal(f.h.state.theme, 'legacy-compatible');
    for (const key of ['model', 'fallbackModel']) {
      assert.equal(f.h.state.visionConfig[key], `saved-${key}`);
      assert.equal(f.disk().visionConfig[key], `saved-${key}`);
    }
  }
}, { raw: { feeds: { A: [{ url: 'fixture' }] } } }));

test('consent revisions fence stale revokes after a legacy no-op revoke', () => withBadgeFixture(async f => {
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

test('legacy socket no-op revoke advances consent revision', () => withBadgeFixture(async f => {
  const stale = f.h.state.fallbackConsentRevision;
  f.listeners.get('toggle-allow-openai-fallback')(false);
  await new Promise(setImmediate);
  assert.notEqual(f.h.state.fallbackConsentRevision, stale);
  assert.equal((await f.consent({ enabled: true, expectedRevision: stale })).status, 403);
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
  f.listeners.get('toggle-allow-openai-fallback')(false);
  await new Promise(setImmediate);
  assert.equal(f.h.state.allowOpenAiFallback, false);
  assert.equal(f.writes(), 0, 'current legacy HTTP and dispatcher-backed socket also avoid writes');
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

test('pool creation protects duplicate data and retries through REST and socket', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0] }];
  const original = JSON.stringify(duplicate);
  fs.writeFileSync(f.jsonPath, original);
  const body = { name: 'New', keywords: ['forest'] };
  const request = async () => fetch(`${f.baseUrl}/api/pools`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const emit = () => new Promise(resolve => f.listeners.get('add-category')(body, resolve));
  assert.equal((await request()).status, 500);
  assert.deepEqual(await emit(), { success: false });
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
  assert.deepEqual(await emit(), { success: false });
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

test('pool creation socket retry commits after a failed save', () => withBadgeFixture(async f => {
  const body = { name: 'New', keywords: ['forest'] };
  const emit = () => new Promise(resolve => f.listeners.get('add-category')(body, resolve));
  f.fail(true);
  assert.deepEqual(await emit(), { success: false });
  assert.equal(f.h.captured.domain.collections.New, undefined);
  f.fail(false);
  assert.deepEqual(await emit(), { success: true });
  assert.deepEqual(f.disk().feeds.New, []);
  assert.deepEqual(f.reconstruct().captured.domain.collections.New, []);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

test('pool deletion preserves disk and original memory duplicates and retries over REST and socket', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.Target[0] }];
  const original = JSON.stringify(duplicate);
  fs.writeFileSync(f.jsonPath, original);
  const request = () => fetch(`${f.baseUrl}/api/pools/Target`, { method: 'DELETE' });
  const emit = () => new Promise(resolve => f.listeners.get('delete-category')('Target', resolve));
  assert.equal((await request()).status, 500);
  assert.deepEqual(await emit(), { success: false });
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
  assert.deepEqual(await emit(), { success: false });
  assert.equal(f.h.captured.domain.collections.Target.length, 1);
  assert.deepEqual(f.disk(), clean);
  f.fail(false);
  assert.deepEqual(await emit(), { success: true });
  assert.equal(f.h.captured.domain.collections.Target, undefined);
  assert.equal(f.disk().feeds.Target, undefined);
  assert.equal(f.reconstruct().captured.domain.collections.Target, undefined);
  assert.equal((await request()).status, 404);
  assert.deepEqual(await emit(), { success: false });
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

test('photo edit socket acknowledges duplicate refusal and identical retry', () => withBadgeFixture(async f => {
  const clean = f.disk(), duplicate = structuredClone(clean);
  duplicate.feeds.B = [{ ...duplicate.feeds.A[0] }];
  const original = JSON.stringify(duplicate);
  fs.writeFileSync(f.jsonPath, original);
  const emit = () => new Promise(resolve => f.listeners.get('set-photo-crop')({ url: 'old-fixture', cropPercent: 30 }, resolve));
  assert.deepEqual(await emit(), { success: false });
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), original);
  fs.writeFileSync(f.jsonPath, JSON.stringify(clean));
  assert.deepEqual(await emit(), { success: true });
  assert.equal(f.disk().feeds.A[0].cropPercent, 30);
}, { raw: { feeds: { A: [{ url: 'old-fixture' }] } } }));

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

for (const [field, event, beforeValue, desired] of [
  ['scaleMode', 'change-scale-mode', 'cover', 'contain'],
  ['splitPortrait', 'toggle-split-portrait', false, true]
]) {
  test(`layout guard: ${field} registered socket contains failures and identical retry persists`, () => withBadgeFixture(async f => {
    const oldBytes = fs.readFileSync(f.jsonPath);
    f.fail(true);
    f.listeners.get(event)(desired);
    await new Promise(setImmediate);
    assert.equal(f.h.state[field], desired);
    assert.deepEqual(fs.readFileSync(f.jsonPath), oldBytes);
    f.fail(false);
    const writes = f.writes();
    f.listeners.get(event)(desired);
    await new Promise(setImmediate);
    assert.equal(f.writes(), writes + 1);
    assert.equal(f.disk()[field], desired);
    assert.equal(f.reconstruct().state[field], desired);
  }, { raw: { feeds: { A: [{ url: 'old-fixture' }] }, [field]: beforeValue } }));
}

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

test('split crop guard: registered socket failure and identical retry persist', () => withBadgeFixture(async f => {
  const before=fs.readFileSync(f.jsonPath);f.fail(true);
  f.listeners.get('change-split-crop')(75);await new Promise(setImmediate);
  assert.equal(f.h.state.splitCropPercent,75);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  f.fail(false);const writes=f.writes();
  f.listeners.get('change-split-crop')(75);await new Promise(setImmediate);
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
      assert.equal(collections.A[0].url, 'new-fixture');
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
      assert.equal(collections.A[0].url, 'new-fixture');
    }
    assert.equal(broadcasts, 0, 'no success refresh/broadcast after refusal');
    assert.deepEqual(fs.readFileSync(f.jsonPath), before, 'the original file stays unchanged');
    assert.equal(f.writes(), 1, 'the actual composed writer is reached');
    assert(collections.A.length > 0, 'failure does not claim to roll memory back');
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

// Isolated actual job lifecycles and composed writer: failure can leave memory changed.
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
    assert.equal(collections.A[0].url, 'fresh-fixture', 'memory changes are not rolled back');
    assert.equal(f.writes(), 1);
    if (fail) {
      assert.match(job.error, /memory.*not be confirmed/i);
      const { createRecrawlFeedback, observeRecrawlEvent } = await loadJobStatus();
      const visible = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', job);
      assert.equal(visible.status, 'error');
      assert.equal(visible.message, job.error, 'client retains partial-application warning');
      assert.deepEqual(f.disk(), prior);
      assert.equal(broadcasts, 0);
      assert(events.some(({event,payload}) => event === 'recrawl-complete' && payload.success === false));
      assert(!events.some(({event,payload}) => event === 'recrawl-complete' && payload.success === true));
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

test('recrawl after failed save does not imply a no-update pass saved the in-memory feed', () => withBadgeFixture(async f => {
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
  assert.equal(collections.A[0].url, 'fresh-fixture');
  assert.deepEqual(f.disk(), before);
  f.fail(false); await service.submit({categories:['A']}); await service.waitForIdle();
  const retry = service.getLatestJob();
  assert.equal(retry.status, 'succeeded');
  assert.equal(retry.result.updatedAny, false);
  assert.match(retry.progress.message, /not saved by this pass/i);
  assert.equal(f.writes(), 1, 'no new implicit persistence');
  assert.deepEqual(f.disk(), before);
  const legacy = events.filter(({event}) => event === 'recrawl-complete').at(-1).payload;
  assert.equal(legacy.success, true);
  assert.equal(legacy.message, retry.progress.message);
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
      assert.equal(f.h.captured.daily.collections.A[0].url, 'daily-fixture', 'memory was already changed');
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
    assert.equal(collections.A[0].url, 'daily-scheduled-fixture', 'in-memory change remains possible');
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

test('badge actual socket toggle sets explicit visibility, not inversion, and survives reconstruction', () => withBadgeFixture(async f => {
  for (const visible of [true, true, false, false]) {
    const before = f.writes();
    f.listeners.get('toggle-widget')({ widgetName: 'qrcode', visible });
    // Registration deliberately returns no promise; wait for its dispatched effect.
    await new Promise(setImmediate);
    assert.equal(f.writes(), before + 1);
    assert.equal(f.disk().widgets.qrcode, visible);
    assert.equal(f.reconstruct().state.widgets.qrcode, visible);
  }
}));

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
test('blue filter actual socket identical retry contains failure and persists explicit values', () => withBadgeFixture(async f => {
  f.fail(true);
  const oldBytes = fs.readFileSync(f.jsonPath);
  f.listeners.get('toggle-widget')({ widgetName: 'blueLightFilter', visible: true });
  await new Promise(setImmediate);
  assert.equal(f.h.state.widgets.blueLightFilter, true);
  assert.deepEqual(fs.readFileSync(f.jsonPath), oldBytes);
  f.fail(false);
  for (const visible of [true, true, false, false]) {
    const before = f.writes();
    f.listeners.get('toggle-widget')({ widgetName: 'blueLightFilter', visible });
    await new Promise(setImmediate);
    assert.equal(f.writes(), before + 1);
    assert.equal(f.disk().widgets.blueLightFilter, visible);
    assert.equal(f.reconstruct().state.widgets.blueLightFilter, visible);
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
test('unrated preference validates exact numbers and strict identical retry through actual HTTP/socket registration', () => withBadgeFixture(async f => {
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
  f.fail(true);
  f.listeners.get('change-unrated-playback-weight')(7);
  await new Promise(setImmediate);
  assert.equal(f.h.state.unratedPlaybackWeight, 7);
  assert.equal(f.disk().unratedPlaybackWeight, 2);
  f.fail(false);
  f.listeners.get('change-unrated-playback-weight')(7);
  await new Promise(setImmediate);
  assert.equal(f.disk().unratedPlaybackWeight, 7);
  assert.equal(f.reconstruct().state.unratedPlaybackWeight, 7);
  const count = f.writes(); f.listeners.get('change-unrated-playback-weight')('8'); await new Promise(setImmediate);
  assert.equal(f.writes(), count);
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
  const payload={url,capability:'curated-fields-v1',expected:before.expected,patch:{rating:9,loved:true}};
  const saved=await dispatcher.dispatchCommand({type:'set-photo-curation',payload});
  assert.deepEqual(f.h.captured.googleReadOptions,{readOnly:true,includeUnavailable:true});
  assert.equal(saved.curation.occurrences[0].savedScore,9);assert.equal(f.disk().feeds.A[0].loved,true);
  assert.equal(f.reconstruct().captured.domain.collections.A[0].rating,9);
  f.fail(true);const latest=read();
  await assert.rejects(dispatcher.dispatchCommand({type:'set-photo-curation',payload:{...payload,expected:latest.expected,patch:{rating:3}}}),/disk unavailable/);
  assert.equal(f.h.captured.domain.collections.A[0].rating,9);assert.equal(f.disk().feeds.A[0].rating,9);
},{raw:{feeds:{A:[{url:'curated-fixture',rating:6,loved:false,title:'Existing',cropPercent:20}]}}}));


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

test('slideshow metadata socket protects duplicate file while keeping memory and retry effects', () => withBadgeFixture(async f => {
  const bytes = fs.readFileSync(f.jsonPath), report = {url:'fixture-image', orientation:'landscape', width:1024, height:768};
  f.listeners.get('report-photo-metadata')(report); await new Promise(setImmediate);
  assert.deepEqual(fs.readFileSync(f.jsonPath), bytes);
  assert.equal(f.h.captured.domain.collections.A[0].width, 1024);
  assert.ok(f.h.effects.some(([type, event]) => type === 'emit' && event === 'state-sync'));
  assert.equal(f.disk().feeds.B.length, 1);
  const writes = f.writes();
  f.listeners.get('report-photo-metadata')(report); await new Promise(setImmediate);
  assert.deepEqual(fs.readFileSync(f.jsonPath), bytes);
  assert.equal(f.writes(), writes, 'identical observation does not retry a refused write');
}, {raw:{feeds:{A:[{url:'fixture-image'}], B:[{url:'fixture-image',title:'second'}]}}}));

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


test('broken slideshow socket keeps duplicate memberships and advances to the healthy photo', () => withBadgeFixture(async f => {
  const rows = f.h.captured.domain.collections.A;
  f.h.state.currentCategory = 'A'; f.h.state.photosList = rows; f.h.state.activePhoto = rows[0];
  const before = fs.readFileSync(f.jsonPath);
  f.listeners.get('mark-photo-broken')({url:'broken-fixture'}); await new Promise(setImmediate);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  assert.equal(f.h.captured.domain.collections.A[0].isBroken,true);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  assert.ok(f.h.effects.some(([type,event])=>type==='emit'&&event==='photo-update'));
  const writes = f.writes();
  f.listeners.get('mark-photo-broken')({url:'broken-fixture'}); await new Promise(setImmediate);
  assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
  assert.equal(f.writes(),writes,'identical report is not a retry');
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}], B:[{url:'broken-fixture',title:'duplicate'}]}}}));

test('old broken-photo adapter fails the duplicate preservation oracle', () =>
  assert.rejects(withBadgeFixture(async f => {
    const before = fs.readFileSync(f.jsonPath);
    f.listeners.get('mark-photo-broken')({url:'broken-fixture'}); await new Promise(setImmediate);
    assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  }, {disabledMetadataGuard:true, raw:{feeds:{A:[{url:'broken-fixture',rating:8}],B:[{url:'broken-fixture'}]}}}), assert.AssertionError));

for (const fail of [false,true]) {
  test(`broken slideshow socket ${fail ? 'continues after failed save' : 'persists normally'}`, () => withBadgeFixture(async f => {
    const rows=f.h.captured.domain.collections.A;
    f.h.state.currentCategory='A';f.h.state.photosList=rows;f.h.state.activePhoto=rows[0];
    const before=fs.readFileSync(f.jsonPath);f.fail(fail);
    f.listeners.get('mark-photo-broken')({url:'broken-fixture'});await new Promise(setImmediate);
    assert.equal(f.h.state.activePhoto.url,'healthy-fixture');
    assert.ok(f.h.effects.some(([type,event])=>type==='emit'&&event==='photo-update'));
    if(fail) assert.deepEqual(fs.readFileSync(f.jsonPath),before);
    else { assert.equal(f.disk().feeds.A[0].isBroken,true);assert.equal(f.disk().feeds.A[0].rating,1); }
  }, {raw:{feeds:{A:[{url:'broken-fixture',rating:8},{url:'healthy-fixture',rating:8}]}}}));
}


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

test('legacy Socket.IO revoke and re-enable invalidates pending fallback transfers', () => withBadgeFixture(async f => {
  const http = require('node:http'), { Server } = require('socket.io');
  const { io: connect } = require('../client/node_modules/socket.io-client');
  const { createRequire } = require('node:module');
  const legacyFile = path.join(__dirname, 'socketLegacyCompatibility.js'), legacy = {exports:{}};
  compileFunction(fs.readFileSync(legacyFile,'utf8'), ['module','require'], {filename:legacyFile})(legacy, name =>
    name === './config/collections.js' ? {saveCuratedCollections(){}} :
      ['./services/googlePhotos.js','./config/env.js'].includes(name) ? {} : createRequire(legacyFile)(name));
  const socketFile = path.join(__dirname,'sockets.js'), sockets = {exports:{}};
  compileFunction(fs.readFileSync(socketFile,'utf8'), ['module','require','console'], {filename:socketFile})(sockets, name =>
    name === './socketLegacyCompatibility.js' ? legacy.exports :
      ['./services/googlePhotos.js','./services/notifier.js','./services/system.js'].includes(name) ? {} : createRequire(socketFile)(name), quiet);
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
    sockets.exports({...f.h.captured.sockets, io, dispatchCommand:undefined, broadcastStateSync:undefined});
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
      const sync = new Promise(resolve => client.once('state-sync',resolve));
      client.emit('toggle-allow-openai-fallback',false);
      assert.equal((await sync).allowOpenAiFallback, false);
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

test('Vision local-only boundary rejects clear, redirect, replacement and stale writes on every transport', () => withBadgeFixture(async f => {
  const { createRequire } = require('node:module');
  const filename = path.join(__dirname, 'socketLegacyCompatibility.js'), legacyModule = {exports:{}};
  const nativeRequire = createRequire(filename);
  compileFunction(fs.readFileSync(filename,'utf8'), ['module','require'], {filename})(legacyModule, name =>
    name === './config/collections.js' ? {saveCuratedCollections(){}} :
      ['./services/googlePhotos.js','./config/env.js'].includes(name) ? {} : nativeRequire(name));
  const legacy = legacyModule.exports.createSocketLegacyCompatibility({io:{emit(){}},state:f.h.state,collections:{},broadcast(){}});
  const original = {apiUrl:'https://primary.invalid/v1',model:'fixture-vl',apiKey:' SYNTHETIC_PRIMARY ',fallbackUrl:'https://fallback.invalid/v1',fallbackModel:'fixture-fallback',fallbackApiKey:' SYNTHETIC_FALLBACK ',extra:'local metadata'};
  f.h.state.visionConfig = {...original};
  const seeded=f.disk(); seeded.visionConfig={...original}; fs.writeFileSync(f.jsonPath,JSON.stringify(seeded));
  const before=fs.readFileSync(f.jsonPath);
  for (const channel of ['http', 'socket', 'legacy']) {
    for (const [url,key] of [['apiUrl','apiKey'],['fallbackUrl','fallbackApiKey']]) {
      // Clear/change/replace, unchanged stale saves, ABA attempts, combined and mixed writes.
      for (const patch of [{[key]:''}, {[url]:'https://attacker.invalid/v1'}, {[key]:'SYNTHETIC_REPLACEMENT'},
        {[url]:original[url]}, {[key]:original[key]}, {[url]:'https://attacker.invalid/v1',[key]:''},
        {[url]:original[url],model:'malicious-mixed'}]) {
        if (channel === 'http') assert.equal((await f.patch({visionConfig:patch})).status,500);
        if (channel === 'socket') { f.listeners.get('update-vision-config')(patch); await new Promise(setImmediate); }
        if (channel === 'legacy') await assert.rejects(legacy.statePatch({payload:{visionConfig:patch}}), /only be changed in local configuration/);
        assert.deepEqual(f.h.state.visionConfig,original);
        assert.deepEqual(fs.readFileSync(f.jsonPath),before);
      }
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
  const legacyFile = path.join(__dirname, 'socketLegacyCompatibility.js'), legacy = { exports: {} };
  compileFunction(fs.readFileSync(legacyFile, 'utf8'), ['module', 'require'], { filename: legacyFile })(legacy, name =>
    name === './config/collections.js' ? { saveCuratedCollections() {} } :
      ['./services/googlePhotos.js', './config/env.js'].includes(name) ? {} : createRequire(legacyFile)(name));
  const socketFile = path.join(__dirname, 'sockets.js'), sockets = { exports: {} };
  compileFunction(fs.readFileSync(socketFile, 'utf8'), ['module', 'require', 'console'], { filename: socketFile })(sockets, name =>
    name === './socketLegacyCompatibility.js' ? legacy.exports :
      ['./services/googlePhotos.js', './services/notifier.js', './services/system.js'].includes(name) ? {} : createRequire(socketFile)(name), quiet);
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
    for (const dispatched of [true, false]) {
      const server = http.createServer(), io = new Server(server); servers.push({server, io});
      sockets.exports({ ...f.h.captured.sockets, io, dispatchCommand: dispatched ? dispatcher.dispatchCommand : undefined,
        broadcastStateSync: dispatched ? dispatcher.broadcastStateSync : undefined });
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
      await socketWrite(false); assert.equal(f.h.state.allowOpenAiFallback, false);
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
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher({ ...h.captured.domain, refreshActiveFeed() {} });
  const routeFile = path.join(__dirname, 'routes.js'), nativeRequire = createRequire(routeFile), routeModule = { exports: {} };
  compileFunction(fs.readFileSync(routeFile, 'utf8'), ['module', 'require'], { filename: routeFile })(routeModule,
    name => name === './services/googlePhotos.js' ? { getCachedMediaItems: () => [] }
      : name === './services/weather.js' ? {} : nativeRequire(name));
  const routes = new Map();
  const fakeApp = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [method, (url, handler) => routes.set(method + url, handler)]));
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
});
