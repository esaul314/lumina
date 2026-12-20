// Closed environment-file fixtures; no production dotenv, process.env or secrets.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const sourcePath = path.join(__dirname, 'env.js'), source = fs.readFileSync(sourcePath, 'utf8');
const original = 'LUMINA_WRITER_LOCK_FILE=/fixture/lock\nUSEAPI_TOKEN=synthetic-old\n';

function fixture(t, { writeFileSync, renameSync, rmSync } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-env-write-'));
  const filename = path.join(dir, '.env'), module = { exports: {} }, fakeProcess = { env: {} };
  fs.mkdirSync(path.join(dir, 'server/config'), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const io = { ...fs, ...(writeFileSync ? { writeFileSync } : {}), ...(renameSync ? { renameSync } : {}), ...(rmSync ? { rmSync } : {}) };
  const nativeRequire = createRequire(sourcePath);
  compileFunction(source, ['module', 'require', '__dirname', 'process'], { filename: sourcePath })(
    module, name => name === 'fs' ? io : name === 'dotenv' ? { config() {} } : nativeRequire(name),
    path.join(dir, 'server/config'), fakeProcess
  );
  return { dir, filename, env: module.exports, fakeProcess };
}

test('an active legacy vault is refused before environment settings are loaded', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-env-vault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'server/config'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env.vault'), 'synthetic encrypted data');
  const nativeRequire = createRequire(sourcePath), load = compileFunction(source,
    ['module', 'require', '__dirname', 'process'], { filename: sourcePath });
  let calls = 0;
  const invoke = env => load({ exports: {} }, name => name === 'dotenv' ? { config() { calls++; } } : nativeRequire(name),
    path.join(dir, 'server/config'), { env });
  assert.throws(() => invoke({ DOTENV_KEY: 'synthetic-key' }), /Encrypted \.env\.vault is no longer supported/);
  assert.equal(calls, 0);
  invoke({});
  assert.equal(calls, 1, 'an inactive vault must not prevent a plain .env load');
  fs.unlinkSync(path.join(dir, '.env.vault'));
  invoke({ DOTENV_KEY: 'synthetic-key' });
  assert.equal(calls, 2, 'a key without a vault must not prevent a plain .env load');
});

test('dotenv loading preserves inherited values and UTF-8 despite environment overrides', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-env-options-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.env'), 'LUMINA_SYNTHETIC=from-file\nLUMINA_UTF8=café\n');
  const script = `const assert = require('node:assert/strict');
    const fs = require('node:fs'), path = require('node:path');
    const { compileFunction } = require('node:vm'), { createRequire } = require('node:module');
    const [source, root] = process.argv.slice(1);
    compileFunction(fs.readFileSync(source, 'utf8'), ['module', 'require', '__dirname', 'process'], { filename: source })(
      { exports: {} }, createRequire(source), path.join(root, 'server/config'), process);
    assert.equal(process.env.LUMINA_SYNTHETIC, 'inherited');
    assert.equal(process.env.LUMINA_UTF8, 'café');`;
  const result = require('node:child_process').spawnSync(process.execPath, ['-e', script, sourcePath, dir], {
    encoding: 'utf8', env: { PATH: process.env.PATH, LUMINA_SYNTHETIC: 'inherited', DOTENV_OVERRIDE: 'true',
      DOTENV_ENCODING: 'latin1', DOTENV_FAST: 'true', DOTENV_DEBUG: 'true' }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

for (const failure of ['partial-stage', 'rename']) {
  test(`environment save ${failure} preserves the prior dotenv file`, t => {
    const fail = Object.assign(new Error('synthetic file failure'), { code: 'EIO' });
    const h = fixture(t, failure === 'partial-stage' ? { writeFileSync: (file, data, options) => {
      fs.writeFileSync(file, String(data).slice(0, 5), options); throw fail;
    } } : { renameSync: () => { throw fail; } });
    fs.writeFileSync(h.filename, original, { mode: 0o600 });
    assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), error => error === fail);
    assert.equal(fs.readFileSync(h.filename, 'utf8'), original);
    assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
    assert.deepEqual(fs.readdirSync(h.dir).filter(name => name.endsWith('.tmp')), []);
  });
}

test('environment save keeps unrelated keys and publishes a private file', t => {
  const h = fixture(t); fs.writeFileSync(h.filename, original, { mode: 0o600 });
  h.env.persistEnvVars({ USEAPI_TOKEN: '  synthetic-new #1  ' });
  const parsed = require('dotenv').parse(fs.readFileSync(h.filename));
  assert.equal(parsed.LUMINA_WRITER_LOCK_FILE, '/fixture/lock');
  assert.equal(parsed.USEAPI_TOKEN, 'synthetic-new #1');
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, 'synthetic-new #1');
  assert.equal(fs.statSync(h.filename).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(h.dir).filter(name => name.endsWith('.tmp')), []);
});

