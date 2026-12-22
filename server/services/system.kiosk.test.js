// Exercise the real kiosk adapter with synthetic child processes, never a desktop.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const path = require('node:path');

function fixture(killResult = true, onExit = () => {}, extraEnv = {}, { throwAt = [], syntheticHost = false, onSpawn = () => {} } = {}) {
  const filename = path.join(__dirname, 'system.js');
  const nativeRequire = createRequire(filename);
  const children = [], launches = [], warnings = [], errors = [];
  let exits = 0;
  const fakeSpawn = (executable, args, options) => {
    const attempt = launches.length;
    onSpawn(attempt);
    launches.push({ executable, args, ...options });
    if (throwAt.includes(attempt)) throw new Error('synthetic synchronous spawn failure');
    const child = new EventEmitter();
    child.kill = signal => typeof killResult === 'function' ? killResult(child, signal) : killResult;
    children.push(child);
    return child;
  };
  const module = { exports: {} };
  const sandbox = {
    module, exports: module.exports,
    require: name => name === 'child_process' ? { exec() {}, spawn: fakeSpawn }
      : syntheticHost && name === '../config/env.js' ? { readEnvVar:(_name, fallback = '') => fallback }
      : syntheticHost && name === 'os' ? { userInfo:()=>({uid:1000,homedir:'/synthetic-home'}), homedir:()=>'/synthetic-home' }
      : syntheticHost && name === 'fs' ? { readdirSync:()=>[] }
      : nativeRequire(name),
    process: { env: { ...extraEnv, NODE_ENV: 'production' } },
    ...(syntheticHost ? { Date: class extends Date { static now() { return 1000; } } } : {}),
    console: { log() {}, warn(...args) { warnings.push(args.map(String).join(' ')); }, error(...args) { errors.push(args.map(String).join(' ')); } }
  };
  vm.runInNewContext(readFileSync(filename, 'utf8'), sandbox, { filename });
  const kiosk = module.exports.launchChromiumKiosk(4567, 'tv', () => { exits++; onExit(); });
  return { kiosk, children, launches, warnings, errors, sourceEnv: sandbox.process.env, get exits() { return exits; } };
}

test('kiosk launches omit server credentials but retain the display environment', () => {
  const credentials = ['GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'TUMBLR_API_KEY',
    'NASA_API_KEY', 'USEAPI_TOKEN', 'DOTENV_KEY'];
  const extraEnv = { ...Object.fromEntries(credentials.map(key => [key, 'synthetic-secret'])),
    HOME: '/synthetic-home', PATH: '/synthetic-bin', DBUS_SESSION_BUS_ADDRESS: 'synthetic-bus',
    GOOGLE_API_KEY: 'synthetic-browser-setting', CUSTOM_DISPLAY_SETTING: 'preserved' };
  const f = fixture(true, () => {}, extraEnv);
  f.children[0].emit('close', 1, null); // Exercise both display fallbacks as well.
  f.children[1].emit('close', 1, null);
  assert.equal(f.launches.length, 3);
  for (const { env } of f.launches) {
    for (const key of credentials) assert.equal(key in env, false, `${key} must not be inherited`);
    for (const key of ['HOME', 'PATH', 'DBUS_SESSION_BUS_ADDRESS', 'GOOGLE_API_KEY', 'CUSTOM_DISPLAY_SETTING']) {
      assert.equal(env[key], extraEnv[key]);
    }
    assert.match(env.XDG_RUNTIME_DIR, /^\/run\/user\/\d+$/);
  }
  assert.equal(f.launches[0].env.WAYLAND_DISPLAY, 'wayland-0');
  assert.equal(f.launches[1].env.DISPLAY, ':0');
  assert.equal(f.launches[2].env.WAYLAND_DISPLAY, 'wayland-0');
  assert.equal(typeof f.launches[1].env.XAUTHORITY, 'string');
  for (const key of credentials) assert.equal(f.sourceEnv[key], 'synthetic-secret', 'server environment stays intact');
});

test('adapter returns an unsuccessful child termination to its owner', () => {
  const f = fixture(false);
  assert.equal(f.kiosk.kill('SIGTERM'), false);
});

for (const event of ['error', 'close']) {
  test(`dismissal prevents a late ${event} from spawning a fallback`, () => {
    const f = fixture();
    f.kiosk.kill('SIGTERM');
    if (event === 'error') f.children[0].emit('error', new Error('spawn failed'));
    else f.children[0].emit('close', 1, null);
    assert.equal(f.children.length, 1);
  });
}

