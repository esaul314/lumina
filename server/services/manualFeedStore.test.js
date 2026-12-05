const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync, backup } = require('node:sqlite');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { initializeManualFeedStore, decodeCreate } = require('./manualFeedStore.js');

const requestId = '75f2a975-826c-4cb2-8813-f30c94ff7031';
const allowFixtureSources = () => true;
const sample = () => ({ requestId, name: '  Scenic Set  ', members: [
  { source: 'local', id: 'local-1' }, { source: 'google', id: 'google-1' }
] });
const fixture = t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, store: initializeManualFeedStore(db) };
};

test('creation persists ordered source-qualified references disabled; identical retry reconciles', t => {
  const { store } = fixture(t), input = sample(), before = structuredClone(input);
  const created = store.create(input, allowFixtureSources), retry = store.create(input, allowFixtureSources);
  assert.equal(created.name, 'Scenic Set');
  assert.equal(created.playbackEnabled, false);
  assert.equal(created.reconciled, false);
  assert.deepEqual(retry, { ...created, reconciled: true });
  assert.deepEqual(store.read(created.id), { id: created.id, name: created.name, playbackEnabled: false, members: input.members });
  assert.deepEqual(input, before);
  assert.equal(store.read('missing'), null);
});

test('same request ID with changed content and normalized name collisions fail without changing the first feed', t => {
  const { store } = fixture(t), input = sample(), created = store.create(input, allowFixtureSources), saved = store.read(created.id);
  assert.throws(() => store.create({ ...input, members: [{ source: 'local', id: 'different' }] }, allowFixtureSources), /conflicts/);
  assert.throws(() => store.create({ ...input, requestId: '1d850243-3496-41ed-872b-33845b0980e2', name: 'SCENIC SET' }, allowFixtureSources), { code: 'name-conflict' });
  assert.deepEqual(store.read(created.id), saved);
  assert.equal(store.create(input, allowFixtureSources).id, created.id);
});

test('invalid requests never create feeds or members', t => {
  const { db, store } = fixture(t), base = sample();
  const invalid = [null, {}, { ...base, name: '  ' }, { ...base, name: 'x'.repeat(81) },
    { ...base, name: 'bad\nname' }, { ...base, requestId: 'bad' },
    { ...base, requestId: { toString: () => assert.fail('must not coerce') } }, { ...base, members: [] },
    { ...base, members: Array(201).fill(base.members[0]) },
    { ...base, members: [base.members[0], base.members[0]] },
    { ...base, members: [{ source: 'local', id: ' x' }] },
    { ...base, members: [{ source: 'unknown', id: 'x' }] },
    { ...base, members: [{ source: 'local', id: 'x', url: 'not-identity' }] }];
  for (const value of invalid) {
    assert.equal(decodeCreate(value), null);
    assert.throws(() => store.create(value, allowFixtureSources), /Invalid manual feed request/);
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feeds').get().count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feed_members').get().count, 0);
});

test('a later member failure rolls back the feed and earlier members', t => {
  const { db, store } = fixture(t);
  db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON manual_feed_members WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT, 'injected member failure'); END;");
  assert.throws(() => store.create(sample(), allowFixtureSources), /injected member failure/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feeds').get().count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feed_members').get().count, 0);
  db.exec('DROP TRIGGER reject_second');
  assert.equal(store.create(sample(), allowFixtureSources).reconciled, false);
});

test('refuses an unknown database version or nonempty unowned database', t => {
  const first = new DatabaseSync(':memory:'), second = new DatabaseSync(':memory:'), third = new DatabaseSync(':memory:');
  t.after(() => { first.close(); second.close(); third.close(); });
  first.exec('PRAGMA user_version = 42');
  second.exec('CREATE TABLE unrelated (id INTEGER)');
  third.exec('CREATE VIEW unrelated AS SELECT 1 AS id');
  assert.throws(() => initializeManualFeedStore(first), /Unsupported/);
  assert.throws(() => initializeManualFeedStore(second), /not empty/);
  assert.throws(() => initializeManualFeedStore(third), /not empty/);
});


test('two database owners serialize and an identical retry observes the committed feed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-owner-'));
  const file = path.join(dir, 'fixture.db');
  const first = new DatabaseSync(file), second = new DatabaseSync(file);
  t.after(() => { first.close(); second.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  first.exec('PRAGMA busy_timeout = 0');
  second.exec('PRAGMA busy_timeout = 0');
  const a = initializeManualFeedStore(first), b = initializeManualFeedStore(second);
  first.exec('BEGIN IMMEDIATE');
  assert.throws(() => b.create(sample(), allowFixtureSources), /locked|busy/i);
  first.exec('ROLLBACK');
  const created = a.create(sample(), allowFixtureSources);
  assert.deepEqual(b.create(sample(), allowFixtureSources), { ...created, reconciled: true });
  assert.deepEqual(b.read(created.id).members, sample().members);
});