test('environment replacement treats dollar sequences as literal values', t => {
  const prefix = 'BEFORE=synthetic-before\n', suffix = 'AFTER=synthetic-after\n';
  const cases = ['literal$$value', 'literal$&value', "literal$'value", 'literal$' + String.fromCharCode(96) + 'value'];
  for (const value of cases) {
    const h = fixture(t);
    fs.writeFileSync(h.filename, prefix + 'GOOGLE_REFRESH_TOKEN=synthetic-old\n' + suffix, { mode: 0o600 });
    h.env.persistEnvVars({ GOOGLE_REFRESH_TOKEN: value });
    const actual = fs.readFileSync(h.filename, 'utf8');
    assert.equal(actual, prefix + 'GOOGLE_REFRESH_TOKEN=' + JSON.stringify(value) + '\n' + suffix);
    const parsed = require('dotenv').parse(actual);
    assert.equal(parsed.GOOGLE_REFRESH_TOKEN, value);
    assert.equal(parsed.BEFORE, 'synthetic-before');
    assert.equal(parsed.AFTER, 'synthetic-after');
    assert.equal(h.fakeProcess.env.GOOGLE_REFRESH_TOKEN, value);
    const appended = h.env.upsertEnvVarInContent(prefix + suffix, 'GOOGLE_REFRESH_TOKEN', value);
    assert.equal(require('dotenv').parse(appended).GOOGLE_REFRESH_TOKEN, value);
  }
});

test('Google grant persists the exact synthetic dollar token through the real settings owner', async t => {
  const h = fixture(t);
  const initial = [
    'GOOGLE_CLIENT_ID=synthetic-client', 'GOOGLE_CLIENT_SECRET=synthetic-secret',
    'GOOGLE_REFRESH_TOKEN=synthetic-old', 'UNRELATED=synthetic-neighbor', ''
  ].join(String.fromCharCode(10));
  fs.writeFileSync(h.filename, initial, { mode: 0o600 });
  Object.assign(h.fakeProcess.env, {
    GOOGLE_CLIENT_ID: 'synthetic-client', GOOGLE_CLIENT_SECRET: 'synthetic-secret',
    GOOGLE_REFRESH_TOKEN: 'synthetic-old'
  });

  const servicePath = path.join(__dirname, '../services/googlePhotos.js');
  const nativeRequire = createRequire(servicePath), moduleFixture = { exports: {} };
  const nextToken = 'synthetic$$value$&tail';
  const fakeFs = { existsSync: () => true };
  const fakeSharp = { concurrency() {}, cache() {} };
  const syntheticFetch = async () => ({ ok: true, json: async () => ({
    access_token: 'synthetic-access', refresh_token: nextToken, expires_in: 3600
  }) });
  compileFunction(fs.readFileSync(servicePath, 'utf8'),
    ['module', 'require', '__dirname', 'process', 'fetch', 'console', 'setTimeout', 'clearTimeout'],
    { filename: servicePath })(moduleFixture,
    name => name === 'fs' ? fakeFs : name === 'sharp' ? fakeSharp
      : name === '../config/env.js' ? h.env : nativeRequire(name),
    path.dirname(servicePath), { env: { NODE_ENV: 'test' } }, syntheticFetch,
    { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout);

  const granted = await moduleFixture.exports.exchangeGoogleCode('synthetic-code', 'https://example.invalid/callback');
  const saved = require('dotenv').parse(fs.readFileSync(h.filename));
  assert.equal(granted.refreshToken, nextToken);
  assert.equal(saved.GOOGLE_REFRESH_TOKEN, nextToken);
  assert.equal(h.fakeProcess.env.GOOGLE_REFRESH_TOKEN, nextToken);
  assert.equal(saved.UNRELATED, 'synthetic-neighbor');
  assert.equal(fs.statSync(h.filename).mode & 0o077, 0);
});

test('environment save creates a private file and refuses linked targets', t => {
  const h = fixture(t); h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic' });
  assert.equal(fs.statSync(h.filename).mode & 0o077, 0);
  const outside = path.join(h.dir, 'outside'); fs.writeFileSync(outside, original, { mode: 0o600 });
  fs.unlinkSync(h.filename); fs.symlinkSync(outside, h.filename);
  assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'must-not-write' }), /unsafe/i);
  assert.equal(fs.readFileSync(outside, 'utf8'), original);
  fs.unlinkSync(h.filename); fs.linkSync(outside, h.filename);
  assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'must-not-write' }), /unsafe/i);
  assert.equal(fs.readFileSync(outside, 'utf8'), original);
});

