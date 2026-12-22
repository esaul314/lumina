'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const pin = fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim();
assert.match(pin, /^\d+\.\d+\.\d+$/);

const fixture = (t, version = 'v' + pin) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-runtime-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin);
  const writeExecutable = (name, body) => {
    const target = path.join(bin, name);
    fs.writeFileSync(target, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return target;
  };
  const node = writeExecutable('node', 'if [ "$1" = "--version" ]; then printf "%s\\n" "$LUMINA_TEST_NODE_VERSION"; exit 0; fi\nif [ -n "$LUMINA_TEST_FLAG_FILE" ]; then printf "%s" "$LUMINA_REQUIRE_MANUAL_OWNER" > "$LUMINA_TEST_FLAG_FILE"; fi\nexit 90');
  writeExecutable('systemctl', [
    'case "$*" in',
    '  "--user show lumina.service -p WorkingDirectory --value")',
    '    [ "$LUMINA_TEST_SERVICE" = present ] || exit 1',
    '    printf "%s\\n" "$LUMINA_TEST_WORKDIR"; exit 0 ;;',
    '  "--user show lumina.service -p InvocationID --value")',
    '    [ "$LUMINA_TEST_INVOCATION_FAIL" = 1 ] && exit 1',
    '    printf "%s\\n" "$LUMINA_TEST_SERVICE_INVOCATION"; exit 0 ;;',
    '  "--user start lumina.service")',
    '    printf "%s\\n" "$*" >> "$LUMINA_TEST_CTL_LOG"',
    '    exit "${LUMINA_TEST_START_STATUS:-0}" ;;',
    'esac',
    'printf "%s\\n" "$*" >> "$LUMINA_TEST_CTL_LOG"'
  ].join('\n'));
  writeExecutable('ss', 'printf "LISTEN 0 0 127.0.0.1:5000 0.0.0.0:*\\n"');
  const controlLog = path.join(directory, 'systemctl.log');
  const config = path.join(directory, 'config');
  const unit = path.join(config, 'systemd/user/lumina.service');
  const env = {
    ...process.env, HOME: directory, XDG_CONFIG_HOME: config,
    PATH: bin + ':/usr/bin:/bin', NODE_BIN: node,
    LUMINA_TEST_NODE_VERSION: version, LUMINA_TEST_CTL_LOG: controlLog,
    LUMINA_MANUAL_FEEDS_DIR: '', LUMINA_WRITER_LOCK_FILE: '', LUMINA_REQUIRE_MANUAL_OWNER: undefined, INVOCATION_ID: '',
    LUMINA_TEST_SERVICE: 'missing', LUMINA_TEST_WORKDIR: root
  };
  const run = (script, overrides = {}) => spawnSync('bash', [path.join(root, script)], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5000
  });
  const runServer = (overrides = {}) => spawnSync('/bin/sh', ['-c', JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.server], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5000
  });
  return { directory, bin, node, unit, controlLog, env, run, runServer };
};

test('npm registry lock entries identify the archive version they declare', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!name.startsWith('node_modules/') || typeof entry.version !== 'string' || typeof entry.resolved !== 'string') continue;
    const url = new URL(entry.resolved);
    if (url.hostname !== 'registry.npmjs.org') continue;
    assert.ok(url.pathname.endsWith(`-${entry.version}.tgz`), `${name} archive/version mismatch`);
  }
});