test('reconstructed feed references resolve by source and do not expose source metadata', t => {
  const { resolveManualMembers } = require('../domain/manualFeedIdentity.js');
  const { store } = fixture(t), created = store.create(sample(), allowFixtureSources);
  const feed = store.read(created.id);
  const owners = {
    local: { status: 'available', collections: { Renamed: [{ localReferenceId: 'local-1', comment: 'PRIVATE' }] } },
    google: { status: 'available', items: [] }
  };
  const resolved = resolveManualMembers(feed.members, owners);
  assert.deepEqual(resolved.map(row => row.status), ['resolved', 'missing']);
  assert.deepEqual(resolved[0].observation, { pool: 'Renamed', position: 0 });
  assert(!JSON.stringify(resolved).includes('PRIVATE'));
});

test('a failed schema initialization rolls back its partial schema', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const failure = new Error('injected schema failure');
  const adapter = {
    prepare: db.prepare.bind(db),
    exec(sql) {
      if (sql.includes('CREATE TABLE manual_feeds')) {
        db.exec('CREATE TABLE partial_fixture (id INTEGER)');
        throw failure;
      }
      return db.exec(sql);
    }
  };
  assert.throws(() => initializeManualFeedStore(adapter), error => error === failure);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), []);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
  assert.equal(db.prepare('PRAGMA application_id').get().application_id, 0);
  assert.equal(initializeManualFeedStore(db).create(sample(), allowFixtureSources).reconciled, false);
});


test('the expected marker alone cannot authorize missing constraints or extra schema', t => {
  const fake = new DatabaseSync(':memory:'), valid = new DatabaseSync(':memory:');
  t.after(() => { fake.close(); valid.close(); });
  fake.exec(`PRAGMA application_id = 0x4c4d4644; PRAGMA user_version = 1;
    CREATE TABLE manual_feeds (id TEXT, name TEXT, name_key TEXT, request_id TEXT, request_hash TEXT, playback_enabled INTEGER);
    CREATE TABLE manual_feed_members (feed_id TEXT, ordinal INTEGER, source TEXT, source_id TEXT);`);
  assert.throws(() => initializeManualFeedStore(fake), /Unsupported manual feed database schema/);
  const owner = initializeManualFeedStore(valid), created = owner.create(sample(), allowFixtureSources);
  valid.exec('CREATE VIEW unexpected AS SELECT id FROM manual_feeds');
  assert.throws(() => initializeManualFeedStore(valid), /Unsupported manual feed database schema/);
  assert.equal(owner.read(created.id).name, 'Scenic Set', 'refusal does not alter saved data');
  valid.exec('DROP VIEW unexpected');
  assert.equal(initializeManualFeedStore(valid).read(created.id).name, 'Scenic Set');
});

test('an existing transaction that prevents enabling foreign keys fails closed', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.exec('ROLLBACK'); db.close(); });
  db.exec('PRAGMA foreign_keys = OFF; BEGIN');
  assert.throws(() => initializeManualFeedStore(db), /foreign keys unavailable/);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), []);
});

test('a lost response after an actual commit reconciles without creating another feed', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const failure = new Error('injected lost commit acknowledgement');
  let loseNextCommit = false;
  const adapter = {
    prepare: db.prepare.bind(db),
    exec(sql) {
      const result = db.exec(sql);
      if (sql === 'COMMIT' && loseNextCommit) {
        loseNextCommit = false;
        throw failure;
      }
      return result;
    }
  };
  const store = initializeManualFeedStore(adapter);
  loseNextCommit = true;
  assert.throws(() => store.create(sample(), allowFixtureSources), error => error === failure);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feeds').get().count, 1);
  const retry = store.create(sample(), allowFixtureSources);
  assert.equal(retry.reconciled, true);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feeds').get().count, 1);
  assert.deepEqual(store.read(retry.id).members, sample().members);
});

for (const marked of [false, true]) {
  test(`an independent ${marked ? 'marked' : 'unmarked'} owner claiming an empty database is never modified`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-init-race-'));
    const file = path.join(dir, 'fixture.db');
    const first = new DatabaseSync(file), second = new DatabaseSync(file);
    t.after(() => { first.close(); second.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    let interleaved = false;
    const adapter = {
      prepare: first.prepare.bind(first),
      exec(sql) {
        if (sql === 'BEGIN IMMEDIATE' && !interleaved) {
          second.exec('CREATE TABLE other_owner (id INTEGER); INSERT INTO other_owner VALUES (42)');
          if (marked) second.exec('PRAGMA application_id = 23; PRAGMA user_version = 7');
          interleaved = true;
        }
        return first.exec(sql);
      }
    };
    assert.throws(() => initializeManualFeedStore(adapter), /not empty|changed|schema/);
    assert.equal(interleaved, true);
    assert.equal(second.prepare('SELECT id FROM other_owner').get().id, 42);
    assert.deepEqual(second.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name), ['other_owner']);
    assert.equal(second.prepare('PRAGMA application_id').get().application_id, marked ? 23 : 0);
    assert.equal(second.prepare('PRAGMA user_version').get().user_version, marked ? 7 : 0);
  });
}


