// Owned runtime teardown: injected effects only, no real desktop or source calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEcowittRuntime } = require('../services/ecowitt.js');
const { createIdleDaemonRuntime } = require('./idleDaemon.js');
const { createPoolScheduleRuntime } = require('./poolSchedule.js');
const { createKioskControlRuntime } = require('./kioskControl.js');

const quiet = { log() {}, warn() {}, error() {} };
const flush = () => new Promise(setImmediate);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const clock = () => {
  const callbacks = [], cleared = new Set();
  return { callbacks, cleared, set: fn => callbacks.push(fn) - 1, clear: id => cleared.add(id) };
};
const settings = { enabled: true, baseUrl: 'http://sensor.example.test', timeoutMs: 5000, pollIntervalMs: 10000 };

test('sensor stop aborts in-flight timeout/fetch, suppresses stale readings and handles timer id zero', async () => {
  const timers = clock(), signals = [], readings = [];
  const runtime = createEcowittRuntime({
    settings, log: quiet, onReading: value => readings.push(value),
    setIntervalImpl: timers.set, clearIntervalImpl: timers.clear,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signals.push(signal); signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })
  });
  runtime.start(); runtime.start();
  assert.equal(timers.callbacks.length, 1);
  const pending = runtime.readEnvironment();
  runtime.stop();
  await pending;
  assert.equal(signals[0].aborted, true);
  assert.equal(timers.cleared.has(0), true);
  assert.deepEqual(readings, []);
  timers.callbacks[0]();
  assert.equal(signals.length, 1, 'queued stopped poll must not start another fetch');
  runtime.stop();
});

test('a source ignoring abort cannot publish a late successful reading after stop', async () => {
  const pending = deferred(), readings = [];
  const runtime = createEcowittRuntime({ settings, log: quiet, onReading: value => readings.push(value),
    fetchImpl: () => pending.promise });
  const read = runtime.readEnvironment();
  runtime.stop();
  pending.resolve({ ok: true, json: async () => ({}) });
  await read;
  assert.deepEqual(readings, []);
});

test('same-source setting updates retain in-flight reads while public stop aborts them', async () => {
  const timers = clock(), pending = deferred(), readings = [];
  let signal;
  const runtime = createEcowittRuntime({ settings, log: quiet,
    setIntervalImpl: timers.set, clearIntervalImpl: timers.clear,
    onReading: value => readings.push(value),
    fetchImpl: (_url, options) => { signal = options.signal; return pending.promise; } });
  runtime.start();
  const read = runtime.readEnvironment();
  assert.equal(runtime.updateSettings({ ...settings, units: { temperature: 'F' } }).valid, true);
  assert.equal(signal.aborted, false);
  pending.resolve({ ok: true, json: async () => ({}) });
  await read;
  assert.equal(readings.length, 1);
  runtime.stop();
});

test('sensor teardown still aborts requests if interval cleanup throws and can retry', async () => {
  const timers = clock(), pending = deferred(); let clears = 0, signal;
  const runtime = createEcowittRuntime({ settings, log: quiet, setIntervalImpl: timers.set,
    clearIntervalImpl: id => { if (++clears === 1) throw new Error('clear failed'); timers.clear(id); },
    fetchImpl: (_url, options) => { signal = options.signal; return pending.promise; } });
  runtime.start(); const read = runtime.readEnvironment();
  assert.throws(() => runtime.stop(), /clear failed/);
  assert.equal(signal.aborted, true);
  runtime.stop();
  pending.resolve({ ok: true, json: async () => ({}) }); await read;
  assert.equal(timers.cleared.has(0), true);
});

test('stopping an idle tick prevents later adapter calls, kiosk launch and state emission', async () => {
  const timers = clock(), blocked = deferred(), calls = [];
  const runtime = createIdleDaemonRuntime({
    state: { inactivityTimeout: 0, screensaverActive: false },
    getRuntimeContext: () => ({ manualOverride: true }), log: quiet,
    setIntervalImpl: timers.set, clearIntervalImpl: timers.clear,
    getIdleTime: () => { calls.push('idle'); return blocked.promise; },
    isAudioPlaying: async () => { calls.push('audio'); return false; },
    isSessionInhibited: async () => { calls.push('inhibited'); return false; },
    launchKioskBrowser: () => calls.push('launch'), broadcastStateSync: () => calls.push('emit')
  });
  runtime.start(); timers.callbacks[0](); runtime.stop();
  blocked.resolve(10000); await flush(); timers.callbacks[0](); await flush();
  assert.deepEqual(calls, ['idle']);
  assert.equal(timers.cleared.has(0), true);
});

test('stopped pool schedule callbacks cannot start another evaluation', async () => {
  const timers = clock(); let evaluations = 0;
  const runtime = createPoolScheduleRuntime({ state: { currentCategory: 'A', poolPolicies: {} },
    collections: { A: [] }, setIntervalImpl: timers.set, clearIntervalImpl: timers.clear,
    getNow: () => { evaluations++; return new Date('2026-01-01T12:00:00Z'); }, log: quiet });
  runtime.start(); await flush(); runtime.stop(); timers.callbacks[0](); await flush();
  assert.equal(evaluations, 1);
  assert.equal(timers.cleared.has(0), true);
});

test('stopped deferred kiosk callbacks and blocked governor work cannot launch later', async () => {
  const timers = clock(), governor = deferred(); let listening = false, launches = 0;
  const runtime = createKioskControlRuntime({ state: {}, log: quiet, getPort: () => 0,
    isServerListening: () => listening, setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear,
    setCpuGovernor: profile => profile === 'performance' ? governor.promise : Promise.resolve(),
    launchChromiumKiosk: () => { launches++; return { kill() {} }; } });
  assert.equal(runtime.launchKioskBrowser(true), false);
  runtime.killKioskBrowser(true); listening = true; timers.callbacks[0]();
  assert.equal(launches, 0);
  runtime.launchKioskBrowser(true); runtime.killKioskBrowser(true);
  governor.resolve(); await flush();
  assert.equal(launches, 0);
  assert.equal(runtime.isBrowserRunning(), false);
});

for (const failure of ['throw', 'reject']) {
  test(`CPU restore ${failure} cannot block owned kiosk teardown`, async () => {
    let kills = 0; const warnings = [];
    const runtime = createKioskControlRuntime({ state: {}, getPort: () => 0,
      isServerListening: () => true, log: { ...quiet, warn: (...args) => warnings.push(args) },
      setCpuGovernor: profile => {
        if (profile === 'performance') return Promise.resolve();
        if (failure === 'throw') throw new Error('policy unavailable');
        return Promise.reject(new Error('policy unavailable'));
      }, launchChromiumKiosk: (_p, _m, onExit) => ({ kill: signal => { assert.equal(signal, 'SIGTERM'); kills++; onExit(); return true; } }) });
    runtime.launchKioskBrowser(); await flush();
    assert.equal(await runtime.killKioskBrowser(true), true); await flush();
    assert.equal(kills, 1); assert.equal(warnings.length, 1);
    assert.equal(runtime.killKioskBrowser(), false);
  });
}

test('failed kiosk kill retains its handle for retry, and old exits cannot clear a new child', async () => {
  let kills = 0; const exits = [];
  const runtime = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_port, _mode, onExit) => {
      exits.push(onExit); return { kill() { if (++kills === 1) throw new Error('kill failed'); onExit(); return true; } };
    } });
  runtime.launchKioskBrowser(); await flush();
  await assert.rejects(runtime.killKioskBrowser(), /kill failed/);
  assert.equal(runtime.launchKioskBrowser(), false, 'do not overwrite a still-owned handle');
  assert.equal(await runtime.killKioskBrowser(), true);
  runtime.launchKioskBrowser(); await flush();
  exits[0](); assert.equal(runtime.isBrowserRunning(), true);
  runtime.killKioskBrowser(); assert.equal(runtime.isBrowserRunning(), false);
});

test('a non-Error CPU rejection is contained without losing owned teardown', async () => {
  let kills = 0; const warnings = [];
  const runtime = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true,
    log: { ...quiet, warn: (...args) => warnings.push(args) },
    setCpuGovernor: profile => profile === 'performance' ? Promise.resolve() : Promise.reject(null),
    launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { kills++; onExit(); return true; } }) });
  runtime.launchKioskBrowser(); await flush(); runtime.killKioskBrowser(); await flush();
  assert.equal(kills, 1); assert.equal(warnings[0][1], 'null');
});

