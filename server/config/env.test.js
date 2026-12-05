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

for (const failure of ['partial-stage', 'rename']) {
  test(`environment save ${failure} preserves the prior dotenv file`, t => {
    const fail = Object.assign(new Error('synthetic file failure'), { code: 'EIO' });
    const h = fixture(t, failure === 'partial-stage' ? { writeFileSync: (file, data, options) => {
      fs.writeFileSync(file, String(data).slice(0, 5), options); throw fail;
    } } : { renameSync: () => { throw fail; } });
    fs.writeFileSync(h.filename, original, { mode: 0o600 });
    assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), error => error === fail);
    assert.equal(fs.readFileSync(h.filename, 'utf8'), original);
    assert.equal(h.fakeProcess.env.USEAPI_TOKEN, 'synthetic-new', 'existing pre-write in-memory semantics retained');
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
    assert.equal(h.fakeProcess.env.USEAPI_TOKEN, 'synthetic-new', 'existing in-memory ordering remains');
    assert.deepEqual(fs.readdirSync(h.dir).filter(name => name.endsWith('.tmp')), []);
  });
}


test('initial publication with failed stage cleanup is reported as unconfirmed', t => {
  const fail = Object.assign(new Error('synthetic cleanup failure'), { code: 'EIO' });
  const h = fixture(t, { rmSync: () => { throw fail; } });
  assert.throws(() => h.env.persistEnvVars({ USEAPI_TOKEN: 'synthetic-new' }), error => error === fail);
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