test('private SQLite backup restores feed identity and retry without overwriting later live data', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-backup-'));
  const livePath = path.join(dir, 'live.sqlite'), backupPath = path.join(dir, 'backup.sqlite');
  const restorePath = path.join(dir, 'restore.sqlite');
  for (const file of [livePath, backupPath, restorePath]) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const live = new DatabaseSync(livePath);
  let snapshot, restored;
  t.after(() => {
    if (restored) restored.close();
    if (snapshot) snapshot.close();
    live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
  const owner = initializeManualFeedStore(live), first = owner.create(sample(), allowFixtureSources);
  await backup(live, backupPath);
  const laterInput = { ...sample(), requestId: '1d850243-3496-41ed-872b-33845b0980e2', name: 'Later Feed' };
  const later = owner.create(laterInput, allowFixtureSources);
  snapshot = new DatabaseSync(backupPath);
  assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  await backup(snapshot, restorePath);
  restored = new DatabaseSync(restorePath);
  const recovered = initializeManualFeedStore(restored);
  assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(recovered.read(first.id).members, sample().members);
  assert.deepEqual(recovered.create(sample(), allowFixtureSources), { ...first, reconciled: true });
  assert.equal(recovered.read(later.id), null, 'backup cannot invent later live changes');
  assert.equal(owner.read(later.id).name, 'Later Feed', 'isolated restore does not change the live owner');
  for (const file of [livePath, livePath + '-wal', livePath + '-shm', backupPath, restorePath]) {
    assert.equal(fs.statSync(file).mode & 0o077, 0, 'private fixture and sidecars remain inaccessible to other users');
  }
});

test('private owner creates mode-0600 database and reopens the same membership', t => {
  const { openPrivateManualFeedStore } = require('./manualFeedStore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-private-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = openPrivateManualFeedStore(dir);
  const created = first.create(sample(), allowFixtureSources);
  first.close(); first.close();
  const file = path.join(dir, 'manual-feeds.sqlite3');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const second = openPrivateManualFeedStore(dir);
  try {
    assert.deepEqual(second.read(created.id).members, sample().members);
    assert.equal(second.create(sample(), allowFixtureSources).reconciled, true);
  } finally { second.close(); }
});

test('private owner refuses unsafe directories without changing their permissions', t => {
  const { openPrivateManualFeedStore } = require('./manualFeedStore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-dir-'));
  const link = dir + '-link';
  t.after(() => { fs.chmodSync(dir, 0o700); fs.rmSync(link, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.throws(() => openPrivateManualFeedStore('relative'), /Unsafe/);
  assert.throws(() => openPrivateManualFeedStore(path.join(dir, 'missing')), /ENOENT/);
  fs.symlinkSync(dir, link);
  assert.throws(() => openPrivateManualFeedStore(link), /Unsafe/);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => openPrivateManualFeedStore(dir), /Unsafe/);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(dir), []);
});

for (const kind of ['symlink', 'hardlink', 'public-file', 'directory', 'wal-symlink', 'wal-hardlink', 'wal-public']) {
  test(`private owner refuses ${kind} without changing the outside sentinel`, t => {
    const { openPrivateManualFeedStore } = require('./manualFeedStore.js');
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-path-'));
    const dir = path.join(parent, 'private'), sentinel = path.join(parent, 'outside'), file = path.join(dir, 'manual-feeds.sqlite3');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(sentinel, 'outside-data', { mode: 0o600 });
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    if (kind === 'symlink') fs.symlinkSync(sentinel, file);
    if (kind === 'hardlink') fs.linkSync(sentinel, file);
    if (kind === 'public-file') { fs.writeFileSync(file, 'unowned'); fs.chmodSync(file, 0o644); }
    if (kind === 'directory') fs.mkdirSync(file);
    if (kind === 'wal-symlink') fs.symlinkSync(sentinel, file + '-wal');
    if (kind === 'wal-hardlink') fs.linkSync(sentinel, file + '-wal');
    if (kind === 'wal-public') { fs.writeFileSync(file + '-wal', 'unowned'); fs.chmodSync(file + '-wal', 0o644); }
    assert.throws(() => openPrivateManualFeedStore(dir), error => kind === 'symlink' ? error.code === 'ELOOP'
      : kind === 'directory' ? error.code === 'EISDIR' : /Unsafe manual feed file/.test(error.message));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside-data');
    if (kind === 'public-file') assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  });
}

test('private owner closes descriptors and releases SQLite after schema refusal', { skip: process.platform !== 'linux' }, t => {
  const { openPrivateManualFeedStore } = require('./manualFeedStore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-refusal-'));
  const file = path.join(dir, 'manual-feeds.sqlite3');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  db.exec('PRAGMA application_id = 42; PRAGMA user_version = 1');
  db.close();
  const handles = () => fs.readdirSync('/proc/self/fd').flatMap(entry => {
    try { return fs.readlinkSync('/proc/self/fd/' + entry) === file ? [entry] : []; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
  const before = handles().length;
  assert.throws(() => openPrivateManualFeedStore(dir), /Unsupported/);
  assert.equal(handles().length, before, 'refusal does not retain a database descriptor');
  const probe = new DatabaseSync(file);
  try {
    probe.exec('BEGIN IMMEDIATE; ROLLBACK');
    assert.equal(probe.prepare('PRAGMA application_id').get().application_id, 42);
  } finally { probe.close(); }
});


test('omitting the trusted synchronous source validator fails before any insert', t => {
  const { db, store } = fixture(t);
  assert.throws(() => store.create(sample()), /Invalid manual feed validator/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feeds').get().count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM manual_feed_members').get().count, 0);
});

test('bounded summary listing reports truncation without reference IDs or request metadata', t => {
  const { db, store } = fixture(t);
  assert.deepEqual(store.list(), { feeds: [], complete: true });
  const insert = db.prepare('INSERT INTO manual_feeds (id, name, name_key, request_id, request_hash) VALUES (?, ?, ?, ?, ?)');
  const member = db.prepare('INSERT INTO manual_feed_members (feed_id, ordinal, source, source_id) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  for (let i = 200; i >= 0; i--) {
    const suffix = String(i).padStart(3, '0');
    insert.run('id-' + suffix, 'Name ' + suffix, 'name ' + suffix, 'request-' + suffix, 'private-hash-' + suffix);
    member.run('id-' + suffix, 0, 'google', 'PRIVATE-REFERENCE-' + suffix);
  }
  db.exec('COMMIT');
  const result = store.list();
  assert.equal(result.complete, false);
  assert.equal(result.feeds.length, 200);
  assert.deepEqual(result.feeds[0], { id: 'id-000', name: 'Name 000', playbackEnabled: false, memberCount: 1 });
  assert.equal(result.feeds.at(-1).id, 'id-199');
  assert(!JSON.stringify(result).includes('PRIVATE-REFERENCE'));
  assert(!JSON.stringify(result).includes('private-hash'));
  assert(!JSON.stringify(result).includes('request-'));
});

test('read refuses malformed or gapped persisted references rather than silently shortening a feed', t => {
  const { db, store } = fixture(t), created = store.create(sample(), allowFixtureSources);
  db.prepare('DELETE FROM manual_feed_members WHERE feed_id = ? AND ordinal = 0').run(created.id);
  assert.throws(() => store.read(created.id), /Manual feed data is invalid/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feed_members WHERE feed_id = ?').get(created.id).n, 1);
  db.prepare('DELETE FROM manual_feed_members WHERE feed_id = ?').run(created.id);
  assert.throws(() => store.read(created.id), /Manual feed data is invalid/, 'an empty damaged feed is not silently accepted');
  db.prepare("INSERT INTO manual_feed_members (feed_id, ordinal, source, source_id) VALUES (?, 0, 'local', ' ')").run(created.id);
  assert.throws(() => store.read(created.id), /Manual feed data is invalid/, 'malformed stored reference is not returned');
});

test('enabled-feed snapshot is ordered and refuses a truncated inventory without retaining a transaction', t => {
  const {randomUUID}=require('node:crypto'), db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db), first=store.create(sample(),allowFixtureSources);
  const second=store.create({...sample(),requestId:randomUUID(),name:'Another set'},allowFixtureSources);
  assert.deepEqual(store.readEnabled(),[]);
  db.prepare('UPDATE manual_feeds SET playback_enabled=1 WHERE id=?').run(second.id);
  assert.deepEqual(store.readEnabled().map(feed=>feed.id),[second.id]);
  assert.equal(store.read(first.id).playbackEnabled,false);
  const insert=db.prepare('INSERT INTO manual_feeds (id,name,name_key,request_id,request_hash) VALUES (?,?,?,?,?)');
  for(let i=0;i<199;i++) insert.run(randomUUID(),'x'+i,'x'+i,randomUUID(),'fixture');
  assert.throws(()=>store.readEnabled(),/inventory incomplete/);
  db.exec('BEGIN');db.exec('ROLLBACK');
});

test('enabled-feed read uses one SQLite snapshot across another writer changing the feed', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-read-snapshot-'));
  const file=path.join(dir,'fixture.sqlite'), first=new DatabaseSync(file), second=new DatabaseSync(file);
  t.after(()=>{first.close();second.close();fs.rmSync(dir,{recursive:true,force:true});});
  first.exec('PRAGMA journal_mode=WAL');let armed=false, feedId;
  const adapter={
    exec:sql=>first.exec(sql),
    prepare(sql) {
      const statement=first.prepare(sql);
      if (!sql.includes('SELECT f.id, f.name, f.playback_enabled')) return statement;
      return { all(...args) {
        const rows=statement.all(...args);
        if(armed) { armed=false;second.prepare('UPDATE manual_feeds SET playback_enabled=0 WHERE id=?').run(feedId); }
        return rows;
      } };
    }
  };
  const store=initializeManualFeedStore(adapter),created=store.create(sample(),allowFixtureSources);
  feedId=created.id;first.prepare('UPDATE manual_feeds SET playback_enabled=1 WHERE id=?').run(feedId);armed=true;
  const observed=store.readEnabled();
  assert.equal(observed.length,1);assert.equal(observed[0].playbackEnabled,true);
  assert.deepEqual(observed[0].members,sample().members);
  assert.equal(store.read(feedId).playbackEnabled,false,'the next transaction sees the independent update');
});

test('playback control rejects stale same-owner ABA and disabling does not require source access', t => {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db),created=store.create(sample(),allowFixtureSources);
  const initial=store.readPlaybackControl(created.id);
  assert.equal(initial.enabled,false);
  assert.throws(()=>store.setPlaybackControl(created.id,true,initial.revision,()=>false),/validation failed/);
  assert.equal(store.readPlaybackControl(created.id).revision,initial.revision);
  const enabled=store.setPlaybackControl(created.id,true,initial.revision,()=>true);
  assert.equal(enabled.enabled,true);assert.notEqual(enabled.revision,initial.revision);
  const disabled=store.setPlaybackControl(created.id,false,enabled.revision,()=>assert.fail('disable must not validate source'));
  assert.equal(disabled.enabled,false);assert.notEqual(disabled.revision,enabled.revision);
  assert.throws(()=>store.setPlaybackControl(created.id,true,initial.revision,()=>true),{code:'playback-conflict'});
  assert.equal(store.readPlaybackControl(created.id).enabled,false);
});

test('other SQLite connections and process-owner restart invalidate old playback control tokens', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-control-')),file=path.join(dir,'fixture.sqlite');
  const first=new DatabaseSync(file),second=new DatabaseSync(file);
  t.after(()=>{first.close();second.close();fs.rmSync(dir,{recursive:true,force:true});});
  first.exec('PRAGMA journal_mode=WAL');
  const a=initializeManualFeedStore(first),b=initializeManualFeedStore(second),created=a.create(sample(),allowFixtureSources);
  const initial=a.readPlaybackControl(created.id);
  const b0=b.readPlaybackControl(created.id),b1=b.setPlaybackControl(created.id,true,b0.revision,()=>true);
  b.setPlaybackControl(created.id,false,b1.revision);
  assert.throws(()=>a.setPlaybackControl(created.id,true,initial.revision,()=>true),{code:'playback-conflict'});
  assert.equal(a.readPlaybackControl(created.id).enabled,false);
  const old=a.readPlaybackControl(created.id),freshOwner=initializeManualFeedStore(first);
  assert.throws(()=>freshOwner.setPlaybackControl(created.id,true,old.revision,()=>true),{code:'playback-conflict'});
  assert.equal(freshOwner.readPlaybackControl(created.id).enabled,false);
});