test('runtime mismatch cannot overwrite an existing unit or call systemctl', t => {
  const f = fixture(t, 'v0.0.0');
  fs.mkdirSync(path.dirname(f.unit), { recursive: true });
  fs.writeFileSync(f.unit, 'incumbent unit\n');
  const result = f.run('scripts/install-systemd-user-service.sh');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node runtime mismatch/);
  assert.equal(fs.readFileSync(f.unit, 'utf8'), 'incumbent unit\n');
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('qualified runtime drives both ExecStart and service PATH', t => {
  const f = fixture(t);
  const result = f.run('scripts/install-systemd-user-service.sh');
  assert.equal(result.status, 0, result.stderr);
  const unit = fs.readFileSync(f.unit, 'utf8');
  assert.ok(unit.includes('ExecStart=' + f.node + ' ' + root + '/server.js'));
  assert.ok(unit.includes('Environment=PATH=' + f.bin + ':' + f.directory + '/.local/bin:'));
  assert.doesNotMatch(unit, /__[A-Z_]+__/);
  assert.equal(fs.readFileSync(f.controlLog, 'utf8'), '--user daemon-reload\n--user enable --now lumina.service\n');
});

test('npm server hands the managed checkout to its configured service', t => {
  for (const expected of [0, 23]) {
    const f = fixture(t, 'v0.0.0');
    const result = f.runServer({ LUMINA_TEST_SERVICE: 'present', LUMINA_TEST_START_STATUS: String(expected) });
    assert.equal(result.status, expected, result.stderr);
    assert.equal(fs.readFileSync(f.controlLog, 'utf8'), '--user start lumina.service\n');
  }
});

test('npm server keeps foreground Node for another checkout or no known service', t => {
  for (const overrides of [{ LUMINA_TEST_SERVICE: 'present', LUMINA_TEST_WORKDIR: '/fixture/other-checkout' }, {}]) {
    const f = fixture(t);
    const result = f.runServer(overrides);
    assert.equal(result.status, 90, result.stderr); // The fixture Node exits 90 when it receives server.js.
    assert.equal(fs.existsSync(f.controlLog), false);
  }
});

test('manual launch refuses a mismatched runtime before touching the daemon', t => {
  const f = fixture(t, 'v0.0.0');
  const result = f.run('launch.sh');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node runtime mismatch/);
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('manual launch retains its occupied-port duplicate guard', t => {
  const f = fixture(t);
  const result = f.run('launch.sh');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /already listening on port 5000/);
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('managed launcher handoff uses the same-checkout service and propagates failures', t => {
  for (const expected of [0, 23]) {
    const f = fixture(t, 'v0.0.0'); // Service owns its pinned Node, not the caller's PATH.
    const result = f.run('launch.sh', { LUMINA_TEST_SERVICE: 'present', LUMINA_TEST_START_STATUS: String(expected) });
    assert.equal(result.status, expected, result.stderr);
    assert.equal(fs.readFileSync(f.controlLog, 'utf8'), '--user start lumina.service\n');
  }
});

test('managed launcher handoff refuses an unavailable installed service', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.unit), { recursive: true });
  fs.writeFileSync(f.unit, 'installed unit\n');
  const result = f.run('launch.sh');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot determine the installed Lumina service/i);
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('managed launcher handoff detects the default unit when XDG_CONFIG_HOME differs', t => {
  const f = fixture(t);
  const unit = path.join(f.directory, '.config/systemd/user/lumina.service');
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, 'installed unit\n');
  const result = f.run('launch.sh');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot determine the installed Lumina service/i);
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('managed launcher handoff tolerates an unset home without a known unit', t => {
  const f = fixture(t);
  const result = f.run('launch.sh', { HOME: '', XDG_CONFIG_HOME: '' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /already listening on port 5000/);
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('managed launcher handoff fails closed if the service invocation cannot be checked', t => {
  const f = fixture(t);
  const result = f.run('launch.sh', { LUMINA_TEST_SERVICE: 'present', INVOCATION_ID: 'unknown', LUMINA_TEST_INVOCATION_FAIL: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot determine the installed Lumina service invocation/i);
  assert.equal(fs.existsSync(f.controlLog), false);
});

test('managed launcher handoff refuses partial shell ownership settings', t => {
  for (const overrides of [
    { LUMINA_MANUAL_FEEDS_DIR: '/fixture/feeds' },
    { LUMINA_WRITER_LOCK_FILE: '/fixture/lock' }
  ]) {
    const f = fixture(t);
    const result = f.run('launch.sh', { LUMINA_TEST_SERVICE: 'present', ...overrides });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /set both manual-feed owner settings/i);
    assert.equal(fs.existsSync(f.controlLog), false);
  }
});

test('managed launcher handoff preserves configured, other-checkout and same-service starts', t => {
  for (const overrides of [
    { LUMINA_MANUAL_FEEDS_DIR: '/fixture/feeds', LUMINA_WRITER_LOCK_FILE: '/fixture/lock' },
    { LUMINA_TEST_WORKDIR: '/fixture/other-checkout' },
    { INVOCATION_ID: 'fixture-invocation', LUMINA_TEST_SERVICE_INVOCATION: 'fixture-invocation' }
  ]) {
    const f = fixture(t);
    const result = f.run('launch.sh', { LUMINA_TEST_SERVICE: 'present', ...overrides });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /already listening on port 5000/);
    assert.equal(fs.existsSync(f.controlLog), false);
  }
});

test('managed launcher handoff delegates from a different service invocation', t => {
  const f = fixture(t, 'v0.0.0');
  const result = f.run('launch.sh', { LUMINA_TEST_SERVICE: 'present', INVOCATION_ID: 'other', LUMINA_TEST_SERVICE_INVOCATION: 'lumina' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.controlLog, 'utf8'), '--user start lumina.service\n');
});

test('slideshow entrypoint builds in a private disposable directory and cleans failures', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-slideshow-entry-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin'), tmp = path.join(directory, 'tmp');
  fs.mkdirSync(bin); fs.mkdirSync(tmp);
  const executable = (name, body) => fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  executable('npm', 'mkdir -p "$7"; touch "$7/fixture-marker"; exit "${BUILD_EXIT:-0}"');
  executable('node', '[ -f "$LUMINA_TEST_DIST/fixture-marker" ] || exit 33; exit "${TEST_EXIT:-0}"');
  executable('rm', '[ "${FAIL_CLEANUP:-0}" = 1 ] && exit 23; exec /usr/bin/rm "$@"');
  const command = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts['test:slideshow'];
  for (const [buildExit, testExit, failCleanup, expected] of
    [[0, 0, 0, 0], [21, 0, 0, 21], [0, 22, 0, 22], [0, 0, 1, 1], [21, 0, 1, 21], [0, 22, 1, 22]]) {
    const result = spawnSync('sh', ['-c', command], { cwd: root, env: { ...process.env,
      PATH: bin + ':/usr/bin:/bin', TMPDIR: tmp, BUILD_EXIT: String(buildExit),
      TEST_EXIT: String(testExit), FAIL_CLEANUP: String(failCleanup) } });
    assert.equal(result.status, expected, result.stderr.toString());
    const remaining = fs.readdirSync(tmp);
    if (failCleanup) {
      assert.match(result.stderr.toString(), /Failed to remove temporary slideshow build/);
      assert.equal(remaining.length, 1, 'cleanup failure is visible and leaves its owned directory');
      fs.rmSync(path.join(tmp, remaining[0]), { recursive: true, force: true });
    } else assert.deepEqual(remaining, [], 'only the created temporary build is cleaned');
  }
});

test('slideshow capture cleanup owns only its default temporary directory', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-capture-owner-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tmp = path.join(directory, 'tmp'), home = path.join(directory, 'home');
  fs.mkdirSync(tmp); fs.mkdirSync(home);
  const base = { ...process.env, HOME: home, TMPDIR: tmp,
    LUMINA_CHROMIUM_PATH: path.join(directory, 'browser-does-not-exist') };
  delete base.LUMINA_TEST_ARTIFACTS;
  const run = (env, expected) => {
    const result = spawnSync(process.execPath, [path.join(root, 'test_slideshow.js')], {
      cwd: root, env, encoding: 'utf8', timeout: 15000
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0, 'the deliberate failure must be reported');
    assert.match(result.stderr, expected);
    assert.deepEqual(fs.readdirSync(tmp).filter(name => name.startsWith('lumina-browser-captures-')), []);
  };
  run(base, /browser-does-not-exist/);
  const caller = path.join(directory, 'caller-captures');
  fs.mkdirSync(caller);
  run({ ...base, LUMINA_TEST_ARTIFACTS: caller }, /browser-does-not-exist/);
  assert.equal(fs.existsSync(caller), true, 'the caller owns its capture directory');
  const collision = path.join(caller, 'fixture-failure.png');
  fs.writeFileSync(collision, 'caller data');
  run({ ...base, LUMINA_TEST_ARTIFACTS: caller }, /must be an empty directory/);
  assert.equal(fs.readFileSync(collision, 'utf8'), 'caller data');
});

test('slideshow case selection fails when no case matches', () => {
  const bootstrap = `
    const key = require.resolve('@playwright/test');
    require.cache[key] = { id:key, filename:key, loaded:true, exports:{
      chromium:{ launch:async () => ({ close:async () => console.log('fixture-browser-closed') }) },
      expect:() => { throw new Error('Unexpected browser expectation'); }
    }};
    require('./test_slideshow.js');
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith('LUMINA_TEST_ONLY_') && name !== 'LUMINA_TEST_ARTIFACTS'));
  const result = spawnSync(process.execPath, ['-e', bootstrap], {
    cwd: root, env: { ...env, LUMINA_SLIDESHOW_CASE: '__no_matching_synthetic_case__' },
    encoding: 'utf8', timeout: 15000
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, 'an unmatched case must fail, not pass without running a test');
  assert.match(result.stderr, /No slideshow cases matched/);
  assert.match(result.stdout, /fixture-browser-closed/);
});

test('consent revision parser orders only bounded revisions within one epoch', async () => {
  const { pathToFileURL } = require('node:url');
  const { parseConsentRevision, compareConsentRevisions } = await import(pathToFileURL(
    path.join(root, 'client/src/state/consentRevision.js')
  ).href);
  const a = '00000000-0000-4000-8000-000000000000';
  const b = '11111111-1111-4111-8111-111111111111';
  assert.equal(parseConsentRevision(a + ':1').sequence, 1n);
  assert.equal(compareConsentRevisions(a + ':9', a + ':10'), -1);
  assert.equal(compareConsentRevisions(a + ':10', a + ':9'), 1);
  assert.equal(compareConsentRevisions(a + ':10', a + ':10'), 0);
  assert.equal(compareConsentRevisions(a + ':10', b + ':10'), null);
  for (const invalid of [null, 123, '', 'opaque', a + ':0', a + ':01', a + ':-1', a + ':' + '9'.repeat(32)]) {
    assert.equal(parseConsentRevision(invalid), null);
    assert.equal(compareConsentRevisions(invalid, a + ':1'), null);
  }
});

test('metadata fixture restores test mode after cache cleanup failure', () => {
  const source = fs.readFileSync(path.join(root, 'run-tests.js'), 'utf8');
  const start = source.indexOf("assertTest('updateCachedMediaItemMetadata persists only changed cache projections outside test mode'");
  const end = source.indexOf("\n\nassertTest('legacy Google Photos cache rows", start);
  assert.ok(start >= 0 && end > start, 'metadata fixture is present');
  for (const priorCache of [null, 'prior synthetic cache']) {
    const env = { NODE_ENV: 'test', LUMINA_GOOGLE_PHOTOS_CACHE_PATH: 'synthetic-cache' };
    const cleanupFailure = new Error('synthetic cleanup failure');
    let existsCalls = 0, writes = 0;
    const filesystem = {
      existsSync: () => priorCache !== null || ++existsCalls > 1,
      readFileSync: () => priorCache,
      writeFileSync: () => { if (++writes > 1) throw cleanupFailure; },
      unlinkSync: () => { throw cleanupFailure; }
    };
    const context = {
      assert, fs: filesystem, process: { env }, assertTest: (_name, fn) => fn(),
      googlePhotosCache: { normalizeCachedMediaItem: item => item },
      buildGooglePhotoProxyUrl: () => '/synthetic-photo',
      googlePhotos: { updateCachedMediaItemMetadata: () => {
        if (env.NODE_ENV === 'test') return { loved: true };
        throw new Error('synthetic production-mode failure');
      } }
    };
    assert.throws(() => require('node:vm').runInNewContext(source.slice(start, end), context), error => error === cleanupFailure);
    assert.equal(env.NODE_ENV, 'test', 'fallible fixture cleanup must not disable later collection-write protection');
  }
});

test('core runner owns its temporary Google cache per invocation', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-core-owner-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const legacy = path.join(directory, 'lumina-google-photos-cache-test.json');
  const hook = path.join(directory, 'preload.cjs');
  fs.writeFileSync(legacy, 'unrelated fixture');
  fs.writeFileSync(hook, `
    const Module = require('node:module'), fs = require('node:fs'), path = require('node:path');
    const load = Module._load;
    Module._load = function(request, parent, ...rest) {
      if (request !== 'express' || parent?.filename !== process.argv[1]) return load.call(this, request, parent, ...rest);
      const cache = process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH;
      const owner = path.dirname(cache);
      if (owner !== process.env.TMPDIR && path.dirname(owner) === process.env.TMPDIR) {
        fs.writeFileSync(path.join(owner, 'synthetic-fixture'), 'test');
      }
      console.log(JSON.stringify({cache, owner, mode:fs.statSync(owner).mode & 0o777}));
      if (process.env.LUMINA_CORE_PROBE === 'throw') throw new Error('synthetic early failure');
      if (process.env.LUMINA_CORE_PROBE === 'cleanup-fail') fs.rmSync = () => { throw new Error('synthetic cleanup failure'); };
      process.exit(0);
    };
  `);
  const run = mode => spawnSync(process.execPath, ['--require', hook, path.join(root, 'run-tests.js')], {
    cwd: root, env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory, LUMINA_CORE_PROBE: mode }, encoding: 'utf8', timeout: 10000
  });
  const first = run('normal'), second = run('throw'), cleanupFailure = run('cleanup-fail');
  for (const result of [first, second, cleanupFailure]) {
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
  }
  const observations = [first, second, cleanupFailure].map(result => JSON.parse(result.stdout.trim()));
  assert.ok(observations.every(({owner}) => owner !== directory && path.dirname(owner) === directory), 'each cache belongs to a private child directory');
  assert.equal(new Set(observations.map(({owner}) => owner)).size, 3, 'each invocation has a distinct directory');
  if (process.platform !== 'win32') assert.ok(observations.every(({mode}) => mode === 0o700));
  assert.equal(first.status, 0, first.stderr);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /synthetic early failure/);
  assert.notEqual(cleanupFailure.status, 0, 'failed cleanup must be reported');
  assert.match(cleanupFailure.stderr, /Failed to remove temporary core test files/);
  assert.equal(fs.existsSync(observations[0].owner), false, 'normal exit cleans the owned directory');
  assert.equal(fs.existsSync(observations[1].owner), false, 'exception exit cleans the owned directory');
  assert.equal(fs.existsSync(observations[2].owner), true, 'failed cleanup leaves its owned directory visible');
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'unrelated fixture');
});


test('managed launcher preserves explicit owner requirement instead of silently delegating', t => {
  for (const flag of ['1', '', '0']) {
    for (const entry of ['launcher', 'npm-server']) {
      const f = fixture(t);
      const overrides = { LUMINA_TEST_SERVICE: 'present', LUMINA_REQUIRE_MANUAL_OWNER: flag };
      const result = entry === 'launcher' ? f.run('launch.sh', overrides) : f.runServer(overrides);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /owner requirement.*service/i);
      assert.equal(fs.existsSync(f.controlLog), false);
    }
  }
});

test('managed launcher preserves its own service owner requirement', t => {
  const f = fixture(t);
  const result = f.run('launch.sh', { LUMINA_TEST_SERVICE: 'present', INVOCATION_ID: 'fixture-invocation',
    LUMINA_TEST_SERVICE_INVOCATION: 'fixture-invocation', LUMINA_REQUIRE_MANUAL_OWNER: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /already listening on port 5000/);
  assert.equal(fs.existsSync(f.controlLog), false);
});


test('managed launcher passes its service owner requirement to the daemon', t => {
  const f = fixture(t), launcher = path.join(f.directory, 'launch.sh'), flagFile = path.join(f.directory, 'flag');
  fs.copyFileSync(path.join(root, 'launch.sh'), launcher);
  fs.writeFileSync(path.join(f.directory, '.nvmrc'), pin + '\n');
  fs.writeFileSync(path.join(f.bin, 'ss'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const result = spawnSync('bash', [launcher], { cwd: f.directory, encoding: 'utf8', timeout: 5000,
    env: { ...f.env, LUMINA_TEST_SERVICE: 'present', LUMINA_TEST_WORKDIR: fs.realpathSync(f.directory),
      INVOCATION_ID: 'fixture-invocation', LUMINA_TEST_SERVICE_INVOCATION: 'fixture-invocation',
      LUMINA_REQUIRE_MANUAL_OWNER: '1', LUMINA_TEST_FLAG_FILE: flagFile, XDG_RUNTIME_DIR: f.directory } });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 90, result.stderr);
  assert.equal(fs.readFileSync(flagFile, 'utf8'), '1');
  assert.equal(fs.existsSync(f.controlLog), false);
});