// Real kernel flock and private temp paths, no application data or display.
test('process-lifetime writer fence excludes other owners and releases on SIGKILL', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawn, spawnSync } = require('node:child_process');
  const { once } = require('node:events');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-owner-'));
  const lock = path.join(directory, 'owner.lock'), modulePath = path.join(__dirname, 'writerOwnership.js');
  const script = `const fs=require('node:fs');
    try { require(process.argv[1]).acquireWriterOwnership(process.argv[2]); }
    catch(e) { console.error(e.message); process.exit(7); }
    const fd=fs.openSync(process.argv[2],'r'); fs.closeSync(fd);
    console.log('locked'); process.stdin.resume();`;
  const start = () => spawn(process.execPath, ['-e', script, modulePath, lock], { stdio: ['pipe', 'pipe', 'pipe'] });
  let owner = start();
  t.after(async () => {
    if (owner && owner.exitCode === null && owner.signalCode === null) { owner.kill('SIGKILL'); await once(owner, 'exit'); }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.match((await once(owner.stdout, 'data'))[0].toString(), /locked/);
  const contender = spawnSync(process.execPath, ['-e', script, modulePath, lock], { encoding: 'utf8', timeout: 5000 });
  assert.equal(contender.status, 7);
  assert.match(contender.stderr, /unavailable/);
  const backup = spawnSync('/usr/bin/flock', ['--nonblock', lock, 'true'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(backup.status, 1, 'independent backup cannot enter while owner lives');
  owner.kill('SIGKILL'); await once(owner, 'exit'); owner = null;
  assert.equal(spawnSync('/usr/bin/flock', ['--nonblock', lock, 'true'], { timeout: 5000 }).status, 0);
  owner = start(); assert.match((await once(owner.stdout, 'data'))[0].toString(), /locked/);
});

test('writer fence refuses unsafe directories, permissions, relative paths and symlinks', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { acquireWriterOwnership } = require('./writerOwnership.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-owner-invalid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'owner.lock');
  assert.throws(() => acquireWriterOwnership('relative'), /absolute/);
  fs.chmodSync(dir, 0o777);
  assert.throws(() => acquireWriterOwnership(lock), /directory/);
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(lock, '', { mode: 0o644 }); fs.chmodSync(lock, 0o644);
  assert.throws(() => acquireWriterOwnership(lock), /private/);
  fs.chmodSync(lock, 0o600); fs.linkSync(lock, path.join(dir, 'second-name'));
  assert.throws(() => acquireWriterOwnership(lock), /singly linked/);
  fs.unlinkSync(path.join(dir, 'second-name')); fs.unlinkSync(lock); fs.symlinkSync('/dev/null', lock);
  assert.throws(() => acquireWriterOwnership(lock));
});

test('server entrypoint reads the project environment, not the caller working directory', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-entry-env-'));
  const project = path.join(root, 'project'), foreign = path.join(root, 'foreign');
  fs.mkdirSync(path.join(project, 'server/config'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(foreign, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const canonical = path.join(project, 'owner.lock'), other = path.join(foreign, 'owner.lock');
  const inherited = path.join(project, 'inherited.lock');
  fs.writeFileSync(path.join(project, '.env'), `LUMINA_WRITER_LOCK_FILE=${canonical}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(foreign, '.env'), `LUMINA_WRITER_LOCK_FILE=${other}\n`, { mode: 0o600 });
  fs.copyFileSync(path.join(__dirname, '../../server.js'), path.join(project, 'server.js'));
  const dotenv = require.resolve('dotenv'), owner = path.join(__dirname, 'writerOwnership.js');
  fs.copyFileSync(path.join(__dirname, '../config/env.js'), path.join(project, 'server/config/env.js'));
  // The actual entrypoint, environment loader and lock owner run; the app is a disposable shim.
  fs.writeFileSync(path.join(project, 'server/app.js'), `
    module.exports = { createApplication() {
      require('./config/env.js');
      require(${JSON.stringify(owner)}).acquireWriterOwnership(process.env.LUMINA_WRITER_LOCK_FILE);
      return { server: new (require('node:events').EventEmitter)(),
        startServer() { console.log('LOCK=' + process.env.LUMINA_WRITER_LOCK_FILE); },
        stopServer() { return Promise.resolve(); } };
    } };
  `);
  const nodePath = path.dirname(path.dirname(path.dirname(dotenv)));
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, args, {
    cwd: foreign, env: { PATH: process.env.PATH, NODE_PATH: nodePath, ...extraEnv }, encoding: 'utf8', timeout: 10000
  });
  const imported = run(['-e', `require(${JSON.stringify(path.join(project, 'server.js'))}); console.log('IMPORT_ONLY');`]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), 'IMPORT_ONLY', 'import does not start the disposable app');
  assert.equal(fs.existsSync(canonical), false, 'import does not acquire the project lock');
  assert.equal(fs.existsSync(other), false, 'import does not acquire the caller-directory lock');
  const args = [path.join(project, 'server.js')];
  const result = run(args);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`LOCK=${canonical}\n`), 'project lock wins over unrelated cwd dotenv');
  const overridden = run(args, { LUMINA_WRITER_LOCK_FILE: inherited });
  assert.equal(overridden.status, 0, overridden.stderr);
  assert.ok(overridden.stdout.includes(`LOCK=${inherited}\n`), 'explicit inherited environment wins in this loader fixture');
});

test('graphical launcher propagates a shared dotenv fence across separate wrapper locks', { timeout: 20000 }, async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawn } = require('node:child_process'), { once } = require('node:events');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-launch-owner-'));
  const bin = path.join(directory, 'bin'), runtimeA = path.join(directory, 'runtime-a'), runtimeB = path.join(directory, 'runtime-b');
  [bin, runtimeA, runtimeB].forEach(dir => fs.mkdirSync(dir, { mode: 0o700 }));
  let first, second, third;
  t.after(async () => {
    for (const child of [first, second, third]) {
      if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const launcher = path.join(directory, 'launch.sh'), lock = path.join(directory, 'writer.lock');
  fs.copyFileSync(path.join(__dirname, '../../launch.sh'), launcher);
  fs.writeFileSync(path.join(directory, '.nvmrc'), process.version.slice(1) + '\n');
  fs.writeFileSync(path.join(directory, '.env'), `LUMINA_WRITER_LOCK_FILE=${lock}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(bin, 'ss'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const owner = path.join(__dirname, 'writerOwnership.js'), dotenv = require.resolve('dotenv');
  // Only the launcher is real here; this server never loads real app/user state.
  fs.writeFileSync(path.join(directory, 'server.js'), `
    require(${JSON.stringify(dotenv)}).config({ quiet: true });
    try { require(${JSON.stringify(owner)}).acquireWriterOwnership(process.env.LUMINA_WRITER_LOCK_FILE); }
    catch (e) { process.exit(e.message === 'Writer ownership unavailable.' ? 73 : 74); }
    require('node:fs').writeSync(3, 'ready\\n'); process.stdin.resume();
  `);
  const start = runtime => spawn('/bin/bash', [launcher], { cwd: directory,
    env: { HOME: directory, PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: runtime, NODE_BIN: process.execPath },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  first = start(runtimeA);
  assert.match((await once(first.stdio[3], 'data'))[0].toString(), /ready/);
  second = start(runtimeB);
  const [secondCode] = await once(second, 'exit'); assert.equal(secondCode, 73);
  assert.ok(fs.existsSync(path.join(runtimeA, 'lumina-launch.lock')));
  assert.ok(fs.existsSync(path.join(runtimeB, 'lumina-launch.lock')), 'distinct wrapper lock did not cause the refusal');
  first.stdin.end(); const [firstCode] = await once(first, 'exit'); assert.equal(firstCode, 0); first = null;
  third = start(runtimeB); assert.match((await once(third.stdio[3], 'data'))[0].toString(), /ready/);
  third.stdin.end(); const [thirdCode] = await once(third, 'exit'); assert.equal(thirdCode, 0); third = null;
});

for (const newerManualState of [false, true]) {
  test(`new manual ${newerManualState ? 'activation' : 'dismissal'} defeats an older idle observation`, async () => {
    const blocked = deferred(), emitted = [];
    const state = { inactivityTimeout: 1000, screensaverActive: !newerManualState };
    let idle;
    const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
      isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
      setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { onExit(); return true; } }) });
    if (!newerManualState) { kiosk.launchKioskBrowser(true); await flush(); }
    idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
      getIdleTime: () => blocked.promise, isAudioPlaying: async () => false,
      isSessionInhibited: async () => false, launchKioskBrowser: kiosk.launchKioskBrowser,
      killKioskBrowser: kiosk.killKioskBrowser, broadcastStateSync: () => emitted.push(state.screensaverActive) });
    const pending = idle.tick();
    // Mirrors the dispatcher: update the manual override and run the owned effect.
    kiosk.setManualOverride(newerManualState);
    state.screensaverActive = newerManualState;
    (newerManualState ? kiosk.launchKioskBrowser : kiosk.killKioskBrowser)();
    blocked.resolve(0);
    assert.equal(await pending, null, 'stale idle observation must be discarded');
    assert.equal(state.screensaverActive, newerManualState);
    assert.equal(kiosk.isManualOverride(), newerManualState);
    assert.equal(kiosk.isBrowserRunning(), newerManualState);
    assert.deepEqual(emitted, []);
    kiosk.killKioskBrowser(true);
  });
}

test('an off/on cycle invalidates overlapping idle observations even when runtime flags match again', async () => {
  const blocked = deferred(), emitted = [];
  const state = { inactivityTimeout: 1000, screensaverActive: true };
  let idle, reads = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { onExit(); return true; } }) });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: () => ++reads <= 2 ? blocked.promise : Promise.resolve(0),
    isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser,
    broadcastStateSync: () => emitted.push(state.screensaverActive) });
  const first = idle.tick(), second = idle.tick();
  state.screensaverActive = false; kiosk.killKioskBrowser(true);
  state.screensaverActive = true; kiosk.launchKioskBrowser(true);
  blocked.resolve(0);
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(state.screensaverActive, true);
  assert.equal(kiosk.isManualOverride(), true);
  assert.deepEqual(emitted, []);
  const fresh = await idle.tick();
  assert.equal(fresh.nextState.screensaverActive, true);
  assert.equal(fresh.activitySuppressed, false);
  kiosk.killKioskBrowser(true);
});