test('SIGKILL after staging retains the prior file and leaves only a private stage', t => {
  const { spawnSync } = require('node:child_process'), h = fixture(t);
  fs.writeFileSync(h.filename, original, { mode: 0o600 });
  const script = `const fs=require('node:fs'),path=require('node:path'),{compileFunction}=require('node:vm'),{createRequire}=require('node:module');
    const [source,root]=process.argv.slice(1),nativeRequire=createRequire(source),moduleFixture={exports:{}};
    const injected={...fs,writeFileSync:(file,data,options)=>{fs.writeFileSync(file,data,options);process.kill(process.pid,'SIGKILL');}};
    compileFunction(fs.readFileSync(source,'utf8'),['module','require','__dirname','process'],{filename:source})(moduleFixture,
      name=>name==='fs'?injected:name==='dotenv'?{config(){}}:nativeRequire(name),path.join(root,'server/config'),{env:{}});
    moduleFixture.exports.persistEnvVars({USEAPI_TOKEN:'synthetic-new'});`;
  const child = spawnSync(process.execPath, ['-e', script, sourcePath, h.dir], { timeout: 5000, stdio: 'ignore' });
  assert.equal(child.signal, 'SIGKILL');
  assert.equal(fs.readFileSync(h.filename, 'utf8'), original);
  const stages = fs.readdirSync(h.dir).filter(name => name.startsWith('.env.') && name.endsWith('.tmp'));
  assert.equal(stages.length, 1);
  assert.equal(fs.statSync(path.join(h.dir, stages[0])).mode & 0o077, 0);
});


test('environment save does not replace an unwritable existing file', { skip: process.getuid?.() === 0 }, t => {
  const h = fixture(t); fs.writeFileSync(h.filename, original, { mode: 0o600 }); fs.chmodSync(h.filename, 0o400);
  assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), { code: 'EACCES' });
  assert.equal(fs.readFileSync(h.filename, 'utf8'), original);
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
});

for (const target of ['file', 'symlink']) {
  test(`environment initial creation refuses a competing ${target}`, t => {
    let h;
    const competing = 'OTHER_WRITER=synthetic\n';
    h = fixture(t, { writeFileSync: (file, data, options) => {
      fs.writeFileSync(file, data, options);
      const script = `const fs=require('node:fs'),[kind,file,outside,text]=process.argv.slice(1);
        if(kind==='file')fs.writeFileSync(file,text,{mode:0o600,flag:'wx'});
        else {fs.writeFileSync(outside,text,{mode:0o600,flag:'wx'});fs.symlinkSync(outside,file);}`;
      const child = require('node:child_process').spawnSync(process.execPath,
        ['-e', script, target, h.filename, path.join(h.dir, 'outside'), competing], { timeout: 5000, encoding: 'utf8' });
      assert.equal(child.status, 0, child.stderr);
    } });
    assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(h.filename, 'utf8'), competing);
    if (target === 'symlink') assert.equal(fs.lstatSync(h.filename).isSymbolicLink(), true);
    assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
    assert.deepEqual(fs.readdirSync(h.dir).filter(name => name.endsWith('.tmp')), []);
  });
}