test('an undismissed startup failure retains the fallback behavior', () => {
  const f = fixture();
  f.children[0].emit('error', new Error('spawn failed'));
  assert.equal(f.children.length, 1, 'startup error is not close');
  f.children[0].emit('close', -2, null);
  assert.equal(f.children.length, 2);
});

test('a failed dismissal also suppresses fallback and reports one eventual exit', () => {
  const f = fixture(false);
  assert.equal(f.kiosk.kill('SIGTERM'), false);
  f.children[0].emit('error', new Error('spawn failed'));
  f.children[0].emit('close', 1, null);
  assert.equal(f.children.length, 1);
  assert.equal(f.exits, 1);
});

test('actual adapter and kiosk owner honor newer manual-on after a failed stop', async () => {
  const { createKioskControlRuntime } = require('../runtime/kioskControl.js');
  const state = { screensaverActive: true }, attempts = [];
  const owner = createKioskControlRuntime({ state, getPort: () => 4567, isServerListening: () => true,
    setCpuGovernor: async () => {}, log: { log() {}, warn() {}, error() {} },
    launchChromiumKiosk: (_port, _mode, onExit) => {
      const attempt = fixture(attempts.length !== 0, onExit);
      attempts.push(attempt);
      return attempt.kiosk;
    } });
  owner.launchKioskBrowser(true);
  await new Promise(setImmediate);
  await assert.rejects(owner.killKioskBrowser(true), /termination was not confirmed/);
  owner.launchKioskBrowser(true); // Existing child still owned; newer on must survive its exit.
  attempts[0].children[0].emit('error', new Error('spawn failed'));
  attempts[0].children[0].emit('close', 1, null);
  await new Promise(setImmediate);
  assert.equal(attempts[0].children.length, 1, 'old adapter must not spawn a fallback');
  assert.equal(attempts.length, 2, 'owner launches one new kiosk for the newer intent');
  assert.equal(owner.isManualOverride(), true);
  assert.equal(owner.isBrowserRunning(), true);
  assert.equal(state.screensaverActive, true);
  const stopping = owner.killKioskBrowser(true);
  attempts[1].children[0].emit('close', null, 'SIGTERM');
  await stopping;
});


// Compose the real adapter, owner, dispatcher and idle shell around synthetic children.
async function integrated(kill, options = {}) {
  const { createKioskControlRuntime } = require('../runtime/kioskControl.js');
  const { createIdleDaemonRuntime } = require('../runtime/idleDaemon.js');
  const { createDomainDispatcher } = require('../domain/dispatch.js');
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [],
    screensaverActive: true, inactivityTimeout: 1000 };
  const adapters = [], broadcasts = [];
  let idle;
  const kiosk = createKioskControlRuntime({ state, getPort: () => 4567, isServerListening: () => true,
    setCpuGovernor: options.setCpuGovernor ?? (async () => {}), log: { log() {}, warn() {}, error() {} },
    stopTimeoutMs: options.stopTimeoutMs ?? 200,
    notifyActivity: () => idle?.notifyActivity(),
    emitStateSync: () => broadcasts.push(state.screensaverActive),
    launchChromiumKiosk: (_port, _mode, onExit) => {
      const adapter = fixture(kill, onExit); adapters.push(adapter); return adapter.kiosk;
    } });
  kiosk.launchKioskBrowser(true);
  await new Promise(setImmediate);
  idle = createIdleDaemonRuntime({ state, getRuntimeContext: kiosk.getRuntimeContext,
    log: { warn() {} }, getIdleTime: options.getIdleTime ?? (async () => 0),
    isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  const dispatcher = createDomainDispatcher({ state, collections: { A: [] },
    io: { emit: (_name, snapshot) => broadcasts.push(snapshot.screensaverActive) },
    getRuntimeContext: options.getRuntimeContext ?? kiosk.getRuntimeContext, getDisplayContext: kiosk.getRuntimeContext, onScreensaverIntent: idle.notifyActivity,
    setManualOverride: kiosk.setManualOverride, launchKioskBrowser: kiosk.launchKioskBrowser,
    killKioskBrowser: kiosk.killKioskBrowser, persistCollections() {}, persistEnvVars() {} });
  const set = active => dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active } });
  const close = index => adapters[index].children[0].emit('close', null, 'SIGTERM');
  return { state, kiosk, idle, adapters, broadcasts, set, close };
}