for (const stage of ['audio', 'inhibition']) {
  test(`manual activation invalidates a poll delayed at ${stage}`, async () => {
    const entered = deferred(), blocked = deferred(), emitted = [];
    const state = { inactivityTimeout: 1000, screensaverActive: false };
    let context = { browserRunning: false, manualOverride: false, launchBlocked: false };
    const pause = () => { entered.resolve(); return blocked.promise; };
    const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => context,
      getIdleTime: async () => 2000, isAudioPlaying: stage === 'audio' ? pause : async () => false,
      isSessionInhibited: stage === 'inhibition' ? pause : async () => false,
      launchKioskBrowser: () => assert.fail('stale poll launched kiosk'),
      killKioskBrowser: () => assert.fail('stale poll killed kiosk'),
      broadcastStateSync: () => emitted.push(state.screensaverActive) });
    const pending = idle.tick(); await entered.promise;
    context = { ...context, browserRunning: true, manualOverride: true };
    state.screensaverActive = true; blocked.resolve(false);
    assert.equal(await pending, null);
    assert.equal(state.screensaverActive, true);
    assert.deepEqual(emitted, []);
  });
}

test('actual screensaver dispatcher off wins over an in-flight idle observation', async () => {
  const { createDomainDispatcher } = require('../domain/dispatch.js');
  const blocked = deferred(), emitted = [];
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [],
    screensaverActive: true, inactivityTimeout: 1000 };
  let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { onExit(); return true; } }) });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: () => blocked.promise, isAudioPlaying: async () => false,
    isSessionInhibited: async () => false, launchKioskBrowser: kiosk.launchKioskBrowser,
    killKioskBrowser: kiosk.killKioskBrowser, broadcastStateSync: () => emitted.push('idle') });
  const dispatcher = createDomainDispatcher({ state, collections: { A: [] },
    io: { emit: () => emitted.push('command') }, getRuntimeContext: kiosk.getRuntimeContext,
    setManualOverride: kiosk.setManualOverride, launchKioskBrowser: kiosk.launchKioskBrowser,
    killKioskBrowser: kiosk.killKioskBrowser, persistCollections() {}, persistEnvVars() {} });
  const pending = idle.tick();
  const result = await dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } });
  assert.ok(result, 'manual command was accepted');
  const eventsAfterCommand = [...emitted];
  blocked.resolve(0);
  assert.equal(await pending, null);
  assert.equal(state.screensaverActive, false);
  assert.equal(kiosk.isManualOverride(), false);
  assert.equal(kiosk.isBrowserRunning(), false);
  assert.deepEqual(emitted, eventsAfterCommand, 'no stale idle broadcast after the command');
});

test('manual off cannot be overtaken between dispatcher state apply and kiosk effect', async () => {
  const { createDomainDispatcher } = require('../domain/dispatch.js');
  const blocked = deferred(), entered = deferred();
  const state = { currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
    searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [],
    screensaverActive: true, inactivityTimeout: 1000 };
  let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { onExit(); return true; } }) });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: () => { entered.resolve(); return blocked.promise; },
    isSessionInhibited: async () => false, launchKioskBrowser: kiosk.launchKioskBrowser,
    killKioskBrowser: kiosk.killKioskBrowser });
  const dispatcher = createDomainDispatcher({ state, collections: { A: [] }, io: { emit() {} },
    getRuntimeContext: kiosk.getRuntimeContext, setManualOverride: kiosk.setManualOverride,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser,
    persistCollections() {}, persistEnvVars() {} });
  const pending = idle.tick(); await entered.promise;
  blocked.resolve(false);
  const command = dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } });
  await Promise.all([pending, command]);
  assert.equal(kiosk.isManualOverride(), false);
  assert.equal(kiosk.isBrowserRunning(), false);
  assert.equal(state.screensaverActive, false, 'newer off remains authoritative after both effects');
});

test('normal idle polling still launches, dismisses on activity, and can launch again', async () => {
  const state = { inactivityTimeout: 1000, screensaverActive: false };
  let idle, idleMs = 2000, launches = 0, kills = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => { launches++; return { kill() { kills++; onExit(); return true; } }; } });
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => idleMs, isAudioPlaying: async () => false,
    isSessionInhibited: async () => false, launchKioskBrowser: kiosk.launchKioskBrowser,
    killKioskBrowser: kiosk.killKioskBrowser });
  assert.equal((await idle.tick()).action, null);
  assert.equal((await idle.tick()).action, null);
  assert.equal((await idle.tick()).action, 'launch'); await flush();
  assert.equal(launches, 1); assert.equal(state.screensaverActive, true);
  idleMs = 0;
  assert.equal((await idle.tick()).action, 'kill');
  assert.equal(kills, 1); assert.equal(state.screensaverActive, false);
  await idle.tick(); idleMs = 2000;
  await idle.tick(); await idle.tick();
  assert.equal((await idle.tick()).action, 'launch'); await flush();
  assert.equal(launches, 2); assert.equal(state.screensaverActive, true);
  kiosk.killKioskBrowser(true);
});

const displayDispatcher = (state, kiosk, idle) => require('../domain/dispatch.js').createDomainDispatcher({
  state, collections: { A: [] }, io: { emit() {} }, getRuntimeContext: kiosk.getRuntimeContext,
  onScreensaverIntent: idle.notifyActivity, setManualOverride: kiosk.setManualOverride, launchKioskBrowser: kiosk.launchKioskBrowser,
  killKioskBrowser: kiosk.killKioskBrowser, persistCollections() {}, persistEnvVars() {}
});
const displayFixture = () => ({ currentCategory: 'A', photosList: [], widgets: {}, poolPolicies: {},
  searchKeywords: { A: [] }, feedConfigs: {}, excludedKeywords: [], screensaverActive: false, inactivityTimeout: 1000 });