test('initial publication with failed stage cleanup is reported as unconfirmed', t => {
  const fail = Object.assign(new Error('synthetic cleanup failure'), { code: 'EIO' });
  const h = fixture(t, { rmSync: () => { throw fail; } });
  assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), { code: 'PUBLICATION_UNCERTAIN' });
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
  assert.equal(require('dotenv').parse(fs.readFileSync(h.filename)).USEAPI_TOKEN, 'synthetic-new');
  const stages = fs.readdirSync(h.dir).filter(name => name.startsWith('.env.') && name.endsWith('.tmp'));
  assert.equal(stages.length, 1);
  assert.equal(fs.statSync(h.filename).nlink, 2);
  assert.equal(fs.statSync(path.join(h.dir, stages[0])).mode & 0o077, 0);
  assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'retry' }), /unsafe/i);
  // A trusted operator can recover the exact owned stage; no automatic cleanup race.
  fs.unlinkSync(path.join(h.dir, stages[0]));
  h.env.persistEnvVars({ USEAPI_TOKEN: 'retry' });
  assert.equal(require('dotenv').parse(fs.readFileSync(h.filename)).USEAPI_TOKEN, 'retry');
});

test("real dispatcher preserves flags and environment after uncertain publication until inspected recovery", async t => {
  const { createDomainDispatcher } = require("../domain/dispatch.js");
  let cleanupFails = true;
  const h = fixture(t, { rmSync: (...args) => {
    if (cleanupFails) throw Object.assign(new Error("synthetic cleanup failure"), { code: "EIO" });
    return fs.rmSync(...args);
  } });
  const state = { hasUseApiToken: false }, events = [];
  const dispatcher = createDomainDispatcher({ state, collections: {}, io: { emit: (...args) => events.push(args) },
    persistCollections() {}, persistEnvVars: h.env.persistEnvVars });
  const command = { type: "save-env-secret", payload: { envKey: "USEAPI_TOKEN", runtimeFlag: "hasUseApiToken", value: "synthetic-new" } };
  await assert.rejects(dispatcher.dispatchCommand(command), { code: "PUBLICATION_UNCERTAIN" });
  assert.equal(state.hasUseApiToken, false);
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
  assert.deepEqual(events, []);
  assert.equal(require("dotenv").parse(fs.readFileSync(h.filename)).USEAPI_TOKEN, "synthetic-new");
  await assert.rejects(dispatcher.dispatchCommand(command), /unsafe/i);
  const stages = fs.readdirSync(h.dir).filter(name => name.startsWith(".env.") && name.endsWith(".tmp"));
  assert.equal(stages.length, 1);
  assert.equal(fs.statSync(h.filename).ino, fs.statSync(path.join(h.dir, stages[0])).ino);
  cleanupFails = false;
  fs.unlinkSync(path.join(h.dir, stages[0])); // Explicit fixture-owner recovery, never automatic link removal.
  await dispatcher.dispatchCommand(command);
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, "synthetic-new");
  assert.equal(state.hasUseApiToken, true);
  assert.equal(fs.statSync(h.filename).nlink, 1);
});