test('post-commit lost acknowledgement invalidates the prior playback control token', t => {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let fault=false;
  const adapter={prepare:db.prepare.bind(db),exec(sql) {
    const value=db.exec(sql);
    if(sql==='COMMIT' && fault) {fault=false;throw new Error('lost acknowledgement');}
    return value;
  }};
  const store=initializeManualFeedStore(adapter),created=store.create(sample(),allowFixtureSources);
  const initial=store.readPlaybackControl(created.id);fault=true;
  assert.throws(()=>store.setPlaybackControl(created.id,true,initial.revision,()=>true),/lost acknowledgement/);
  const actual=store.readPlaybackControl(created.id);
  assert.equal(actual.enabled,true);assert.notEqual(actual.revision,initial.revision);
  assert.throws(()=>store.setPlaybackControl(created.id,false,initial.revision),{code:'playback-conflict'});
  assert.equal(store.setPlaybackControl(created.id,false,actual.revision).enabled,false);
});

test('asynchronous source validation is rejected and its rejection is contained', async t => {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db),created=store.create(sample(),allowFixtureSources);
  const control=store.readPlaybackControl(created.id);
  assert.throws(()=>store.setPlaybackControl(created.id,true,control.revision,()=>Promise.reject(new Error('fixture'))),/validation failed/);
  await new Promise(setImmediate);
  assert.equal(store.readPlaybackControl(created.id).enabled,false);
});