for (const failure of ['launch throw', 'child exit']) {
  test(`automatic kiosk ${failure} reports inactive after unexpected failure`, async () => {
    const state = displayFixture(), events = []; let kiosk, onExit, attempts = 0, probeFails = false;
    kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0, isServerListening: () => true,
      setCpuGovernor: async () => {}, emitStateSync: () => events.push(['kiosk', state.screensaverActive, kiosk.isBrowserRunning()]),
      launchChromiumKiosk: (_port, _mode, exit) => {
        attempts++; if (failure === 'launch throw' && attempts === 1) throw new Error('synthetic launch failure');
        onExit = exit; return { kill() { exit(); return true; } };
      } });
    const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
      getIdleTime: async () => { if (probeFails) throw new Error('synthetic idle probe failure'); return 2000; },
      isAudioPlaying: async () => false, isSessionInhibited: async () => false,
      launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser,
      broadcastStateSync: () => events.push(['idle', state.screensaverActive, kiosk.isBrowserRunning()]) });
    await idle.tick(); await idle.tick(); await idle.tick(); await flush();
    if (failure === 'child exit') { assert.equal(state.screensaverActive, true); onExit(); await flush(); }
    assert.equal(kiosk.isBrowserRunning(), false);
    assert.equal(kiosk.isManualOverride(), false);
    assert.equal(state.screensaverActive, false, 'a failed automatic kiosk must not remain visibly active');
    assert.deepEqual(events, [['idle', true, true], ['kiosk', false, false]]);
    probeFails = true; assert.equal(await idle.tick(), null);
    assert.equal(state.screensaverActive, false, 'a later failed observation cannot leave the old active state');
    assert.equal(attempts, 1, 'failure handling does not replay a launch');
    probeFails = false;
    assert.equal((await idle.tick()).action, 'launch', 'the existing idle policy may try again'); await flush();
    assert.equal(attempts, 2); assert.equal(state.screensaverActive, true); assert.equal(kiosk.isBrowserRunning(), true);
    await kiosk.killKioskBrowser(true);
  });
}

test('manual kiosk launch failure still clears the active flag and override', async () => {
  const state = displayFixture(), events = []; let kiosk, attempts = 0;
  kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0, isServerListening: () => true,
    setCpuGovernor: async () => {}, emitStateSync: () => events.push(state.screensaverActive),
    launchChromiumKiosk: () => { attempts++; throw new Error('synthetic launch failure'); } });
  const dispatcher = displayDispatcher(state, kiosk, { notifyActivity() {} });
  await dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } });
  await flush();
  assert.equal(state.screensaverActive, false); assert.equal(kiosk.isBrowserRunning(), false);
  assert.equal(kiosk.isManualOverride(), false); assert.deepEqual(events, [false]); assert.equal(attempts, 1);
});

test('an explicit off while already inactive cancels a pending idle launch', async () => {
  const blocked = deferred(), state = displayFixture(); let idle, reads = 0, launches = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: () => { launches++; return { kill() {} }; } });
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: () => ++reads <= 2 ? Promise.resolve(2000) : blocked.promise,
    isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  await idle.tick(); await idle.tick(); const pending = idle.tick();
  await displayDispatcher(state, kiosk, idle).dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } });
  blocked.resolve(2000); await pending; await flush();
  assert.equal(launches, 0); assert.equal(state.screensaverActive, false);
  kiosk.killKioskBrowser(true);
});

test('newer on then off commands invalidate a pending poll before their effects run', async () => {
  const blocked = deferred(), entered = deferred(), state = displayFixture(); let idle, probes = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { onExit(); return true; } }) });
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 2000, isAudioPlaying: async () => false,
    isSessionInhibited: () => ++probes < 3 ? Promise.resolve(false) : (entered.resolve(), blocked.promise),
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  await idle.tick(); await idle.tick(); const pending = idle.tick(); await entered.promise;
  const dispatcher = displayDispatcher(state, kiosk, idle); blocked.resolve(false);
  const on = dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } });
  const off = dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } });
  await Promise.all([pending, on, off]); await flush();
  assert.equal(state.screensaverActive, false); assert.equal(kiosk.isBrowserRunning(), false);
  kiosk.killKioskBrowser(true);
});

test('older overlapping idle polls cannot override a completed newer activity observation', async () => {
  const blocked = [deferred(), deferred(), deferred()], state = displayFixture(); let reads = 0, launches = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => ({}),
    getIdleTime: () => reads < 3 ? blocked[reads++].promise : Promise.resolve(0),
    isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: () => { launches++; }, killKioskBrowser() {} });
  const pending = [idle.tick(), idle.tick(), idle.tick()];
  await idle.tick(); blocked.forEach(item => item.resolve(2000));
  await Promise.all(pending);
  assert.equal(launches, 0); assert.equal(state.screensaverActive, false);
  assert.equal(idle.getIdleCounter(), 0);
});

test('a newer idle activity read supersedes an older poll awaiting audio', async () => {
  const oldAudio = deferred(), entered = deferred();
  const state = displayFixture(); let reads = 0, audio = 0, launches = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => ({}),
    getIdleTime: async () => ++reads === 4 ? 0 : 2000,
    isAudioPlaying: () => ++audio <= 2 ? Promise.resolve(false) : (entered.resolve(), oldAudio.promise),
    isSessionInhibited: async () => false, launchKioskBrowser: () => { launches++; } });
  await idle.tick(); await idle.tick();
  const old = idle.tick(); await entered.promise;
  await idle.tick(); oldAudio.resolve(false); await old;
  assert.equal(launches, 0); assert.equal(state.screensaverActive, false);
});

test('observed activity releases dismissal suppression without needing an audio probe', async () => {
  const state = displayFixture(); let reads = 0, launches = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => ({}),
    getIdleTime: async () => ++reads === 1 ? 0 : 2000,
    isAudioPlaying: () => reads === 1 ? Promise.reject(new Error('must not probe')) : Promise.resolve(false),
    isSessionInhibited: async () => false, launchKioskBrowser: () => { launches++; } });
  idle.notifyActivity(); await idle.tick(); await idle.tick(); await idle.tick(); await idle.tick();
  assert.equal(launches, 1); assert.equal(state.screensaverActive, true);
});

test('a newer failed idle read does not discard an earlier successful idle observation', async () => {
  const blocked = deferred(), entered = deferred(), state = displayFixture(); let reads = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => ({}),
    getIdleTime: () => ++reads === 1 ? Promise.resolve(2000) : Promise.reject(new Error('idle unavailable')),
    isAudioPlaying: () => (entered.resolve(), blocked.promise), isSessionInhibited: async () => false });
  const old = idle.tick(); await entered.promise; await idle.tick(); blocked.resolve(false); await old;
  assert.equal(idle.getIdleCounter(), 1); assert.equal(state.screensaverActive, false);
});

test('an explicit manual activation can recover an automatic kiosk crash cooldown', async () => {
  const state = { ...displayFixture(), screensaverActive: true }, exits = []; let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_port, _mode, onExit) => {
      exits.push(onExit); return { kill() { onExit(); return true; } };
    } });
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  for (let index = 0; index < 3; index++) {
    kiosk.launchKioskBrowser(); await flush(); exits[index]();
  }
  assert.equal(kiosk.getRuntimeContext().launchBlocked, true);
  await displayDispatcher(state, kiosk, idle).dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } });
  await flush();
  assert.equal(kiosk.getRuntimeContext().launchBlocked, false);
  assert.equal(kiosk.isManualOverride(), true);
  assert.equal(kiosk.isBrowserRunning(), true); assert.equal(exits.length, 4);
  kiosk.killKioskBrowser(true);
});

test('an activity read promptly dismisses an automatic kiosk even if an older audio probe stalls', async () => {
  const blocked = deferred(), state = displayFixture(); let reads = 0, running = false, launches = 0, kills = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet,
    getRuntimeContext: () => ({ browserRunning: running, manualOverride: false }),
    getIdleTime: async () => ++reads === 4 ? 0 : 2000,
    isAudioPlaying: () => reads === 4 ? blocked.promise : Promise.resolve(false),
    isSessionInhibited: async () => false,
    launchKioskBrowser: () => { launches++; running = true; },
    killKioskBrowser: () => { kills++; running = false; } });
  await idle.tick(); await idle.tick(); await idle.tick(); assert.equal(launches, 1);
  const activity = idle.tick(); await flush(); await idle.tick();
  blocked.resolve(false); await activity;
  assert.equal(kills, 1); assert.equal(state.screensaverActive, false);
});

test('an activity reading resets the idle counter before a failing audio probe', async () => {
  const state = displayFixture(); let reads = 0, launches = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => ({}),
    getIdleTime: async () => ++reads === 3 ? 0 : 2000,
    isAudioPlaying: () => reads === 3 ? Promise.reject(new Error('audio unavailable')) : Promise.resolve(false),
    isSessionInhibited: async () => false, launchKioskBrowser: () => { launches++; } });
  await idle.tick(); await idle.tick(); await idle.tick(); await idle.tick();
  assert.equal(launches, 0); assert.equal(idle.getIdleCounter(), 1);
});

test('an explicit off retry reattempts a failed owned-kiosk kill', async () => {
  const state = { ...displayFixture(), screensaverActive: true }; let idle, kills = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(),
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill() {
      if (++kills === 1) throw new Error('fixture kill failed');
      onExit(); return true;
    } }) });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  const dispatcher = displayDispatcher(state, kiosk, idle);
  const off = () => dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } });
  await assert.rejects(off(), /fixture kill failed/);
  await off(); assert.equal(kills, 2);
});