test("real dispatcher preserves existing settings and retries after staging failure", async t => {
  const { createDomainDispatcher } = require("../domain/dispatch.js");
  let failing = true;
  const h = fixture(t, { writeFileSync: (...args) => {
    if (failing) throw Object.assign(new Error("synthetic stage failure"), { code: "EIO" });
    return fs.writeFileSync(...args);
  } });
  fs.writeFileSync(h.filename, original, { mode: 0o600 });
  const state = { hasUseApiToken: false }, events = [];
  const dispatcher = createDomainDispatcher({ state, collections: {}, io: { emit: (...args) => events.push(args) },
    persistCollections() {}, persistEnvVars: h.env.persistEnvVars });
  const command = { type: "save-env-secret", payload: { envKey: "USEAPI_TOKEN", runtimeFlag: "hasUseApiToken", value: "synthetic-new" } };
  await assert.rejects(dispatcher.dispatchCommand(command), { code: "EIO" });
  assert.equal(fs.readFileSync(h.filename, "utf8"), original);
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
  assert.equal(state.hasUseApiToken, false);
  assert.deepEqual(events, []);
  failing = false;
  await dispatcher.dispatchCommand(command);
  assert.equal(state.hasUseApiToken, true);
  const parsed = require("dotenv").parse(fs.readFileSync(h.filename));
  assert.equal(parsed.USEAPI_TOKEN, "synthetic-new");
  assert.equal(parsed.LUMINA_WRITER_LOCK_FILE, "/fixture/lock");
});

test('initial publication succeeds when cleanup retry succeeds', t => {
  let attempts = 0;
  const h = fixture(t, { rmSync: (...args) => {
    if (++attempts === 1) throw Object.assign(new Error('synthetic cleanup failure'), { code: 'EIO' });
    return fs.rmSync(...args);
  } });
  h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' });
  assert.equal(attempts, 2);
  assert.equal(h.fakeProcess.env.USEAPI_TOKEN, 'synthetic-new');
  assert.equal(require('dotenv').parse(fs.readFileSync(h.filename)).USEAPI_TOKEN, 'synthetic-new');
  assert.equal(fs.statSync(h.filename).nlink, 1);
  assert.deepEqual(fs.readdirSync(h.dir).filter(name => name.endsWith('.tmp')), []);
});

for (const kind of ['symlink', 'hardlink']) {
  test(`environment save refuses existing ${kind} without changing either name`, t => {
    const h = fixture(t), other = path.join(h.dir, 'linked');
    fs.writeFileSync(other, original, { mode: 0o600 });
    if (kind === 'symlink') fs.symlinkSync(other, h.filename);
    else fs.linkSync(other, h.filename);
    assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), /Unsafe environment file/);
    assert.equal(fs.readFileSync(other, 'utf8'), original);
    assert.equal(fs.readFileSync(h.filename, 'utf8'), original);
    assert.equal(h.fakeProcess.env.USEAPI_TOKEN, undefined);
    assert.equal(fs.lstatSync(h.filename).isSymbolicLink(), kind === 'symlink');
    if (kind === 'hardlink') assert.equal(fs.statSync(other).nlink, 2);
    assert.deepEqual(fs.readdirSync(h.dir).filter(name => name.endsWith('.tmp')), []);
  });
}