test('enabled inventory loads member rows only for the explicit selected IDs', t => {
  const {randomUUID}=require('node:crypto'),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let memberReads=0;
  const adapter={exec:db.exec.bind(db),prepare(sql) {
    if(sql.startsWith('SELECT ordinal, source, source_id')) memberReads++;
    return db.prepare(sql);
  }};
  const store=initializeManualFeedStore(adapter),first=store.create(sample(),allowFixtureSources);
  const second=store.create({...sample(),requestId:randomUUID(),name:'Another set'},allowFixtureSources);
  db.exec('UPDATE manual_feeds SET playback_enabled=1');memberReads=0;
  const selected=store.readEnabled([first.id]);
  assert.equal(memberReads,1);
  assert.deepEqual(selected.find(feed=>feed.id===first.id).members,sample().members);
  assert.equal(selected.find(feed=>feed.id===second.id).members,null);
  memberReads=0;assert(store.readEnabled([]).every(feed=>feed.members===null));assert.equal(memberReads,0);
  memberReads=0;assert.equal(store.readEnabled().length,2);assert.equal(memberReads,2);
  assert.throws(()=>store.readEnabled(['not-an-id']),/Invalid manual feed selection/);
});

test('a different SQLite owner invalidates a stale rename revision', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-feed-rename-'));
  const file = path.join(dir, 'fixture.sqlite');
  const first = new DatabaseSync(file), second = new DatabaseSync(file);
  t.after(() => { first.close(); second.close(); fs.rmSync(dir, { recursive:true, force:true }); });
  const a = initializeManualFeedStore(first), b = initializeManualFeedStore(second);
  const made = a.create(sample(), allowFixtureSources);
  const old = a.readPlaybackControl(made.id).revision;
  const other = b.readPlaybackControl(made.id).revision;
  b.rename(made.id, 'Changed elsewhere', other, () => true);
  assert.throws(() => a.rename(made.id, 'Stale edit', old, () => true), {code:'playback-conflict'});
  assert.equal(a.read(made.id).name, 'Changed elsewhere');
  assert.deepEqual(a.read(made.id).members, sample().members);
});