test('synchronous EPERM is not exit; overlapping offs retry and publish only confirmed close', async () => {
  let calls = 0;
  const h = await integrated(child => {
    if (++calls === 1) { child.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' })); return false; }
    return true;
  });
  const first = h.set(false), firstResult = first.then(() => null, error => error);
  const second = h.set(false);
  assert.match((await firstResult).message, /not confirmed/);
  assert.equal(calls, 2, 'second off retries the same still-owned child');
  assert.equal(h.adapters.length, 1); assert.equal(h.kiosk.isBrowserRunning(), true);
  assert.equal(h.state.screensaverActive, true);
  let finished = false; second.then(() => { finished = true; }); await new Promise(setImmediate);
  assert.equal(finished, false, 'successful signal is not close');
  h.close(0); await second;
  assert.equal(h.state.screensaverActive, false); assert.equal(h.kiosk.isBrowserRunning(), false);
  assert.equal(h.broadcasts.at(-1), false); assert.equal(h.adapters.length, 1);
});

test('manual on during a successful pending off waits for close before one replacement', async () => {
  const h = await integrated(() => true);
  const off = h.set(false); await h.set(true);
  assert.equal(h.adapters.length, 1); assert.equal(h.kiosk.isManualOverride(), true);
  assert.equal(h.state.screensaverActive, true);
  h.close(0); await off; await new Promise(setImmediate);
  assert.equal(h.adapters.length, 2); assert.equal(h.kiosk.isManualOverride(), true);
  assert.equal(h.state.screensaverActive, true);
  const cleanup = h.set(false); h.close(1); await cleanup;
});

test('newest off after on suppresses replacement despite an older pending off', async () => {
  let calls = 0; const h = await integrated(() => (++calls, true));
  const first = h.set(false); await h.set(true); const last = h.set(false);
  assert.equal(calls, 1, 'overlapping stop joins the outstanding signal');
  assert.equal(h.adapters.length, 1); assert.equal(h.state.screensaverActive, true);
  h.close(0); await Promise.all([first, last]); await new Promise(setImmediate);
  assert.equal(h.adapters.length, 1); assert.equal(h.state.screensaverActive, false);
  assert.equal(h.broadcasts.at(-1), false);
});

test('close timeout retains ownership; later on cannot duplicate and off can retry', async () => {
  let calls = 0; const h = await integrated(() => (++calls, true), { stopTimeoutMs: 20 });
  await assert.rejects(h.set(false), /close timed out/);
  assert.equal(h.state.screensaverActive, true); assert.equal(h.kiosk.isBrowserRunning(), true);
  await h.set(true); assert.equal(h.adapters.length, 1);
  const retry = h.set(false); assert.equal(calls, 2); h.close(0); await retry;
  assert.equal(h.state.screensaverActive, false); assert.equal(h.adapters.length, 1);
});

test('idle observation captured before pending off cannot override a newer on', async () => {
  let finish; const blocked = new Promise(resolve => { finish = resolve; });
  const h = await integrated(() => true, { getIdleTime: () => blocked });
  const poll = h.idle.tick(), off = h.set(false); await h.set(true);
  finish(0); assert.equal(await poll, null); h.close(0); await off; await new Promise(setImmediate);
  assert.equal(h.adapters.length, 2); assert.equal(h.state.screensaverActive, true);
  const cleanup = h.set(false); h.close(1); await cleanup;
});

test('a late close after timeout respects a newer on without a duplicate child', async () => {
  const h = await integrated(() => true, { stopTimeoutMs: 20 });
  await assert.rejects(h.set(false), /close timed out/);
  await h.set(true);
  assert.equal(h.adapters.length, 1);
  h.close(0); await new Promise(setImmediate);
  assert.equal(h.adapters.length, 2); assert.equal(h.state.screensaverActive, true);
  const cleanup = h.set(false); h.close(1); await cleanup;
});

test('an automatic stop awaiting close cannot overwrite a later manual on', async () => {
  const h = await integrated(() => true);
  h.kiosk.setManualOverride(false); // Existing kiosk is automatic, not manual.
  const poll = h.idle.tick(); await new Promise(setImmediate);
  assert.equal(h.state.screensaverActive, true);
  await h.set(true); assert.equal(h.adapters.length, 1);
  h.close(0); assert.equal(await poll, null); await new Promise(setImmediate);
  assert.equal(h.adapters.length, 2); assert.equal(h.state.screensaverActive, true);
  const cleanup = h.set(false); h.close(1); await cleanup;
});

test('an asynchronous signal error without close times out without dropping the child', async () => {
  let calls = 0;
  const h = await integrated(child => {
    if (++calls === 1) queueMicrotask(() => child.emit('error', new Error('signal failed')));
    return true;
  }, { stopTimeoutMs: 20 });
  await assert.rejects(h.set(false), /close timed out/);
  assert.equal(h.adapters.length, 1); assert.equal(h.kiosk.isBrowserRunning(), true);
  const retry = h.set(false); h.close(0); await retry;
  assert.equal(calls, 2); assert.equal(h.state.screensaverActive, false);
});


test('real dispatcher still stops owned adapter when unrelated runtime context throws', async () => {
  let reads = 0;
  const h = await integrated(() => true, { getRuntimeContext: () => { reads++; throw new Error('fixture cache unavailable'); } });
  const originalFeed = [{ url: 'fixture', title: 'keep exact raw field', privateFixture: { id: 1 } }];
  h.state.photosList = originalFeed;
  const stop = h.set(false);
  assert.equal(h.adapters.length, 1);
  assert.equal(h.kiosk.isBrowserRunning(), true);
  h.close(0);
  await stop;
  assert.equal(h.state.screensaverActive, false);
  assert.equal(h.state.photosList, originalFeed, 'manual display must not rebuild the feed');
  assert.equal(reads, 0, 'unrelated external collection context is not needed');
});


test('unavailable context cannot turn an unconfirmed adapter stop into success or damage the feed', async () => {
  const h = await integrated(() => false, { getRuntimeContext: () => { throw new Error('fixture cache unavailable'); } });
  const originalFeed = [{ url: 'fixture', retained: { value: 1 } }]; h.state.photosList = originalFeed;
  await assert.rejects(h.set(false), /termination was not confirmed/);
  assert.equal(h.state.screensaverActive, true); assert.equal(h.kiosk.isBrowserRunning(), true);
  assert.equal(h.state.photosList, originalFeed);
  h.close(0);
  assert.equal(h.state.screensaverActive, false);
});

test('unavailable context cannot let a pending off overtake a newer on', async () => {
  const h = await integrated(() => true, { getRuntimeContext: () => { throw new Error('fixture cache unavailable'); } });
  const originalFeed = [{ url: 'fixture', retained: { value: 1 } }]; h.state.photosList = originalFeed;
  const off = h.set(false); await h.set(true); h.close(0); await off; await new Promise(setImmediate);
  assert.equal(h.adapters.length, 2); assert.equal(h.kiosk.isManualOverride(), true);
  assert.equal(h.state.screensaverActive, true); assert.equal(h.state.photosList, originalFeed);
  const cleanup = h.set(false); h.close(1); await cleanup;
});


test('held CPU operation never gates actual adapter launches or latest display intent', async () => {
  let finish; const held = new Promise(resolve => { finish = resolve; }), calls = [];
  const h = await integrated(() => true, { setCpuGovernor: profile => { calls.push(profile); return calls.length === 1 ? held : Promise.resolve(); } });
  try {
    assert.equal(h.adapters.length, 1, 'the first child must launch even with a held policy');
    const off = h.set(false); h.close(0); await off;
    await h.set(true); await new Promise(setImmediate);
    assert.equal(h.adapters.length, 2, 'a later child must launch behind the held policy');
    assert.equal(h.kiosk.isBrowserRunning(), true);
    assert.deepEqual(calls, ['performance'], 'a later OS write must not overtake the held one');
    finish(); await new Promise(setImmediate);
    assert.deepEqual(calls, ['performance', 'performance'], 'superseded restore must not be applied');
    const cleanup = h.set(false); h.close(1); await cleanup;
  } finally { finish(); }
});

test('failed off followed by on keeps performance for the still-owned actual adapter', async () => {
  const calls = [];
  const h = await integrated(() => false, { setCpuGovernor: async profile => { calls.push(profile); } });
  await assert.rejects(h.set(false), /not confirmed/);
  await h.set(true); await new Promise(setImmediate);
  assert.equal(h.adapters.length, 1);
  assert.equal(h.kiosk.isBrowserRunning(), true); assert.equal(h.kiosk.isManualOverride(), true);
  assert.deepEqual(calls, ['performance'], 'no restore until the owned child actually closes');
  h.close(0); await new Promise(setImmediate);
  assert.equal(h.adapters.length, 2);
  assert.deepEqual(calls, ['performance', 'performance'], 'replacement supersedes the pending restore');
  // Closing the replacement is sufficient for this synthetic fixture.
  h.close(1); await new Promise(setImmediate);
});


test('a held restoration never gates a newer actual adapter launch', async () => {
  let release; const held = new Promise(resolve => { release = resolve; }), calls = [];
  const h = await integrated(() => true, { setCpuGovernor: profile => { calls.push(profile); return profile === 'schedutil' ? held : Promise.resolve(); } });
  try {
    const off = h.set(false); h.close(0); await off; await new Promise(setImmediate);
    assert.deepEqual(calls, ['performance', 'schedutil']);
    await h.set(true); await new Promise(setImmediate);
    assert.equal(h.adapters.length, 2);
    assert.equal(h.kiosk.isBrowserRunning(), true);
    assert.deepEqual(calls, ['performance', 'schedutil'], 'new policy cannot race the held OS write');
    release(); await new Promise(setImmediate);
    assert.deepEqual(calls, ['performance', 'schedutil', 'performance']);
    const cleanup = h.set(false); h.close(1); await cleanup;
  } finally { release(); }
});

test('a synchronous later fallback failure tries the next adapter', () => {
  const f = fixture(true, () => {}, {}, { throwAt:[1], syntheticHost:true });
  assert.doesNotThrow(() => f.children[0].emit('close', 1, null));
  assert.equal(f.launches.length, 3);
  assert.deepEqual(f.launches.map(({ executable }) => executable), ['chromium-browser', 'chromium-browser', 'chromium'],
    'fallback order and executables must remain exact');
  assert.equal(f.launches[2].env.WAYLAND_DISPLAY, 'wayland-0');
  assert.equal(f.children.length, 2);
  assert.equal(f.launches[1].env.XAUTHORITY, '/synthetic-home/.Xauthority');
  assert.equal(f.exits, 0);
  f.children[1].emit('close', 0, null);
  assert.equal(f.exits, 1);
});

test('exhausted synchronous later fallback failures release the actual kiosk owner once', async () => {
  const { createKioskControlRuntime } = require('../runtime/kioskControl.js');
  const state = { screensaverActive:true }; let adapter;
  const owner = createKioskControlRuntime({ state, getPort:()=>4567, isServerListening:()=>true, now:()=>1000,
    setCpuGovernor:async()=>{}, log:{ log(){}, warn(){}, error(){} },
    launchChromiumKiosk:(_port,_mode,onExit)=>{
      adapter = fixture(true, onExit, {}, { throwAt:[1, 2], syntheticHost:true }); return adapter.kiosk;
    } });
  assert.equal(owner.launchKioskBrowser(), true);
  await new Promise(setImmediate);
  assert.doesNotThrow(() => adapter.children[0].emit('close', 1, null));
  await new Promise(setImmediate);
  assert.equal(adapter.launches.length, 3);
  const finalWarning = adapter.warnings.find(line => line.includes('Wayland fallback (chromium)') && line.includes('failed to spawn'));
  assert.ok(finalWarning);
  assert.doesNotMatch(finalWarning, /trying the next fallback/, 'the final failure must not promise another fallback');
  assert.equal(adapter.errors.filter(line => line.includes('All Chromium kiosk launch attempts failed.')).length, 1,
    'exhaustion must be logged once');
  assert.equal(adapter.exits, 1);
  assert.equal(owner.isBrowserRunning(), false);
  assert.equal(state.screensaverActive, false);
});

test('an initial synchronous spawn throw is caught by the kiosk owner', async () => {
  const { createKioskControlRuntime } = require('../runtime/kioskControl.js');
  const state = { screensaverActive:true }; let callbacks = 0, spawnAttempts = 0;
  const owner = createKioskControlRuntime({ state, getPort:()=>4567, isServerListening:()=>true, now:()=>1000,
    setCpuGovernor:async()=>{}, log:{ log(){}, warn(){}, error(){} },
    launchChromiumKiosk:(_port,_mode,onExit)=>{
      const adapter = fixture(true, ()=>{callbacks++;onExit();}, {}, { throwAt:[0], syntheticHost:true, onSpawn:()=>{spawnAttempts++;} });
      return adapter.kiosk;
    } });
  assert.equal(owner.launchKioskBrowser(), true);
  await new Promise(setImmediate);
  assert.equal(callbacks, 0, 'no callback occurs before a proxy can be returned');
  assert.equal(spawnAttempts, 1, 'the initial spawn was actually attempted');
  assert.equal(owner.isBrowserRunning(), false);
  assert.equal(state.screensaverActive, false);
});

test('dismissal still prevents a later fallback even when it would throw', () => {
  const f = fixture(true, () => {}, {}, { throwAt:[1], syntheticHost:true });
  assert.equal(f.kiosk.kill('SIGTERM'), true);
  assert.doesNotThrow(() => f.children[0].emit('close', 1, null));
  assert.equal(f.launches.length, 1);
  assert.equal(f.exits, 1);
});