test('restart preserves linked settings compatibility and retained stages', t => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-env-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(dir, '.env'), stage = path.join(dir, '.env.synthetic.tmp');
  const script = `const fs=require('node:fs'),path=require('node:path'),{compileFunction}=require('node:vm'),{createRequire}=require('node:module');
    const [source,root]=process.argv.slice(1),req=createRequire(source),m={exports:{}};
    try { compileFunction(fs.readFileSync(source,'utf8'),['module','require','__dirname','process'],{filename:source})(m,req,path.join(root,'server/config'),process);
      console.log('STARTED',process.env.LUMINA_RESTART_FIXTURE || 'absent'); }
    catch(e) { console.error(e.message); process.exitCode=42; }`;
  const start = (inherited = {}) => spawnSync(process.execPath, ['-e', script, sourcePath, dir], {
    env: { PATH: process.env.PATH, ...inherited }, encoding: 'utf8', timeout: 5000
  });
  let child = start(); assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /STARTED absent/);
  const killedWriter = `const fs=require('node:fs'),path=require('node:path'),{compileFunction}=require('node:vm'),{createRequire}=require('node:module');
    const [source,root]=process.argv.slice(1),req=createRequire(source),m={exports:{}};
    const io={...fs,linkSync:(a,b)=>{fs.linkSync(a,b);process.kill(process.pid,'SIGKILL');}};
    compileFunction(fs.readFileSync(source,'utf8'),['module','require','__dirname','process'],{filename:source})(m,
      name=>name==='fs'?io:name==='dotenv'?{config(){}}:req(name),path.join(root,'server/config'),{env:{}});
    m.exports.persistEnvVars({LUMINA_RESTART_FIXTURE:'synthetic-published'});`;
  // atomicFile owns its own fs dependency, so inject link through that dependency too.
  const writer = spawnSync(process.execPath, ['-e', killedWriter.replace("name==='fs'?io:name==='dotenv'?{config(){}}:req(name)",
    "name==='fs'?io:name==='dotenv'?{config(){}}:name==='./atomicFile.js'?{writeAtomicFile:(p,s,_fs,o)=>req(name).writeAtomicFile(p,s,io,o)}:req(name)"), sourcePath, dir], { timeout: 5000, stdio: 'ignore' });
  assert.equal(writer.signal, 'SIGKILL');
  child = start(); assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /STARTED synthetic-published/);
  const retained = fs.readdirSync(dir).filter(name => /^\.env\..*\.tmp$/.test(name));
  assert.equal(retained.length, 1); assert.equal(fs.statSync(filename).nlink, 2);
  assert.equal(fs.readFileSync(path.join(dir, retained[0]), 'utf8'), fs.readFileSync(filename, 'utf8'));
  fs.unlinkSync(path.join(dir, retained[0]));
  child = start(); assert.equal(child.status, 0); assert.match(child.stdout, /STARTED synthetic-published/);
  fs.unlinkSync(filename);
  fs.writeFileSync(filename, 'LUMINA_RESTART_FIXTURE=synthetic-file\n', { mode: 0o600 });
  child = start(); assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /STARTED synthetic-file/);
  child = start({ LUMINA_RESTART_FIXTURE: 'synthetic-inherited' });
  assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /STARTED synthetic-inherited/);
  // Retained publication link and ordinary links load without removing either name.
  fs.linkSync(filename, stage);
  child = start(); assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /STARTED synthetic-file/);
  assert.equal(fs.statSync(filename).nlink, 2);
  assert.equal(fs.readFileSync(stage, 'utf8'), fs.readFileSync(filename, 'utf8'));
  fs.unlinkSync(stage);
  fs.renameSync(filename, stage); fs.symlinkSync(stage, filename);
  child = start(); assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /STARTED synthetic-file/);
  assert.equal(fs.lstatSync(filename).isSymbolicLink(), true);
});


// A present but unreadable project environment is not an unconfigured installation.
test('dotenv admission refuses read errors other than a missing file', () => {
  const nativeRequire = createRequire(sourcePath);
  const load = result => compileFunction(source, ['module', 'require', '__dirname', 'process'], { filename: sourcePath })(
    { exports: {} }, name => name === 'dotenv' ? { config: () => result } : nativeRequire(name),
    '/fixture/server/config', { env: {} }
  );
  const denied = Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
  const missing = Object.assign(new Error('fixture absent'), { code: 'ENOENT' });
  assert.throws(() => load({ error: denied }), /project environment.*read/i);
  assert.doesNotThrow(() => load({ error: missing }), 'an environment-only installation is still supported');
});


test('dotenv admission refuses a dangling project environment link', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-dangling-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'server/config'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'missing-target'), path.join(dir, '.env'));
  const nativeRequire = createRequire(sourcePath), module = { exports: {} };
  const dotenv = { config: options => require('dotenv').config({ ...options, processEnv: {}, quiet: true }) };
  const load = () => compileFunction(source, ['module', 'require', '__dirname', 'process'], { filename: sourcePath })(
    module, name => name === 'dotenv' ? dotenv : nativeRequire(name), path.join(dir, 'server/config'), { env: {} }
  );
  assert.throws(load, /project environment.*read/i);
});