test('overlapping slow successful probes still allow normal automatic activation', async () => {
  const state = displayFixture(), blocked = Array.from({ length: 6 }, () => deferred()); let audio = 0, launches = 0;
  const idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: () => ({}),
    getIdleTime: async () => 2000, isAudioPlaying: () => blocked[audio++].promise,
    isSessionInhibited: async () => false, launchKioskBrowser: () => { launches++; } });
  const polls = [];
  for (let index = 0; index < blocked.length; index++) { polls.push(idle.tick()); await flush(); }
  blocked.forEach(item => item.resolve(false)); await Promise.all(polls);
  assert.ok(launches > 0, 'completed slow polls must not starve automatic activation');
});

test('newer manual on can recover after a failed kill and later old-child exit', async () => {
  const state = { ...displayFixture(), screensaverActive: true }, exits = []; let idle, kills = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(), setCpuGovernor: async () => {},
    launchChromiumKiosk: (_port, _mode, onExit) => { exits.push(onExit); return { kill() {
      if (++kills === 1) throw new Error('fixture kill failed');
      onExit(); return true;
    } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  const dispatcher = displayDispatcher(state, kiosk, idle);
  await assert.rejects(dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } }), /fixture kill failed/);
  exits[0]();
  await dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } }); await flush();
  assert.equal(exits.length, 2, 'a dead retained child must not suppress the later on request');
  assert.equal(kiosk.isBrowserRunning(), true);
  kiosk.killKioskBrowser(true);
});

test('automatic dismissal retries an owned kiosk kill after a synchronous failure', async () => {
  const state = { ...displayFixture(), screensaverActive: true }; let idle, kills = 0;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(), setCpuGovernor: async () => {},
    launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { if (++kills === 1) throw new Error('fixture kill failed'); onExit(); return true; } }) });
  kiosk.launchKioskBrowser(); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  assert.equal(await idle.tick(), null);
  assert.equal(kiosk.isBrowserRunning(), true); assert.equal(state.screensaverActive, true);
  assert.equal((await idle.tick()).action, 'kill');
  assert.equal(kills, 2); assert.equal(kiosk.isBrowserRunning(), false); assert.equal(state.screensaverActive, false);
});

test('a false termination result retains owned browser state for a later retry', async () => {
  let attempts = 0;
  const kiosk = createKioskControlRuntime({ state: {}, log: quiet, getPort: () => 0, isServerListening: () => true,
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_p, _m, onExit) => ({ kill: () => { if (++attempts === 1) return false; onExit(); return true; } }) });
  kiosk.launchKioskBrowser(); await flush();
  await assert.rejects(kiosk.killKioskBrowser(), /termination was not confirmed/);
  assert.equal(kiosk.isBrowserRunning(), true);
  assert.equal(await kiosk.killKioskBrowser(), true); assert.equal(kiosk.isBrowserRunning(), false);
});

test('newer manual on survives a failed off followed by the old child exit', async () => {
  const state = { ...displayFixture(), screensaverActive: true }, exits = []; let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(), setCpuGovernor: async () => {},
    launchChromiumKiosk: (_port, _mode, onExit) => { exits.push(onExit); return { kill() { return false; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  const dispatcher = displayDispatcher(state, kiosk, idle);
  await assert.rejects(dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } }), /termination was not confirmed/);
  await dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } });
  exits[0](); await flush();
  assert.equal(kiosk.isManualOverride(), true, 'newer manual intent remains authoritative');
  assert.equal(state.screensaverActive, true);
  assert.equal(exits.length, 2, 'a replacement is launched after the old child exits');
});

test('a child exit after failed manual off broadcasts the inactive state', async () => {
  const state = { ...displayFixture(), screensaverActive: true }, exits = [], broadcasts = []; let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(), setCpuGovernor: async () => {},
    emitStateSync: () => broadcasts.push(state.screensaverActive),
    launchChromiumKiosk: (_port, _mode, onExit) => { exits.push(onExit); return { kill() { return false; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  const dispatcher = displayDispatcher(state, kiosk, idle);
  await assert.rejects(dispatcher.dispatchCommand({ type: 'set-screensaver-active', payload: { active: false } }), /termination was not confirmed/);
  exits[0]();
  assert.equal(kiosk.isBrowserRunning(), false);
  assert.deepEqual(broadcasts, [true, false]);
});

test('failed manual off reports the still-owned kiosk as active without waiting for exit', async () => {
  const state = { ...displayFixture(), screensaverActive: true }, broadcasts = []; let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(), setCpuGovernor: async () => {},
    emitStateSync: () => broadcasts.push(state.screensaverActive),
    launchChromiumKiosk: () => ({ kill() { return false; } }) });
  kiosk.launchKioskBrowser(true); await flush();
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  await assert.rejects(displayDispatcher(state, kiosk, idle).dispatchCommand({
    type: 'set-screensaver-active', payload: { active: false }
  }), /termination was not confirmed/);
  assert.equal(kiosk.isBrowserRunning(), true);
  assert.equal(state.screensaverActive, true);
  assert.deepEqual(broadcasts, [true]);
});

test('manual on while automatically active survives the next activity poll', async () => {
  const state = { ...displayFixture(), screensaverActive: true }; let idle;
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    isServerListening: () => true, notifyActivity: () => idle?.notifyActivity(), setCpuGovernor: async () => {},
    launchChromiumKiosk: (_p, _m, onExit) => ({ kill() { onExit(); return true; } }) });
  kiosk.launchKioskBrowser(); await flush();
  assert.equal(kiosk.isManualOverride(), false);
  idle = createIdleDaemonRuntime({ state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext,
    getIdleTime: async () => 0, isAudioPlaying: async () => false, isSessionInhibited: async () => false,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser });
  await displayDispatcher(state, kiosk, idle).dispatchCommand({ type: 'set-screensaver-active', payload: { active: true } });
  await idle.tick();
  assert.equal(kiosk.isManualOverride(), true);
  assert.equal(kiosk.isBrowserRunning(), true);
  assert.equal(state.screensaverActive, true);
  kiosk.killKioskBrowser(true);
});