test('append retains existing order, adds new Google references once and rejects stale or duplicate requests', t => {
  const {store}=fixture(t), created=store.create(sample(),allowFixtureSources);
  const initial=store.read(created.id), revision=store.readPlaybackControl(created.id).revision;
  const added=[{source:'google',id:'google-2'},{source:'google',id:'google-3'}];
  const result=store.append(created.id,added,revision,allowFixtureSources);
  assert.deepEqual({id:result.id,added:result.added,total:result.total},{id:created.id,added:2,total:4});
  assert.deepEqual(store.read(created.id),{...initial,members:[...initial.members,...added]});
  assert.notEqual(result.revision,revision);
  assert.throws(()=>store.append(created.id,added,revision,allowFixtureSources),{code:'playback-conflict'});
  assert.throws(()=>store.append(created.id,added,result.revision,allowFixtureSources),{code:'member-conflict'});
  for(const bad of [[],[{source:'local',id:'x'}],[added[0],added[0]],[{source:'google',id:' bad'}]]) {
    assert.throws(()=>store.append(created.id,bad,result.revision,allowFixtureSources),{code:'invalid'});
  }
  assert.deepEqual(store.read(created.id).members,[...initial.members,...added]);
});

test('append enforces 200 members and rolls back on a later insert failure', t => {
  const {db,store}=fixture(t);
  const input={...sample(),members:Array.from({length:199},(_,i)=>({source:'google',id:'g'+i}))};
  const made=store.create(input,allowFixtureSources), rev=store.readPlaybackControl(made.id).revision;
  assert.throws(()=>store.append(made.id,[{source:'google',id:'n1'},{source:'google',id:'n2'}],rev,allowFixtureSources),{code:'member-limit'});
  assert.equal(store.read(made.id).members.length,199);
  const one=store.append(made.id,[{source:'google',id:'n1'}],rev,allowFixtureSources);
  assert.equal(one.total,200);
  assert.throws(()=>store.append(made.id,[{source:'google',id:'n2'}],one.revision,allowFixtureSources),{code:'member-limit'});

  const other=store.create({...sample(),requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Other'},allowFixtureSources);
  const before=store.read(other.id), observed=store.readPlaybackControl(other.id).revision;
  db.exec("CREATE TRIGGER reject_append BEFORE INSERT ON manual_feed_members WHEN NEW.ordinal=3 BEGIN SELECT RAISE(ABORT, 'injected append failure'); END;");
  assert.throws(()=>store.append(other.id,[{source:'google',id:'n1'},{source:'google',id:'n2'}],observed,allowFixtureSources),/injected append failure/);
  assert.deepEqual(store.read(other.id),before);
  assert.equal(store.readPlaybackControl(other.id).revision,observed);
});

test('another SQLite connection invalidates an older append observation', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-append-race-')),file=path.join(dir,'store.sqlite');
  const first=new DatabaseSync(file),second=new DatabaseSync(file);
  t.after(()=>{first.close();second.close();fs.rmSync(dir,{recursive:true,force:true});});
  const a=initializeManualFeedStore(first),b=initializeManualFeedStore(second), made=a.create(sample(),allowFixtureSources);
  const old=a.readPlaybackControl(made.id).revision, fresh=b.readPlaybackControl(made.id).revision;
  b.append(made.id,[{source:'google',id:'other'}],fresh,allowFixtureSources);
  assert.throws(()=>a.append(made.id,[{source:'google',id:'stale'}],old,allowFixtureSources),{code:'playback-conflict'});
  assert.deepEqual(a.read(made.id).members,[...sample().members,{source:'google',id:'other'}]);
});

test('append rejects asynchronous validation and does not partially modify the feed', async t => {
  const {store}=fixture(t),made=store.create(sample(),allowFixtureSources);
  const before=store.read(made.id),revision=store.readPlaybackControl(made.id).revision;
  assert.throws(()=>store.append(made.id,[{source:'google',id:'other'}],revision,()=>Promise.reject(new Error('private'))),/validation failed/);
  await new Promise(setImmediate);
  assert.deepEqual(store.read(made.id),before);
  assert.equal(store.readPlaybackControl(made.id).revision,revision);
});

test('removing selected references preserves feed identity, remaining order and enabled state', t => {
  const {store}=fixture(t), input={...sample(),members:[
    {source:'google',id:'g1'},{source:'local',id:'g1'},{source:'google',id:'g2'},{source:'google',id:'g3'}]};
  const made=store.create(input,allowFixtureSources), initial=store.readPlaybackControl(made.id);
  const enabled=store.setPlaybackControl(made.id,true,initial.revision,allowFixtureSources),before=store.read(made.id);
  const removed=store.removeMembers(made.id,[{source:'google',id:'g1'},{source:'google',id:'g3'}],enabled.revision);
  assert.deepEqual({id:removed.id,removed:removed.removed,total:removed.total},{id:made.id,removed:2,total:2});
  assert.deepEqual(store.read(made.id),{...before,members:[input.members[1],input.members[2]]});
  assert.notEqual(removed.revision,enabled.revision);
  assert.throws(()=>store.removeMembers(made.id,[{source:'google',id:'g2'}],enabled.revision),{code:'playback-conflict'});
  assert.throws(()=>store.removeMembers(made.id,[{source:'google',id:'g1'}],removed.revision),{code:'member-conflict'});
});

test('removing the last reference or malformed references is refused without mutation', t => {
  const {store}=fixture(t),made=store.create({...sample(),members:[{source:'google',id:'only'}]},allowFixtureSources);
  const before=store.read(made.id),revision=store.readPlaybackControl(made.id).revision;
  assert.throws(()=>store.removeMembers(made.id,[{source:'google',id:'only'}],revision),{code:'empty-feed'});
  for(const invalid of [[],[{source:'local',id:'only'}],[{source:'google',id:'only'},{source:'google',id:'only'}]]) {
    assert.throws(()=>store.removeMembers(made.id,invalid,revision),{code:'invalid'});
  }
  assert.deepEqual(store.read(made.id),before);
  assert.equal(store.readPlaybackControl(made.id).revision,revision);
});

test('removal rollback restores all ordered members after a failed reinsertion', t => {
  const {db,store}=fixture(t),input={...sample(),members:[
    {source:'google',id:'g1'},{source:'local',id:'l1'},{source:'google',id:'g2'}]};
  const made=store.create(input,allowFixtureSources),before=store.read(made.id),revision=store.readPlaybackControl(made.id).revision;
  db.exec("CREATE TRIGGER reject_remove BEFORE INSERT ON manual_feed_members WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT, 'injected remove failure'); END;");
  assert.throws(()=>store.removeMembers(made.id,[{source:'google',id:'g1'}],revision),/injected remove failure/);
  assert.deepEqual(store.read(made.id),before);assert.equal(store.readPlaybackControl(made.id).revision,revision);
});

test('another SQLite owner invalidates a stale removal observation', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-remove-race-')),file=path.join(dir,'store.sqlite');
  const first=new DatabaseSync(file),second=new DatabaseSync(file);
  t.after(()=>{first.close();second.close();fs.rmSync(dir,{recursive:true,force:true});});
  const a=initializeManualFeedStore(first),b=initializeManualFeedStore(second),made=a.create(sample(),allowFixtureSources);
  const old=a.readPlaybackControl(made.id).revision, fresh=b.readPlaybackControl(made.id).revision;
  b.append(made.id,[{source:'google',id:'other'}],fresh,allowFixtureSources);
  assert.throws(()=>a.removeMembers(made.id,[{source:'google',id:'google-1'}],old),{code:'playback-conflict'});
  assert.deepEqual(a.read(made.id).members,[...sample().members,{source:'google',id:'other'}]);
});

