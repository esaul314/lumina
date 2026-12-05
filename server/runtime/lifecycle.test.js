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
      }, launchChromiumKiosk: () => ({ kill: signal => { assert.equal(signal, 'SIGTERM'); kills++; } }) });
    runtime.launchKioskBrowser(); await flush();
    assert.equal(runtime.killKioskBrowser(true), true); await flush();
    assert.equal(kills, 1); assert.equal(warnings.length, 1);
    assert.equal(runtime.killKioskBrowser(), false);
  });
}

test('failed kiosk kill retains its handle for retry, and old exits cannot clear a new child', async () => {
  let kills = 0; const exits = [];
  const runtime = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true, log: quiet,
    setCpuGovernor: async () => {}, launchChromiumKiosk: (_port, _mode, onExit) => {
      exits.push(onExit); return { kill() { if (++kills === 1) throw new Error('kill failed'); } };
    } });
  runtime.launchKioskBrowser(); await flush();
  assert.throws(() => runtime.killKioskBrowser(), /kill failed/);
  assert.equal(runtime.launchKioskBrowser(), false, 'do not overwrite a still-owned handle');
  assert.equal(runtime.killKioskBrowser(), true);
  runtime.launchKioskBrowser(); await flush();
  exits[0](); assert.equal(runtime.isBrowserRunning(), true);
  runtime.killKioskBrowser(); assert.equal(runtime.isBrowserRunning(), false);
});

test('a non-Error CPU rejection is contained without losing owned teardown', async () => {
  let kills = 0; const warnings = [];
  const runtime = createKioskControlRuntime({ state: {}, getPort: () => 0, isServerListening: () => true,
    log: { ...quiet, warn: (...args) => warnings.push(args) },
    setCpuGovernor: profile => profile === 'performance' ? Promise.resolve() : Promise.reject(null),
    launchChromiumKiosk: () => ({ kill() { kills++; } }) });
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
    require('./config/env.js');
    require(${JSON.stringify(owner)}).acquireWriterOwnership(process.env.LUMINA_WRITER_LOCK_FILE);
    module.exports = { server: new (require('node:events').EventEmitter)(),
      startServer() { console.log('LOCK=' + process.env.LUMINA_WRITER_LOCK_FILE); },
      stopServer() { return Promise.resolve(); } };
  `);
  const nodePath = path.dirname(path.dirname(path.dirname(dotenv)));
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, args, {
    cwd: foreign, env: { PATH: process.env.PATH, NODE_PATH: nodePath, ...extraEnv }, encoding: 'utf8', timeout: 10000
  });
  for (const args of [[path.join(project, 'server.js')], ['-e', `require(${JSON.stringify(path.join(project, 'server.js'))})`]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`LOCK=${canonical}\n`), 'project lock wins over unrelated cwd dotenv');
    const overridden = run(args, { LUMINA_WRITER_LOCK_FILE: inherited });
    assert.equal(overridden.status, 0, overridden.stderr);
    assert.ok(overridden.stdout.includes(`LOCK=${inherited}\n`), 'explicit inherited environment wins');
  }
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