test('snapshot publication failure cannot prevent kiosk stop or escape its close callback', async () => {
  const state = { screensaverActive: true }, warnings = [], order = [];
  let exit, signals = 0;
  const kiosk = createKioskControlRuntime({ state, getPort: () => 0, isServerListening: () => true,
    log: { ...quiet, warn: (...args) => warnings.push(args) }, setCpuGovernor: async () => {},
    emitStateSync: () => { order.push('publish'); throw new Error('fixture snapshot failed'); },
    launchChromiumKiosk: (_p, _m, onExit) => { exit = onExit; return { kill: () => { order.push('signal'); signals++; return true; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  state.screensaverActive = false; // dispatcher applied an off request before its effect
  let stopping;
  assert.doesNotThrow(() => { stopping = kiosk.killKioskBrowser(true); });
  assert.equal(signals, 1, 'failed publication must not suppress the signal');
  assert.deepEqual(order, ['signal', 'publish'], 'signal is issued before any publication');
  assert.equal(state.screensaverActive, true, 'still-owned child is reported active');
  assert.doesNotThrow(() => exit(), 'child close must not throw out of its event callback');
  assert.equal(await stopping, true);
  assert.equal(state.screensaverActive, false);
  assert.ok(warnings.length >= 2);
});

test('cancelled pending performance request restores CPU policy after it settles', async () => {
  const governor = deferred(), calls = []; let launches = 0;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: profile => { calls.push(profile); return profile === 'performance' ? governor.promise : Promise.resolve(); },
    launchChromiumKiosk: () => { launches++; return { kill() {} }; } });
  kiosk.launchKioskBrowser(true);
  kiosk.killKioskBrowser(true);
  governor.resolve(); await flush();
  assert.equal(launches, 0);
  assert.equal(calls.at(-1), 'schedutil', 'restore must follow the delayed performance change');
});

test('a delayed cancelled governor request cannot restore over a newer launch', async () => {
  const first = deferred(), second = deferred(), calls = []; let launches = 0, exit;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: profile => { calls.push(profile); return profile === 'performance' ? (calls.filter(x => x === 'performance').length === 1 ? first.promise : second.promise) : Promise.resolve(); },
    launchChromiumKiosk: (_p, _m, onExit) => { launches++; exit = onExit; return { kill: () => { onExit(); return true; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  await kiosk.killKioskBrowser(true); kiosk.launchKioskBrowser(true);
  first.resolve(); await flush();
  assert.deepEqual(calls, ['performance', 'performance'],
    'the superseded restore must not override the newer performance request');
  second.resolve(); await flush(); assert.equal(launches, 2);
  await kiosk.killKioskBrowser(true); assert.ok(exit);
});


test('a slow restore cannot finish after a newer performance request', async () => {
  const restore = deferred(), calls = [], applied = []; let exit;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: async profile => { calls.push(profile); if (profile === 'schedutil') await restore.promise; applied.push(profile); },
    launchChromiumKiosk: (_p, _m, onExit) => { exit = onExit; return { kill() { onExit(); return true; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  const stop = kiosk.killKioskBrowser(true); await stop;
  kiosk.launchKioskBrowser(true); await flush();
  assert.deepEqual(calls, ['performance', 'schedutil'], 'performance must wait for the prior restore');
  restore.resolve(); await flush();
  assert.equal(applied.at(-1), 'performance');
  assert.equal(kiosk.isBrowserRunning(), true);
  assert.ok(exit); await kiosk.killKioskBrowser(true);
});

for (const failure of ['throw', 'reject']) {
  test(`exceptional performance ${failure} is contained and does not block later off`, async () => {
    const warnings = []; let launches = 0, onExit;
    const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true,
      log: { ...quiet, warn: (...args) => warnings.push(args) },
      setCpuGovernor: profile => { if (profile !== 'performance') return true;
        if (failure === 'throw') throw new Error('fixture performance failed');
        return Promise.reject(new Error('fixture performance failed')); },
      launchChromiumKiosk: (_p, _m, exit) => { launches++; onExit = exit; return { kill() { onExit(); return true; } }; } });
    assert.doesNotThrow(() => kiosk.launchKioskBrowser(true)); await flush();
    assert.equal(launches, 1, 'unavailable CPU policy must not crash or prevent the kiosk');
    assert.equal(warnings.length, 1);
    assert.equal(await kiosk.killKioskBrowser(true), true);
  });
}

test('unexpected child exit restores the CPU policy without defeating a newer launch', async () => {
  const restore = deferred(), calls = [], exits = [];
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: profile => { calls.push(profile); return profile === 'schedutil' ? restore.promise : Promise.resolve(); },
    launchChromiumKiosk: (_p, _m, exit) => { exits.push(exit); return { kill() { exit(); return true; } }; } });
  kiosk.launchKioskBrowser(true); await flush(); exits[0](); await flush();
  assert.deepEqual(calls, ['performance', 'schedutil']);
  kiosk.launchKioskBrowser(true); await flush();
  assert.equal(calls.length, 2, 'new performance waits for the in-progress restore');
  restore.resolve(); await flush();
  assert.deepEqual(calls, ['performance', 'schedutil', 'performance']);
  assert.equal(exits.length, 2); assert.equal(kiosk.isBrowserRunning(), true);
  await kiosk.killKioskBrowser(true);
});

test('a stalled CPU operation retains only the latest pending policy across kiosk cycles', async () => {
  const held = deferred(), calls = [];
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: profile => { calls.push(profile); return calls.length === 1 ? held.promise : Promise.resolve(); },
    launchChromiumKiosk: (_p, _m, onExit) => ({ kill: () => { onExit(); return true; } }) });
  try {
    kiosk.launchKioskBrowser(true); await flush();
    for (let i = 0; i < 10; i++) {
      await kiosk.killKioskBrowser(true);
      kiosk.launchKioskBrowser(true); await flush();
    }
    await kiosk.killKioskBrowser(true);
    assert.deepEqual(calls, ['performance']);
    held.resolve(); await flush();
    assert.deepEqual(calls, ['performance', 'schedutil'], 'superseded pending policies must not be replayed');
  } finally { held.resolve(); }
});

test('scheduled pools keep distinct names and restore the original selection', async () => {
  const { createDomainDispatcher } = require('../domain/dispatch.js');
  const singular = 'Liminal Space', plural = 'Liminal Spaces';
  const state = {
    currentCategory: plural, photosList: [], activePhoto: null, widgets: {},
    poolPolicies: { [singular]: { schedule: { enabled: true, start: '10:00', end: '13:00', priority: 1 } } },
    searchKeywords: {}, feedConfigs: {}, excludedKeywords: [], hasUseApiToken: false
  };
  const collections = { [singular]: [], [plural]: [] }, commands = [];
  const dispatcher = createDomainDispatcher({ state, collections, io: { emit() {} },
    persistCollections() {}, persistEnvVars() {} });
  let now = new Date(2026, 0, 2, 11, 0);
  const runtime = createPoolScheduleRuntime({
    state, collections, getNow: () => now,
    dispatchCommand: command => { commands.push(command.payload.categories); return dispatcher.dispatchCommand(command); },
    log: { warn: message => assert.fail(message) }
  });

  await runtime.tick();
  assert.equal(state.currentCategory, plural + ',' + singular);
  await runtime.tick();
  assert.equal(runtime.getStatus().manualOverride, false);
  assert.deepEqual(commands, [[plural, singular]]);
  now = new Date(2026, 0, 2, 14, 0);
  await runtime.tick();
  assert.equal(state.currentCategory, plural);
  assert.deepEqual(commands, [[plural, singular], [plural]]);
});


// Await readiness or report an early child failure without hiding stderr.
function waitForRequiredWriter(holder) {
  return new Promise((resolve, reject) => {
    let output = '', errors = '';
    const cleanup = () => {
      holder.stdout.off('data', onData);
      holder.stderr.off('data', onErrorData);
      holder.off('close', onClose);
      holder.off('error', onError);
    };
    const onData = chunk => {
      output += chunk.toString();
      if (output.split('\n').includes('locked')) { cleanup(); resolve(); }
    };
    const onErrorData = chunk => { errors = (errors + chunk.toString()).slice(-2048); };
    const onClose = (code, signal) => { cleanup(); reject(new Error('Writer fixture exited before readiness: ' + (signal || code) + ': ' + errors)); };
    const onError = error => { cleanup(); reject(error); };
    holder.stdout.on('data', onData);
    holder.stderr.on('data', onErrorData);
    holder.once('close', onClose);
    holder.once('error', onError);
  });
}

test('required writer owner fixture reports early holder exit', async () => {
  const { spawn } = require('node:child_process');
  const holder = spawn(process.execPath, ['-e', "process.stderr.write('synthetic holder failure'); process.exit(12);"],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  await assert.rejects(waitForRequiredWriter(holder), /synthetic holder failure/);
});

test('required writer owner refuses to recreate a lock held after unlink', { timeout: 15000 }, async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawn, spawnSync } = require('node:child_process'), { once } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-lock-'));
  const lock = path.join(dir, 'owner.lock'), modulePath = path.join(__dirname, 'writerOwnership.js');
  fs.writeFileSync(lock, 'fixture-lock', { mode: 0o600 });
  const holderCode = `require(process.argv[1]).acquireWriterOwnership(process.argv[2], { existingOnly: true });
    console.log('locked'); process.stdin.resume();`;
  const contenderCode = `try { require(process.argv[1]).acquireWriterOwnership(process.argv[2], { existingOnly: true }); process.exit(0); }
    catch (error) { if (error.code === 'ENOENT') process.exit(42); console.error(error.message); process.exit(7); }`;
  const holder = spawn(process.execPath, ['-e', holderCode, modulePath, lock], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) { const exited = once(holder, 'exit'); holder.kill('SIGKILL'); await exited; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitForRequiredWriter(holder);
  fs.unlinkSync(lock); // Synthetic fault: the first process still holds its original inode.
  const contender = spawnSync(process.execPath, ['-e', contenderCode, modulePath, lock], { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual({ status: contender.status, exists: fs.existsSync(lock) }, { status: 42, exists: false },
    'a second owner must not recreate a different lock while the original inode remains held');
});


test('required writer owner preserves existing inode across contention and crash release', { timeout: 15000 }, async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawn, spawnSync } = require('node:child_process'), { once } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-required-contention-'));
  const lock = path.join(dir, 'owner.lock'), modulePath = path.join(__dirname, 'writerOwnership.js');
  fs.writeFileSync(lock, 'fixture-lock', { mode: 0o600 });
  const initial = fs.statSync(lock);
  const holderCode = "require(process.argv[1]).acquireWriterOwnership(process.argv[2], { existingOnly: true }); console.log('locked'); process.stdin.resume();";
  const contenderCode = 'try { require(process.argv[1]).acquireWriterOwnership(process.argv[2], { existingOnly: true }); process.exit(0); } catch (error) { if (/writer ownership unavailable/i.test(error.message)) process.exit(7); console.error(error.message); process.exit(8); }';
  const holder = spawn(process.execPath, ['-e', holderCode, modulePath, lock], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) { const exited = once(holder, 'exit'); holder.kill('SIGKILL'); await exited; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitForRequiredWriter(holder);
  const attempt = () => spawnSync(process.execPath, ['-e', contenderCode, modulePath, lock], { encoding: 'utf8', timeout: 5000 });
  assert.equal(attempt().status, 7, 'a cooperating contender must be refused while the original owner holds the inode');
  const exited = once(holder, 'exit');
  holder.kill('SIGKILL'); await exited;
  assert.equal(attempt().status, 0, 'a successor may acquire the same lock after the owner process exits');
  const final = fs.statSync(lock);
  assert.deepEqual({ dev: final.dev, ino: final.ino, data: fs.readFileSync(lock, 'utf8') },
    { dev: initial.dev, ino: initial.ino, data: 'fixture-lock' });
});

function cooldownFixture() {
  let time = 1700000000000, active = true, audio = false, inhibited = false, listening = true;
  const state = displayFixture(), exits = [], scheduled = [];
  const kiosk = createKioskControlRuntime({ state, log: quiet, getPort: () => 0,
    now: () => time, isActive: () => active, isServerListening: () => listening,
    setTimeoutImpl: callback => { scheduled.push(callback); return scheduled.length - 1; }, clearTimeoutImpl: () => {},
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_port, _mode, onExit) => {
      exits.push(onExit); return { kill() { onExit(); return true; } };
    } });
  const makeIdle = (getIdleTime = async () => 2000) => createIdleDaemonRuntime({
    state, log: quiet, getRuntimeContext: kiosk.getRuntimeContext, getIdleTime,
    isAudioPlaying: async () => audio, isSessionInhibited: async () => inhibited,
    launchKioskBrowser: kiosk.launchKioskBrowser, killKioskBrowser: kiosk.killKioskBrowser
  });
  const crash = async () => {
    const previousAttempts = exits.length;
    assert.equal(kiosk.launchKioskBrowser(), true);
    await flush();
    assert.equal(exits.length, previousAttempts + 1, 'each accepted launch owns a new exit callback');
    assert.equal(typeof exits.at(-1), 'function');
    exits.at(-1)(); await flush();
  };
  return { state, exits, scheduled, kiosk, makeIdle, crash, advance: delta => { time += delta; },
    setAudio: value => { audio = value; }, setInhibited: value => { inhibited = value; },
    setListening: value => { listening = value; }, dispose: () => { active = false; } };
}

test('automatic kiosk cooldown expires at its deadline while idle guards remain authoritative', async () => {
  const f = cooldownFixture(), idle = f.makeIdle();
  for (let i = 0; i < 3; i++) { await f.crash(); if (i < 2) f.advance(1000); }
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, true);
  f.advance(59999);
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, true);
  assert.equal(f.kiosk.launchKioskBrowser(), false);
  for (let i = 0; i < 3; i++) await idle.tick();
  assert.equal(f.exits.length, 3, 'idle must not relaunch before the deadline');
  f.advance(1);
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false, 'the elapsed deadline must release the observable block');
  f.setAudio(true); await idle.tick();
  f.setAudio(false); f.setInhibited(true); for (let i = 0; i < 3; i++) await idle.tick();
  assert.equal(f.exits.length, 3, 'audio and inhibition still prevent automatic launch');
  f.setInhibited(false);
  for (let i = 0; i < 3; i++) await idle.tick();
  await flush();
  assert.equal(f.exits.length, 4, 'the ordinary idle policy can launch again');
  assert.equal(f.kiosk.isBrowserRunning(), true);
  await f.kiosk.killKioskBrowser(true);
});