test('moving one selected reference preserves all other order and feed fields', t => {
  const {store}=fixture(t), input={...sample(),members:[
    {source:'google',id:'g1'},{source:'local',id:'g1'},{source:'google',id:'g2'},{source:'google',id:'g3'}]};
  const made=store.create(input,allowFixtureSources), initial=store.readPlaybackControl(made.id);
  const enabled=store.setPlaybackControl(made.id,true,initial.revision,allowFixtureSources),before=store.read(made.id);
  const moved=store.moveMember(made.id,{source:'google',id:'g3'},1,enabled.revision);
  assert.deepEqual({from:moved.from,position:moved.position,total:moved.total},{from:4,position:1,total:4});
  assert.deepEqual(store.read(made.id),{...before,members:[input.members[3],input.members[0],input.members[1],input.members[2]]});
  assert.throws(()=>store.moveMember(made.id,{source:'google',id:'g1'},4,enabled.revision),{code:'playback-conflict'});
  assert.throws(()=>store.moveMember(made.id,{source:'google',id:'missing'},2,moved.revision),{code:'member-conflict'});
  assert.throws(()=>store.moveMember(made.id,{source:'google',id:'g3'},1,moved.revision),{code:'position-unchanged'});
  assert.throws(()=>store.moveMember(made.id,{source:'google',id:'g3'},5,moved.revision),{code:'position-range'});
  for(const bad of [0,-1,201,1.5,'1']) assert.throws(()=>store.moveMember(made.id,{source:'google',id:'g3'},bad,moved.revision),{code:'invalid'});
  assert.throws(()=>store.moveMember(made.id,{source:'local',id:'g1'},2,moved.revision),{code:'invalid'});
});

test('move rolls back every reordered member on an insertion failure', t => {
  const {db,store}=fixture(t),input={...sample(),members:[
    {source:'google',id:'g1'},{source:'google',id:'g2'},{source:'google',id:'g3'}]};
  const made=store.create(input,allowFixtureSources),before=store.read(made.id),revision=store.readPlaybackControl(made.id).revision;
  db.exec("CREATE TRIGGER reject_move BEFORE INSERT ON manual_feed_members WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT, 'injected move failure'); END;");
  assert.throws(()=>store.moveMember(made.id,{source:'google',id:'g3'},1,revision),/injected move failure/);
  assert.deepEqual(store.read(made.id),before);assert.equal(store.readPlaybackControl(made.id).revision,revision);
});

test('a second SQLite owner invalidates a stale move observation', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-move-race-')),file=path.join(dir,'store.sqlite');
  const aDb=new DatabaseSync(file),bDb=new DatabaseSync(file);
  t.after(()=>{aDb.close();bDb.close();fs.rmSync(dir,{recursive:true,force:true});});
  const a=initializeManualFeedStore(aDb),b=initializeManualFeedStore(bDb),made=a.create(sample(),allowFixtureSources);
  const old=a.readPlaybackControl(made.id).revision,fresh=b.readPlaybackControl(made.id).revision;
  b.append(made.id,[{source:'google',id:'other'}],fresh,allowFixtureSources);
  assert.throws(()=>a.moveMember(made.id,{source:'google',id:'google-1'},1,old),{code:'playback-conflict'});
  assert.deepEqual(a.read(made.id).members,[...sample().members,{source:'google',id:'other'}]);
});