test('kiosk cooldown starts a new protected failure batch after an allowed retry', async () => {
  const f = cooldownFixture();
  for (let i = 0; i < 3; i++) await f.crash();
  f.advance(60000);
  await f.crash();
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false, 'one new failure must not inherit the old batch');
  await f.crash();
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false);
  await f.crash();
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, true, 'three new failures start another cooldown');
  f.advance(59999);
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, true);
  f.advance(1);
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false);
});

test('idle poll crossing a kiosk cooldown deadline discards its stale blocked observation', async () => {
  const f = cooldownFixture(), entered = deferred(), release = deferred();
  for (let i = 0; i < 3; i++) await f.crash();
  f.advance(59999);
  const idle = f.makeIdle(() => { entered.resolve(); return release.promise; });
  const pending = idle.tick(); await entered.promise;
  f.advance(1); release.resolve(2000);
  assert.equal(await pending, null, 'the expired block makes the old poll stale');
  assert.equal(f.exits.length, 3);
});

test('terminal kiosk cannot relaunch merely because its cooldown elapsed', async () => {
  const f = cooldownFixture();
  for (let i = 0; i < 3; i++) await f.crash();
  f.advance(60000); f.dispose();
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false);
  assert.equal(f.kiosk.launchKioskBrowser(), false);
  await flush();
  assert.equal(f.exits.length, 3);
});

test('expired automatic cooldown waits for a fresh idle decision after the server listens', async () => {
  const f = cooldownFixture(), idle = f.makeIdle();
  for (let i = 0; i < 3; i++) await f.crash();
  f.advance(60000); f.setListening(false);
  assert.equal(f.kiosk.launchKioskBrowser(), false);
  assert.equal(f.exits.length, 3);
  assert.equal(f.scheduled.length, 0, 'automatic attempts do not schedule a stale retry');
  f.setListening(true);
  for (let i = 0; i < 3; i++) await idle.tick();
  await flush();
  assert.equal(f.exits.length, 4);
  f.exits.at(-1)(); await flush();
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false, 'the admitted retry begins a fresh failure batch');
});

test('kiosk cooldown retains the existing consecutive-failure policy across long gaps', async () => {
  const f = cooldownFixture();
  for (let i = 0; i < 3; i++) { await f.crash(); if (i < 2) f.advance(3600000); }
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, true,
    'no new elapsed-time definition of rapid failures is introduced');
});