test('feed inventory limit refuses new creation but preserves existing retry and playback', t => {
  const { randomUUID } = require('node:crypto'), { db, store } = fixture(t);
  const firstInput = sample(), first = store.create(firstInput, allowFixtureSources);
  const control = store.readPlaybackControl(first.id);
  store.setPlaybackControl(first.id, true, control.revision, allowFixtureSources);
  for (let i = 1; i < 200; i++) store.create({ ...sample(), requestId: randomUUID(), name: `Set ${i}` }, allowFixtureSources);
  const rejected = { ...sample(), requestId: randomUUID(), name: 'Too many' };
  assert.throws(() => store.create(rejected, allowFixtureSources), { code: 'feed-limit' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 200);
  assert.equal(store.create(firstInput, allowFixtureSources).id, first.id);
  assert.deepEqual(store.readEnabled([first.id]).map(feed => feed.id), [first.id]);
  const disposable = store.list().feeds.find(feed => !feed.playbackEnabled);
  store.deleteFeed(disposable.id, store.readPlaybackControl(disposable.id).revision, () => true);
  assert.equal(store.create(rejected, allowFixtureSources).reconciled, false);
});


test('deleting a disabled, unselected feed preserves other shared references', t => {
  const { db, store } = fixture(t), input = sample(), original = structuredClone(input);
  const first = store.create(input, allowFixtureSources);
  const second = store.create({ ...input, requestId:'1d850243-3496-41ed-872b-33845b0980e2', name:'Other' }, allowFixtureSources);
  const otherBefore = store.read(second.id), revision = store.readPlaybackControl(first.id).revision;
  assert.deepEqual(store.deleteFeed(first.id, revision, () => true), { id:first.id });
  assert.equal(store.read(first.id), null);
  assert.deepEqual(store.read(second.id), otherBefore);
  assert.deepEqual(input, original);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feed_members WHERE feed_id = ?').get(first.id).n, 0);
});

test('feed deletion rejects stale, enabled and selected feeds without changing them', t => {
  const {store} = fixture(t), made = store.create(sample(), allowFixtureSources);
  const first = store.readPlaybackControl(made.id);
  const enabled = store.setPlaybackControl(made.id, true, first.revision, allowFixtureSources);
  assert.throws(() => store.deleteFeed(made.id, first.revision, () => true), {code:'playback-conflict'});
  assert.throws(() => store.deleteFeed(made.id, enabled.revision, () => true), {code:'feed-in-use'});
  const disabled = store.setPlaybackControl(made.id, false, enabled.revision, allowFixtureSources), before = store.read(made.id);
  assert.throws(() => store.deleteFeed(made.id, disabled.revision, () => false), {code:'feed-in-use'});
  assert.deepEqual(store.read(made.id), before);
});

test('feed deletion rolls back removed members when deleting the feed fails', t => {
  const {db,store} = fixture(t), made = store.create(sample(), allowFixtureSources);
  const before = store.read(made.id), revision = store.readPlaybackControl(made.id).revision;
  db.exec("CREATE TRIGGER reject_feed_delete BEFORE DELETE ON manual_feeds BEGIN SELECT RAISE(ABORT, 'injected feed delete failure'); END;");
  assert.throws(() => store.deleteFeed(made.id, revision, () => true), /injected feed delete failure/);
  assert.deepEqual(store.read(made.id), before);
});

test('a second SQLite owner invalidates a stale feed deletion', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-feed-delete-')), file=path.join(dir,'store.sqlite');
  const aDb=new DatabaseSync(file), bDb=new DatabaseSync(file);
  t.after(() => { aDb.close(); bDb.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const a=initializeManualFeedStore(aDb), b=initializeManualFeedStore(bDb), made=a.create(sample(),allowFixtureSources);
  const old=a.readPlaybackControl(made.id).revision, fresh=b.readPlaybackControl(made.id).revision;
  b.rename(made.id, 'Changed', fresh, () => true);
  assert.throws(() => a.deleteFeed(made.id, old, () => true), {code:'playback-conflict'});
  assert.equal(a.read(made.id).name, 'Changed');
});

test('deletion ends the original create request reconciliation record', t => {
  const {store} = fixture(t), input=sample(), original=store.create(input,allowFixtureSources);
  store.deleteFeed(original.id,store.readPlaybackControl(original.id).revision,() => true);
  const late=store.create(input,allowFixtureSources);
  assert.notEqual(late.id,original.id);
  assert.equal(late.reconciled,false);
});

test('feed deletion refuses an async selection check without an unhandled rejection', async t => {
  const {store} = fixture(t), made = store.create(sample(), allowFixtureSources);
  const before = store.read(made.id), revision = store.readPlaybackControl(made.id).revision;
  assert.throws(() => store.deleteFeed(made.id, revision, () => Promise.reject(new Error('private'))), {code:'feed-in-use'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.read(made.id), before);
});