test('default kiosk cooldown ignores wall-clock jumps while blocked', () => {
  const { spawnSync } = require('node:child_process');
  const program = `
    const assert = require('node:assert/strict');
    const { createKioskControlRuntime } = require(${JSON.stringify(require.resolve('./kioskControl.js'))});
    let wall = 1700000000000;
    Date.now = () => wall;
    const exits = [];
    const kiosk = createKioskControlRuntime({
      state: { screensaverActive:true }, log: { log(){}, warn(){}, error(){} },
      isServerListening: () => true, setCpuGovernor: async () => {},
      launchChromiumKiosk: (_port, _mode, onExit) => {
        exits.push(onExit); return { kill(){onExit();} };
      }
    });
    (async () => {
      for (let i = 0; i < 3; i++) {
        assert.equal(kiosk.launchKioskBrowser(), true); await new Promise(setImmediate);
        assert.equal(exits.length, i + 1); exits[i](); await new Promise(setImmediate);
      }
      assert.equal(kiosk.getRuntimeContext().launchBlocked, true);
      wall += 3600000;
      assert.equal(kiosk.getRuntimeContext().launchBlocked, true, 'forward wall-clock jump cannot end cooldown');
      wall -= 7200000;
      assert.equal(kiosk.getRuntimeContext().launchBlocked, true, 'rollback cannot change elapsed guard');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['-e', program], { encoding:'utf8', timeout:10000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});

test('automatic retry after a non-listening server must recheck newer activity', async () => {
  const f = cooldownFixture(); let idleMs = 2000;
  const idle = f.makeIdle(async () => idleMs);
  for (let i = 0; i < 3; i++) await f.crash();
  f.advance(60000); f.setListening(false);
  for (let i = 0; i < 3; i++) await idle.tick();
  assert.equal(f.exits.length, 3, 'the non-listening server cannot launch');
  idleMs = 0; await idle.tick();
  f.setListening(true);
  for (const callback of f.scheduled) callback();
  await flush();
  assert.equal(f.exits.length, 3, 'a queued automatic attempt cannot bypass newer activity');
  assert.equal(f.scheduled.length, 0, 'automatic retries belong to the next idle decision');
  idleMs = 2000;
  for (let i = 0; i < 3; i++) await idle.tick();
  await flush();
  assert.equal(f.exits.length, 4, 'a fresh eligible idle observation can launch');
  f.exits.at(-1)(); await flush();
  assert.equal(f.kiosk.getRuntimeContext().launchBlocked, false, 'the admitted retry starts a fresh failure batch');
});

test('explicit manual launch still retries after the server begins listening', async () => {
  const f = cooldownFixture();
  for (let i = 0; i < 3; i++) await f.crash();
  f.setListening(false);
  assert.equal(f.kiosk.launchKioskBrowser(true), false);
  assert.equal(f.scheduled.length, 1);
  f.setListening(true); f.scheduled[0](); await flush();
  assert.equal(f.exits.length, 4);
  assert.equal(f.kiosk.isManualOverride(), true);
  await f.kiosk.killKioskBrowser(true);
});

test('third kiosk crash arms cooldown before reentrant state publication', async () => {
  const state = { ...displayFixture(), screensaverActive:true }, exits = [], attempts = [];
  let reenter = false, kiosk;
  kiosk = createKioskControlRuntime({ state, log:quiet, isServerListening:()=>true,
    emitStateSync:()=>{ if (reenter) attempts.push(kiosk.launchKioskBrowser()); },
    setCpuGovernor:async()=>{}, launchChromiumKiosk:(_port,_mode,onExit)=>{
      exits.push(onExit); return { kill(){ onExit(); return true; } };
    } });
  for (let i = 0; i < 3; i++) {
    state.screensaverActive = true;
    assert.equal(kiosk.launchKioskBrowser(), true); await flush();
    assert.equal(exits.length, i + 1);
    if (i === 2) reenter = true;
    exits[i](); await flush();
  }
  assert.deepEqual(attempts, [false], 'publication cannot launch before the guard is armed');
  assert.equal(exits.length, 3);
});

test('display intent invalidates an older idle poll across a complete kiosk cooldown', async () => {
  const state = displayFixture(), entered = deferred(), blocked = deferred(), exits = [];
  let time = 1700000000000, idle;
  const kiosk = createKioskControlRuntime({ state, log:quiet, now:()=>time,
    isServerListening:()=>true, notifyActivity:()=>idle?.notifyActivity(),
    setCpuGovernor:async()=>{}, launchChromiumKiosk:(_port,_mode,onExit)=>{
      exits.push(onExit); return { kill(){onExit();return true;} };
    } });
  idle = createIdleDaemonRuntime({ state, log:quiet, getRuntimeContext:kiosk.getRuntimeContext,
    getIdleTime:()=>{entered.resolve();return blocked.promise;},
    isAudioPlaying:async()=>false, isSessionInhibited:async()=>false,
    launchKioskBrowser:kiosk.launchKioskBrowser, killKioskBrowser:kiosk.killKioskBrowser });
  const oldPoll = idle.tick(); await entered.promise;
  await displayDispatcher(state, kiosk, idle).dispatchCommand({ type:'set-screensaver-active', payload:{active:true} });
  await flush(); assert.equal(exits.length, 1);
  exits[0](); await flush();
  for (let i = 1; i < 3; i++) {
    assert.equal(kiosk.launchKioskBrowser(), true); await flush();
    assert.equal(exits.length, i + 1); exits[i](); await flush();
  }
  assert.equal(kiosk.getRuntimeContext().launchBlocked, true);
  time += 60000;
  assert.equal(kiosk.getRuntimeContext().launchBlocked, false);
  blocked.resolve(2000);
  assert.equal(await oldPoll, null, 'the display intent invalidates the old eligibility sample');
  assert.equal(exits.length, 3);
});


test('terminal CPU policy drain waits for an already-pending restore without delaying ordinary off', async () => {
  const restore = deferred(), calls = []; let onExit;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: profile => { calls.push(profile); return profile === 'schedutil' ? restore.promise : Promise.resolve(); },
    launchChromiumKiosk: (_p, _m, exit) => { onExit = exit; return { kill() { onExit(); return true; } }; } });
  try {
    kiosk.launchKioskBrowser(true); await flush();
    assert.equal(await kiosk.killKioskBrowser(true), true);
    await flush();
    assert.deepEqual(calls, ['performance', 'schedutil']);
    let settled = false;
    const stopping = Promise.resolve(kiosk.killKioskBrowser(true, { awaitCpuPolicy: true })).then(value => { settled = true; return value; });
    await flush();
    assert.equal(settled, false, 'terminal shutdown must wait for the existing policy operation');
    restore.resolve();
    assert.equal(await stopping, false);
  } finally { restore.resolve(); }
});

test('terminal CPU policy drain follows a held performance request through the latest restore', async () => {
  const performance = deferred(), restore = deferred(), calls = []; let onExit;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: profile => { calls.push(profile); return profile === 'performance' ? performance.promise : restore.promise; },
    launchChromiumKiosk: (_p, _m, exit) => { onExit = exit; return { kill() { onExit(); return true; } }; } });
  try {
    kiosk.launchKioskBrowser(true); await flush();
    let settled = false;
    const stopping = Promise.resolve(kiosk.killKioskBrowser(true, { awaitCpuPolicy: true })).then(value => { settled = true; return value; });
    await flush();
    assert.equal(settled, false, 'terminal shutdown must not outrun the held performance operation');
    performance.resolve(); await flush();
    assert.deepEqual(calls, ['performance', 'schedutil']);
    assert.equal(settled, false, 'terminal shutdown must also await the subsequent restore');
    restore.resolve();
    assert.equal(await stopping, true);
  } finally { performance.resolve(); restore.resolve(); }
});

test('terminal CPU policy drain times out explicitly and clears its timer', async () => {
  const restore = deferred(), timers = clock(); let onExit;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear, cpuDrainTimeoutMs: 25,
    setCpuGovernor: profile => profile === 'schedutil' ? restore.promise : Promise.resolve(),
    launchChromiumKiosk: (_p, _m, exit) => { onExit = exit; return { kill() { onExit(); return true; } }; } });
  try {
    kiosk.launchKioskBrowser(true); await flush();
    const stopping = Promise.resolve(kiosk.killKioskBrowser(true, { awaitCpuPolicy: true }));
    await flush();
    assert.equal(timers.callbacks.length, 2, 'the terminal drain owns a deadline after kiosk close');
    timers.callbacks[1]();
    await assert.rejects(stopping, /CPU policy.*timed out/i);
    assert.equal(timers.cleared.has(1), true);
    assert.equal(kiosk.isBrowserRunning(), false);
  } finally { restore.resolve(); }
});

test('terminal CPU policy drain with no pending work creates no deadline', async () => {
  const timers = clock();
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear, setCpuGovernor: async () => {} });
  assert.equal(await kiosk.killKioskBrowser(true, { awaitCpuPolicy: true }), false);
  assert.deepEqual(timers.callbacks, []);
});


test('terminal CPU policy drain preserves a failed kiosk stop without starting restoration', async () => {
  const timers = clock(), calls = []; let onExit;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setTimeoutImpl: timers.set, clearTimeoutImpl: timers.clear,
    setCpuGovernor: profile => { calls.push(profile); return Promise.resolve(); },
    launchChromiumKiosk: (_p, _m, exit) => { onExit = exit; return { kill() { return false; } }; } });
  kiosk.launchKioskBrowser(true); await flush();
  await assert.rejects(kiosk.killKioskBrowser(true, { awaitCpuPolicy: true }), /termination was not confirmed/);
  assert.equal(kiosk.isBrowserRunning(), true);
  assert.deepEqual(calls, ['performance']);
  assert.equal(timers.callbacks.length, 1, 'failed child termination must not start a policy-drain deadline');
  assert.equal(timers.cleared.has(0), true);
  onExit(); await flush();
});

test('terminal CPU policy drain uses a real bounded deadline without cancelling the held operation', async () => {
  const restore = deferred(), calls = []; let onExit, restored = false;
  const kiosk = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    cpuDrainTimeoutMs: 30,
    setCpuGovernor: async profile => { calls.push(profile); if (profile === 'schedutil') { await restore.promise; restored = true; } },
    launchChromiumKiosk: (_p, _m, exit) => { onExit = exit; return { kill() { onExit(); return true; } }; } });
  try {
    kiosk.launchKioskBrowser(true); await flush();
    const started = performance.now();
    await assert.rejects(kiosk.killKioskBrowser(true, { awaitCpuPolicy: true }), /CPU policy.*timed out/i);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 20 && elapsed < 2000, 'real deadline elapsed ' + elapsed + 'ms');
    assert.deepEqual(calls, ['performance', 'schedutil']);
    assert.equal(restored, false, 'timeout must not pretend the underlying operation completed');
    restore.resolve(); await flush();
    assert.equal(restored, true, 'timeout does not cancel the underlying operation');
  } finally { restore.resolve(); }
});
