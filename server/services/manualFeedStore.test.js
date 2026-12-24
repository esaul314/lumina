const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync, backup } = require('node:sqlite');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { initializeManualFeedStore, decodeCreate, decodeGoogleMembers } = require('./manualFeedStore.js');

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

test('Google membership decoding preserves bounded, distinct, source-qualified references', () => {
  const references = Array.from({ length: 200 }, (_, index) => ({ source: 'google', id: 'g-' + index }));
  const before = structuredClone(references), decoded = decodeGoogleMembers(references);
  assert.deepEqual(decoded, references);
  assert.notStrictEqual(decoded, references);
  assert.notStrictEqual(decoded[0], references[0]);
  assert.deepEqual(references, before);
  assert.deepEqual(decodeGoogleMembers([references[0]]), [references[0]]);

  const invalid = [null, {}, [], [...references, { source: 'google', id: 'overflow' }],
    [null], [{ source: 'local', id: 'g-0' }], [references[0], references[0]],
    [{ source: 'google', id: ' g-0' }], [{ source: 'google', id: 'g-0', url: 'extra' }]];
  for (const value of invalid) assert.equal(decodeGoogleMembers(value), null);
});

test('creation distinguishes identical IDs belonging to different sources', () => {
  const members = [{ source: 'local', id: 'same' }, { source: 'google', id: 'same' }];
  const input = { ...sample(), members }, before = structuredClone(input);
  assert.deepEqual(decodeCreate(input).members, members);
  assert.deepEqual(input, before);
  assert.equal(decodeCreate({ ...input, members: [members[0], members[0]] }), null);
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


// Observe the full schema and ownership markers, including SQLite internal objects.
const schemaSnapshot = db => ({
  version: db.prepare('PRAGMA user_version').get().user_version,
  applicationId: db.prepare('PRAGMA application_id').get().application_id,
  objects: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all().map(row => ({...row}))
});

// Build an already-marked synthetic store with one altered constraint separator.
const storeWithConstraintSeparator = (t, separator) => {
  const source = new DatabaseSync(':memory:'); t.after(() => source.close());
  const candidate = new DatabaseSync(':memory:'); t.after(() => candidate.close());
  initializeManualFeedStore(source);
  const rows = source.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN ('manual_feeds','manual_feed_members')").all();
  const ddl = Object.fromEntries(rows.map(({name, sql}) => [name, sql]));
  const changed = ddl.manual_feeds.replace('name TEXT NOT NULL', `name TEXT NOT${separator}NULL`);
  assert.notEqual(changed, ddl.manual_feeds, 'fixture must change the intended constraint');
  candidate.exec(`${changed}; ${ddl.manual_feed_members}; PRAGMA application_id=0x4c4d4644; PRAGMA user_version=1;`);
  return candidate;
};

for (const [label, separator] of [['nonbreaking space', '\u00a0'], ['line separator', '\u2028']]) {
  test(`owned schema refuses ${label} masquerading as SQL whitespace`, t => {
    const db = storeWithConstraintSeparator(t, separator), before = schemaSnapshot(db);
    assert.equal(db.prepare('PRAGMA table_info(manual_feeds)').all().find(column => column.name === 'name').notnull, 0);
    assert.throws(() => initializeManualFeedStore(db), /Unsupported manual feed database schema/);
    assert.deepEqual(schemaSnapshot(db), before);
  });
}

test('owned schema accepts SQLite SQL whitespace in its constraints', t => {
  for (const separator of ['\t', '\n', '\r', '\f']) {
    const db = storeWithConstraintSeparator(t, separator);
    assert.equal(db.prepare('PRAGMA table_info(manual_feeds)').all().find(column => column.name === 'name').notnull, 1);
    assert.doesNotThrow(() => initializeManualFeedStore(db));
  }
});

for (const [label, ddl, query] of [
  ['table', "CREATE TABLE sqliteXforeign (value TEXT); INSERT INTO sqliteXforeign VALUES ('fixture')", 'SELECT value FROM sqliteXforeign'],
  ['view', "CREATE VIEW SQLITEXforeign AS SELECT 'fixture' AS value", 'SELECT value FROM SQLITEXforeign']
]) {
  test(`unowned lookalike SQLite ${label} is refused without mutation`, t => {
    const db = new DatabaseSync(':memory:'); t.after(() => db.close());
    db.exec(ddl);
    const before = schemaSnapshot(db), value = db.prepare(query).get().value;
    assert.throws(() => initializeManualFeedStore(db), /not empty/);
    assert.deepEqual(schemaSnapshot(db), before);
    assert.equal(db.prepare(query).get().value, value);
  });
}

for (const [kind, ddl] of [
  ['table', "CREATE TABLE sqliteXextra (value TEXT); INSERT INTO sqliteXextra VALUES ('fixture')"],
  ['view', 'CREATE VIEW sqliteXextra AS SELECT id FROM manual_feeds'],
  ['index', 'CREATE INDEX sqliteXextra ON manual_feeds (name)'],
  ['trigger', 'CREATE TRIGGER sqliteXextra AFTER INSERT ON manual_feeds BEGIN SELECT 1; END']
]) {
  test(`owned store with lookalike SQLite ${kind} is refused without mutation`, t => {
    const db = new DatabaseSync(':memory:'); t.after(() => db.close());
    const store = initializeManualFeedStore(db), created = store.create(sample(), allowFixtureSources);
    const saved = store.read(created.id);
    assert(db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'sqlite_autoindex_*'").all().length > 0);
    assert.deepEqual(initializeManualFeedStore(db).read(created.id), saved, 'SQLite internal indexes remain accepted');
    db.exec(ddl);
    const before = schemaSnapshot(db);
    assert.throws(() => initializeManualFeedStore(db), /Unsupported manual feed database schema/);
    assert.deepEqual(schemaSnapshot(db), before);
    assert.deepEqual(store.read(created.id), saved, 'existing feed data remains available');
    if (kind === 'table') assert.equal(db.prepare('SELECT value FROM sqliteXextra').get().value, 'fixture');
  });
}

test('an empty database with SQLite internal sequence metadata remains usable', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE temporary_fixture (id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE temporary_fixture');
  assert(db.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'").get());
  const store = initializeManualFeedStore(db), created = store.create(sample(), allowFixtureSources);
  assert.deepEqual(initializeManualFeedStore(db).read(created.id), store.read(created.id));
});

test('private opener preserves an unowned lookalike SQLite database', t => {
  const { openPrivateManualFeedStore } = require('./manualFeedStore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'manual-feeds.sqlite3');
  const db = new DatabaseSync(file);
  try { db.exec("CREATE TABLE sqliteXforeign (value TEXT); INSERT INTO sqliteXforeign VALUES ('fixture')"); }
  finally { db.close(); }
  fs.chmodSync(file, 0o600);
  const before = fs.readFileSync(file);
  assert.throws(() => { const store = openPrivateManualFeedStore(dir); store.close(); }, /not empty/);
  assert.deepEqual(fs.readFileSync(file), before, 'refusal must not rewrite the database');
  const reopened = new DatabaseSync(file, {readOnly:true});
  try {
    assert.equal(reopened.prepare('SELECT value FROM sqliteXforeign').get().value, 'fixture');
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(reopened.prepare('PRAGMA application_id').get().application_id, 0);
  } finally { reopened.close(); }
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

test('existing-only private observation does not create or initialize a store', t => {
  const { openPrivateManualFeedStore } = require('./manualFeedStore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-manual-existing-'));
  const file = path.join(dir, 'manual-feeds.sqlite3');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(openPrivateManualFeedStore(dir, {existingOnly:true}), null);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(file + '-wal', 'sidecar', {mode:0o600});
  assert.throws(() => openPrivateManualFeedStore(dir, {existingOnly:true}), /ENOENT|unavailable/i);
  assert.equal(fs.existsSync(file), false, 'an orphan sidecar is not proof of an empty store');
  fs.unlinkSync(file + '-wal');
  fs.writeFileSync(file, '', {mode:0o600});
  assert.throws(() => openPrivateManualFeedStore(dir, {existingOnly:true}), /Unsupported/);
  assert.equal(fs.statSync(file).size, 0, 'an unowned empty database is not initialized');
  fs.unlinkSync(file);
  const first = openPrivateManualFeedStore(dir), made = first.create(sample(), allowFixtureSources);
  first.close();
  const observed = openPrivateManualFeedStore(dir, {existingOnly:true});
  try { assert.deepEqual(observed.read(made.id).members, sample().members); } finally { observed.close(); }
});


for (const suffix of ['-wal','-shm','-journal']) {
  for (const existingOnly of [false,true]) {
    test(`private ${existingOnly ? 'observation' : 'owner'} preserves an orphaned ${suffix} sidecar`, t => {
      const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
      const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-orphan-'));
      const file=path.join(dir,'manual-feeds.sqlite3'), sidecar=file+suffix;
      const bytes=Buffer.from('private fixture sidecar '+suffix);
      t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
      fs.writeFileSync(sidecar,bytes,{mode:0o600});
      let unexpected;
      try { assert.throws(()=>{unexpected=openPrivateManualFeedStore(dir,{existingOnly});},/sidecar|unavailable|ENOENT/i); }
      finally { unexpected?.close(); }
      assert.equal(fs.existsSync(file),false,'no replacement database is created');
      assert.deepEqual(fs.readFileSync(sidecar),bytes,'orphaned bytes stay intact');
      assert.equal(fs.statSync(sidecar).mode & 0o777,0o600);
    });
  }
}


test('private owner never replaces a database created during absence checking', t => {
  const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-create-race-'));
  const file=path.join(dir,'manual-feeds.sqlite3'), bytes=Buffer.from('other owner fixture');
  const open=fs.openSync;
  let injected=false, unexpected;
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  t.mock.method(fs,'openSync',(target,flags,mode)=>{
    if (target===file && (flags & fs.constants.O_EXCL) && !injected) {
      injected=true;
      const descriptor=open(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);
      try { fs.writeSync(descriptor,bytes); } finally { fs.closeSync(descriptor); }
    }
    return open(target,flags,mode);
  });
  try { assert.throws(()=>{unexpected=openPrivateManualFeedStore(dir);},{code:'EEXIST'}); }
  finally { unexpected?.close(); }
  assert.equal(injected,true);
  assert.deepEqual(fs.readFileSync(file),bytes,'the competing file remains untouched');
});


test('private owner rechecks for sidecars after observing a missing database', t => {
  const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-sidecar-race-'));
  const file=path.join(dir,'manual-feeds.sqlite3'), sidecar=file+'-wal', bytes=Buffer.from('late sidecar fixture');
  const open=fs.openSync;
  let injected=false;
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  t.mock.method(fs,'openSync',(target,flags,mode)=>{
    if (target===file && !(flags & fs.constants.O_CREAT) && !injected) {
      injected=true;
      const descriptor=open(sidecar,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);
      try { fs.writeSync(descriptor,bytes); } finally { fs.closeSync(descriptor); }
    }
    return open(target,flags,mode);
  });
  assert.throws(()=>openPrivateManualFeedStore(dir),/sidecar/i);
  assert.equal(injected,true);
  assert.equal(fs.existsSync(file),false);
  assert.deepEqual(fs.readFileSync(sidecar),bytes);
});

test('private owner reads an existing database with a live SQLite WAL', t => {
  const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-live-wal-'));
  const file=path.join(dir,'manual-feeds.sqlite3');
  const initial=openPrivateManualFeedStore(dir), first=initial.create(sample(),allowFixtureSources);
  initial.close();
  const writer=new DatabaseSync(file);
  t.after(()=>{writer.close();fs.rmSync(dir,{recursive:true,force:true});});
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  const writerStore=initializeManualFeedStore(writer);
  const next=writerStore.create({...sample(),requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'WAL fixture'},allowFixtureSources);
  assert.equal(fs.existsSync(file+'-wal'),true,'the healthy WAL exists alongside its database');
  for (const existingOnly of [true,false]) {
    const owner=openPrivateManualFeedStore(dir,{existingOnly});
    try {
      assert.deepEqual(owner.read(first.id).members,sample().members);
      assert.deepEqual(owner.read(next.id).members,sample().members);
    } finally {owner.close();}
  }
});


test('private owner permits an existing database with an active rollback journal', t => {
  const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-live-journal-'));
  const file=path.join(dir,'manual-feeds.sqlite3');
  const initial=openPrivateManualFeedStore(dir), first=initial.create(sample(),allowFixtureSources);
  initial.close();
  const writer=new DatabaseSync(file);
  t.after(()=>{writer.close();fs.rmSync(dir,{recursive:true,force:true});});
  writer.exec("PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; UPDATE manual_feeds SET name='uncommitted'");
  try {
    assert.equal(fs.existsSync(file+'-journal'),true,'the journal belongs to an existing database');
    for (const existingOnly of [true,false]) {
      const owner=openPrivateManualFeedStore(dir,{existingOnly});
      try { assert.equal(owner.read(first.id).name,first.name,'uncommitted writer changes are not observed'); }
      finally { owner.close(); }
    }
  } finally { writer.exec('ROLLBACK'); }
});


test('private owner recovers a hot rollback journal on disposable working copies',
  {skip:process.platform !== 'linux',timeout:45000}, t => {
    const {randomUUID}=require('node:crypto'),{spawnSync}=require('node:child_process');
    const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-hot-journal-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const raw=path.join(root,'raw');fs.mkdirSync(raw,{mode:0o700});
    const file=path.join(raw,'manual-feeds.sqlite3'),journal=file+'-journal';
    const owner=openPrivateManualFeedStore(raw),expected=[];
    try {
      for (let index=0;index<10;index++) {
        const members=Array.from({length:200},(_,n)=>({source:'google',id:`fixture-${index}-${n}`}));
        const created=owner.create({requestId:randomUUID(),name:`Fixture ${index}`,members},allowFixtureSources);
        expected.push({id:created.id,name:created.name,members,playbackEnabled:false});
      }
    } finally {owner.close();}
    // A small cache encourages dirty-page spill before the uncommitted writer exits.
    const script=`
      const fs=require('node:fs'),{DatabaseSync}=require('node:sqlite');
      const db=new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=5; PRAGMA cache_spill=ON; BEGIN IMMEDIATE; UPDATE manual_feed_members SET source_id=source_id || '-pending'");
      fs.writeSync(1,'transaction updated\\n');
      process.kill(process.pid,'SIGKILL');
    `;
    const child=spawnSync(process.execPath,['-e',script,file],{encoding:'utf8',timeout:30000,killSignal:'SIGKILL'});
    assert.equal(child.error,undefined);
    assert.equal(child.stdout,'transaction updated\n','the child reached the intended uncommitted update');
    assert.equal(child.signal,'SIGKILL');
    const rawFile=fs.readFileSync(file),rawJournal=fs.readFileSync(journal);
    assert.deepEqual(rawJournal.subarray(0,8),Buffer.from([0xd9,0xd5,0x05,0xf9,0x20,0xa1,0x63,0xd7]),
      'the rollback journal has a hot-journal header');
    const workingCopy=name=>{
      const dir=path.join(root,name);fs.mkdirSync(dir,{mode:0o700});
      fs.copyFileSync(file,path.join(dir,'manual-feeds.sqlite3'));
      fs.copyFileSync(journal,path.join(dir,'manual-feeds.sqlite3-journal'));
      return dir;
    };
    const readOnly=workingCopy('read-only');
    assert.throws(()=>{
      const db=new DatabaseSync(path.join(readOnly,'manual-feeds.sqlite3'),{readOnly:true});
      try { db.prepare('SELECT COUNT(*) AS count FROM manual_feed_members').get(); }
      finally { db.close(); }
    },/readonly|read.only/i,'a read-only connection cannot recover this hot journal');
    for (const existingOnly of [true,false]) {
      const dir=workingCopy(existingOnly?'observation':'owner');
      const recovered=openPrivateManualFeedStore(dir,{existingOnly});
      try {
        assert.equal(recovered.list().feeds.length,expected.length);
        for (const feed of expected) assert.deepEqual(recovered.read(feed.id),feed);
      } finally { recovered.close(); }
      const db=new DatabaseSync(path.join(dir,'manual-feeds.sqlite3'),{readOnly:true});
      try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok'); }
      finally { db.close(); }
    }
    assert.deepEqual(fs.readFileSync(file),rawFile,'raw fixture database bytes match the post-crash snapshot');
    assert.deepEqual(fs.readFileSync(journal),rawJournal,'raw fixture journal bytes match the post-crash snapshot');
  });


test('private owner refuses operations if its canonical database is moved or replaced', t => {
  const {openPrivateManualFeedStore}=require('./manualFeedStore.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-manual-owner-identity-'));
  let owner;
  t.after(()=>{try {owner?.close();} finally {fs.rmSync(dir,{recursive:true,force:true});}});
  const file=path.join(dir,'manual-feeds.sqlite3'),retained=path.join(dir,'retained.sqlite3');
  owner=openPrivateManualFeedStore(dir);
  const feed=owner.create(sample(),allowFixtureSources);
  const before=owner.read(feed.id),revision=owner.readPlaybackControl(feed.id).revision;
  const refuse=()=>{
    assert.throws(()=>owner.list(),/unavailable/i);
    assert.throws(()=>owner.read(feed.id),/unavailable/i);
    assert.throws(()=>owner.rename(feed.id,'Changed fixture',revision,()=>true),/unavailable/i);
    assert.throws(()=>owner.withReferenceInventory(()=>assert.fail('must not admit')),/unavailable/i);
  };
  fs.chmodSync(dir,0o755);
  try { refuse(); } finally { fs.chmodSync(dir,0o700); }
  fs.chmodSync(file,0o644);
  try { refuse(); } finally { fs.chmodSync(file,0o600); }
  fs.renameSync(file,retained);
  refuse();
  fs.writeFileSync(file,'replacement fixture',{mode:0o600});
  refuse();
  assert.equal(fs.readFileSync(file,'utf8'),'replacement fixture');
  fs.unlinkSync(file);fs.renameSync(retained,file);
  assert.deepEqual(owner.read(feed.id),before,'restoring the same fixture inode reopens the boundary');
  fs.renameSync(file,retained);
  assert.doesNotThrow(()=>owner.close(),'an invalid canonical path must not prevent close');
  assert.throws(()=>owner.list(),/unavailable/i);
  fs.renameSync(retained,file);
  owner=openPrivateManualFeedStore(dir,{existingOnly:true});
  assert.deepEqual(owner.read(feed.id),before,'guarded writes and close left the fixture membership intact');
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

test('read refuses invalid stored names and playback flags without modifying them', t => {
  const { db, store } = fixture(t), created = store.create(sample(), allowFixtureSources);
  const updateName = db.prepare('UPDATE manual_feeds SET name = ? WHERE id = ?');
  for (const name of ['  ', 'x'.repeat(81)]) {
    updateName.run(name, created.id);
    assert.throws(() => store.read(created.id), /Manual feed data is invalid/);
    assert.equal(db.prepare('SELECT name FROM manual_feeds WHERE id = ?').get(created.id).name, name);
  }
  updateName.run('  Valid name  ', created.id);
  assert.equal(store.read(created.id).name, '  Valid name  ');
  db.exec('PRAGMA ignore_check_constraints = ON');
  db.prepare('UPDATE manual_feeds SET playback_enabled = 2 WHERE id = ?').run(created.id);
  assert.throws(() => store.read(created.id), /Manual feed data is invalid/);
  assert.equal(db.prepare('SELECT playback_enabled FROM manual_feeds WHERE id = ?').get(created.id).playback_enabled, 2);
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
  assert.notEqual(store.readPlaybackControl(other.id).revision,observed);
  assert.throws(()=>store.append(other.id,[{source:'google',id:'n1'}],observed,allowFixtureSources),{code:'playback-conflict'});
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
  assert.deepEqual(store.read(made.id),before);assert.notEqual(store.readPlaybackControl(made.id).revision,revision);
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
  assert.deepEqual(store.read(made.id),before);assert.notEqual(store.readPlaybackControl(made.id).revision,revision);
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

test('reserved source inventory separates shared local and Google references',t=>{
  const {db,store}=fixture(t), input=sample();
  store.create(input,allowFixtureSources);
  store.create({...input,requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Another set',
    members:[{source:'local',id:'local-1'},{source:'google',id:'local-1'}]},allowFixtureSources);
  const before=db.prepare('SELECT total_changes() AS count').get().count;
  store.withReferenceInventory(inventory=>assert.deepEqual(inventory,
    {status:'available',complete:true,localIds:['local-1'],googleIds:['google-1','local-1']}));
  assert.equal(db.prepare('SELECT total_changes() AS count').get().count,before);
});

test('reserved local-reference inventory includes shared and missing members, not Google IDs',t=>{
  const {db,store}=fixture(t), input=sample();
  store.create(input,allowFixtureSources);
  store.create({...input,requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Another set',
    members:[{source:'local',id:'local-1'},{source:'local',id:'missing-local'},{source:'google',id:'local-1'}]},allowFixtureSources);
  const before=db.prepare('SELECT total_changes() AS count').get().count;
  const result=store.withLocalReferenceInventory(inventory=>{
    assert.deepEqual(inventory,{status:'available',complete:true,ids:['local-1','missing-local']});
    return 'observed';
  });
  assert.equal(result,'observed');assert.equal(db.prepare('SELECT total_changes() AS count').get().count,before);
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO manual_feed_members(feed_id,ordinal,source,source_id) VALUES('2d850243-3496-41ed-872b-33845b0980e2',0,'local','orphan-local'); PRAGMA foreign_keys=ON;");
  let invoked=false;
  assert.throws(()=>store.withLocalReferenceInventory(()=>{invoked=true;}),/inventory/i);
  assert.equal(invoked,false,'orphaned rows must be detected before callback');
});

test('reserved local-reference inventory holds SQLite writer admission only during synchronous callback',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-inventory-lock-'));
  const first=new DatabaseSync(path.join(dir,'feeds.sqlite3')),second=new DatabaseSync(path.join(dir,'feeds.sqlite3'));
  t.after(()=>{second.close();first.close();fs.rmSync(dir,{recursive:true,force:true});});
  second.exec('PRAGMA busy_timeout=0');const store=initializeManualFeedStore(first);
  store.withLocalReferenceInventory(inventory=>{
    assert.deepEqual(inventory,{status:'available',complete:true,ids:[]});
    assert.throws(()=>second.exec('BEGIN IMMEDIATE'),/locked|busy/i);
  });
  second.exec('BEGIN IMMEDIATE');second.exec('ROLLBACK');
  assert.throws(()=>store.withLocalReferenceInventory(()=>{throw new Error('fixture failure');}),{code:'unconfirmed'});
  assert.throws(()=>store.withLocalReferenceInventory(()=>store.withLocalReferenceInventory(()=>{})),{code:'unconfirmed'});
  second.exec('BEGIN IMMEDIATE');second.exec('ROLLBACK');
});

test('reserved local-reference inventory refuses malformed or oversized data before callback',t=>{
  const {db,store}=fixture(t), input=sample();let invoked=false;
  assert.equal(typeof store.withLocalReferenceInventory,'function');
  store.create(input,allowFixtureSources);
  db.exec("PRAGMA ignore_check_constraints=ON; UPDATE manual_feed_members SET source='unknown' WHERE ordinal=0; PRAGMA ignore_check_constraints=OFF;");
  assert.throws(()=>store.withLocalReferenceInventory(()=>{invoked=true;}),/inventory/i);assert.equal(invoked,false);
  db.exec("PRAGMA ignore_check_constraints=ON; UPDATE manual_feed_members SET source='local',source_id='' WHERE ordinal=0; PRAGMA ignore_check_constraints=OFF;");
  assert.throws(()=>store.withLocalReferenceInventory(()=>{invoked=true;}),/inventory/i);assert.equal(invoked,false);
  db.exec("UPDATE manual_feed_members SET source_id=CAST(X'80' AS TEXT) WHERE ordinal=0;");
  assert.throws(()=>store.withLocalReferenceInventory(()=>{invoked=true;}),/inventory/i);assert.equal(invoked,false);
  db.exec("BEGIN; DELETE FROM manual_feed_members; WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<40000) INSERT INTO manual_feed_members(feed_id,ordinal,source,source_id) SELECT (SELECT id FROM manual_feeds LIMIT 1),i,'local',printf('row-%d',i) FROM n; COMMIT;");
  assert.throws(()=>store.withLocalReferenceInventory(()=>{invoked=true;}),/inventory/i);assert.equal(invoked,false);
  db.exec('DELETE FROM manual_feed_members WHERE ordinal=40000');
  assert.equal(store.withLocalReferenceInventory(inventory=>inventory.ids.length),40000,'the exact supported bound remains complete');
});

test('reserved local-reference inventory refuses asynchronous callbacks and releases its transaction',async t=>{
  const {db,store}=fixture(t);
  assert.throws(()=>store.withLocalReferenceInventory(()=>Promise.reject(new Error('fixture rejected'))),{code:'unconfirmed'});
  await new Promise(resolve=>setImmediate(resolve));
  db.exec('BEGIN IMMEDIATE');db.exec('ROLLBACK');
  assert.throws(()=>store.withLocalReferenceInventory(null),/callback/i);
});

test('reserved local-reference inventory preserves an uncertain JSON assignment and later feed retry',t=>{
  const {assignLocalReference}=require('../config/collectionsCodec.js');
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-inventory-partial-'));
  const jsonPath=path.join(dir,'collections.json'),db=new DatabaseSync(path.join(dir,'feeds.sqlite3'));
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  let loseCommit=false;
  const adapter={prepare:db.prepare.bind(db),exec(sql){const result=db.exec(sql);
    if(sql==='COMMIT'&&loseCommit){loseCommit=false;throw new Error('fixture lost commit acknowledgement');}return result;}};
  const store=initializeManualFeedStore(adapter),url='fixture-photo',feeds={A:[{url,rating:7,title:'PRIVATE-FIXTURE'},{url:'other-photo',rating:4}]};
  const raw=Buffer.from(JSON.stringify({feeds}));fs.writeFileSync(jsonPath,raw);
  const target={url,pool:'A',index:0},id='75f2a975-826c-4cb2-8813-f30c94ff7031';
  const request={...target,id,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(raw)};
  const options={jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,googleProxy:false};
  const prior=store.create({requestId:'9d850243-3496-41ed-872b-33845b0980e2',name:'Missing reference',members:[{source:'local',id}]},allowFixtureSources);
  assert.equal(store.withLocalReferenceInventory(referenceInventory=>assignLocalReference({...options,referenceInventory},request)),null,
    'a reference retained by a feed must not be assigned to another row');
  assert.deepEqual(fs.readFileSync(jsonPath),raw);
  const priorControl=store.readPlaybackControl(prior.id);store.deleteFeed(prior.id,priorControl.revision,()=>true);
  loseCommit=true;
  assert.throws(()=>store.withLocalReferenceInventory(referenceInventory=>assignLocalReference({...options,referenceInventory},request)),{code:'unconfirmed'});
  const saved=fs.readFileSync(jsonPath);assert.equal(JSON.parse(saved).feeds.A[0].localReferenceId,id);
  const recovered=store.withLocalReferenceInventory(referenceInventory=>assignLocalReference({...options,referenceInventory},request));
  assert.equal(recovered.status,'confirmed');assert.deepEqual(fs.readFileSync(jsonPath),saved);
  const target2={url:'other-photo',pool:'A',index:1},id2='3d850243-3496-41ed-872b-33845b0980e2';
  const request2={...target2,id:id2,expected:observeOccurrence(recovered.collections,target2),savedExpected:observeSavedDocument(saved)};
  const options2={...options,collections:recovered.collections};
  const lostRename={...fs,renameSync(from,to){fs.renameSync(from,to);throw new Error('fixture lost rename acknowledgement');}};
  assert.throws(()=>store.withLocalReferenceInventory(referenceInventory=>assignLocalReference({...options2,referenceInventory,fsImpl:lostRename},request2)),{code:'unconfirmed'});
  const saved2=fs.readFileSync(jsonPath);assert.equal(JSON.parse(saved2).feeds.A[1].localReferenceId,id2);
  assert.equal(store.withLocalReferenceInventory(referenceInventory=>assignLocalReference({...options2,referenceInventory},request2)).status,'confirmed');
  assert.deepEqual(fs.readFileSync(jsonPath),saved2);
  const feed={requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Fixture',members:[{source:'local',id}]};
  db.exec("CREATE TRIGGER fail_fixture BEFORE INSERT ON manual_feed_members BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
  assert.throws(()=>store.create(feed,allowFixtureSources),/fixture failure/);
  assert.deepEqual(fs.readFileSync(jsonPath),saved2,'failed SQLite creation must not remove either assigned ID');
  db.exec('DROP TRIGGER fail_fixture');const created=store.create(feed,allowFixtureSources);
  assert.deepEqual(store.read(created.id).members,feed.members);
  assert.deepEqual(store.create(feed,allowFixtureSources),{...created,reconciled:true});
  assert.deepEqual(fs.readFileSync(jsonPath),saved2);
});


test('reserved local-reference inventory query failure refuses the callback and releases admission',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());let fail=false,invoked=false;
  const adapter={exec:db.exec.bind(db),prepare(sql){if(fail && sql.includes('FROM manual_feed_members m LEFT JOIN'))throw new Error('fixture query failure');return db.prepare(sql);}};
  const store=initializeManualFeedStore(adapter);fail=true;
  assert.throws(()=>store.withLocalReferenceInventory(()=>{invoked=true;}),/fixture query failure/);
  assert.equal(invoked,false);fail=false;db.exec('BEGIN IMMEDIATE');db.exec('ROLLBACK');
});

test('reserved local-reference inventory composes with a synthetic process-lifetime flock',t=>{
  const {spawnSync}=require('node:child_process');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-inventory-flock-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const lock=path.join(dir,'writer.lock');
  const program=`const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
    const {spawnSync}=require('node:child_process'),{DatabaseSync}=require('node:sqlite');
    const {acquireWriterOwnership}=require('./server/runtime/writerOwnership.js');
    const {initializeManualFeedStore}=require('./server/services/manualFeedStore.js');
    const {assignLocalReference}=require('./server/config/collectionsCodec.js');
    const {observeOccurrence,observeSavedDocument}=require('./server/domain/occurrenceCuration.js');
    const dir=process.argv[1],lock=path.join(dir,'writer.lock'),jsonPath=path.join(dir,'collections.json');
    acquireWriterOwnership(lock);
    const db=new DatabaseSync(path.join(dir,'feeds.sqlite3')),other=new DatabaseSync(path.join(dir,'feeds.sqlite3'));
    try {
      other.exec('PRAGMA busy_timeout=0');const store=initializeManualFeedStore(db),url='fixture';
      const feeds={A:[{url,rating:6}]},raw=Buffer.from(JSON.stringify({feeds}));fs.writeFileSync(jsonPath,raw);
      const target={url,pool:'A',index:0},id='75f2a975-826c-4cb2-8813-f30c94ff7031';
      const request={...target,id,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(raw)};
      const options={jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,googleProxy:false};
      const result=store.withLocalReferenceInventory(referenceInventory=>{
        assert.equal(spawnSync('/usr/bin/flock',['--nonblock',lock,'/usr/bin/true']).status,1);
        assert.throws(()=>other.exec('BEGIN IMMEDIATE'),/locked|busy/i);
        return assignLocalReference({...options,referenceInventory},request);
      });
      assert.equal(result.status,'assigned');assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].localReferenceId,id);
      other.exec('BEGIN IMMEDIATE');other.exec('ROLLBACK');process.stdout.write('verified');
    } finally {other.close();db.close();}`;
  const environment={...process.env};delete environment.NODE_ENV;
  const child=spawnSync(process.execPath,['-e',program,dir],{cwd:path.join(__dirname,'../..'),env:environment,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);assert.equal(child.stdout,'verified');
  assert.equal(spawnSync('/usr/bin/flock',['--nonblock',lock,'/usr/bin/true']).status,0,'the process exit releases the synthetic lock');
});

test('a deleted feed preview cannot replay against a recycled local ID',t=>{
  const {assignLocalReference}=require('../config/collectionsCodec.js');
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  const {createManualFeedService}=require('./manualFeedService.js');
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-deleted-receipt-')),jsonPath=path.join(dir,'collections.json');
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const store=initializeManualFeedStore(db),id='75f2a975-826c-4cb2-8813-f30c94ff7031';
  const original={requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Old feed',members:[{source:'local',id}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:[{url:'old-row',localReferenceId:id}]}}));
  const service=createManualFeedService({store,observeOwners:()=>({local:{status:'available',collections:JSON.parse(fs.readFileSync(jsonPath)).feeds},
    google:{status:'available',items:[]}}),confirmLocalCollection:()=>true});
  const reviewed={...original,expected:service.preview(original).revision};
  const old=service.create(reviewed);assert.equal(service.read(old.id).members[0].status,'resolved');
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].url,'old-row');
  const control=store.readPlaybackControl(old.id);store.deleteFeed(old.id,control.revision,()=>true);
  const feeds={A:[{url:'different-row'}]},raw=Buffer.from(JSON.stringify({feeds}));fs.writeFileSync(jsonPath,raw);
  const target={url:'different-row',pool:'A',index:0};
  const request={...target,id,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(raw)};
  const options={jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,googleProxy:false};
  const assigned=store.withLocalReferenceInventory(referenceInventory=>assignLocalReference({...options,referenceInventory},request));
  assert.equal(assigned.status,'assigned','current inventory no longer contains the deleted feed reference');
  assert.throws(()=>service.create(reviewed),{code:'preview-conflict'});
  assert.equal(store.list().feeds.length,0,'stale replay must not recreate a deleted feed');
});

test('preview revision refuses a fresh replay after deletion but reconciles a committed retry', t => {
  const { store } = fixture(t), input = sample();
  const revision = store.withCreatePreview(value => value);
  const validate = current => {
    if (current !== revision) throw Object.assign(new Error('Preview changed.'), {code:'preview-conflict'});
    return true;
  };
  const created = store.create(input, validate);
  assert.deepEqual(store.create(input, validate), {...created, reconciled:true});
  const control = store.readPlaybackControl(created.id);
  store.deleteFeed(created.id, control.revision, () => true);
  assert.throws(() => store.create(input, validate), {code:'preview-conflict'});
  assert.equal(store.list().feeds.length, 0);
});

test('a fresh store owner refuses a preview from before restart', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-preview-restart-'));
  const file=path.join(dir,'store.sqlite'), first=new DatabaseSync(file);
  let second;
  t.after(()=>{if(second)second.close();fs.rmSync(dir,{recursive:true,force:true});});
  const old=initializeManualFeedStore(first), revision=old.withCreatePreview(value=>value);
  first.close(); second=new DatabaseSync(file);
  const current=initializeManualFeedStore(second);
  assert.throws(()=>current.create(sample(),actual=>{
    if(actual!==revision) throw Object.assign(new Error('Preview changed.'),{code:'preview-conflict'});
    return true;
  }),{code:'preview-conflict'});
  assert.equal(current.list().feeds.length,0);
});

test('preview holds writer admission and rejects asynchronous observers', async t => {
  const { db, store } = fixture(t);
  let observed = false;
  const revision = store.withCreatePreview(value => {
    observed = true;
    assert.throws(() => db.exec('BEGIN IMMEDIATE'), /transaction/i);
    return value;
  });
  assert(observed); assert.equal(typeof revision, 'string');
  assert.throws(() => store.withCreatePreview(() => Promise.reject(new Error('private'))), /synchronous/);
  await new Promise(setImmediate);
  db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK');
});

test('a second adapter on the same connection invalidates an observed control revision', t => {
  const { db, store: first } = fixture(t);
  const created = first.create(sample(), allowFixtureSources);
  const second = initializeManualFeedStore(db);
  const before = first.readPlaybackControl(created.id).revision;
  second.create({ ...sample(), requestId: '1d850243-3496-41ed-872b-33845b0980e2', name: 'Other set' }, allowFixtureSources);
  assert.notEqual(first.readPlaybackControl(created.id).revision, before);
  assert.throws(() => first.setPlaybackControl(created.id, true, before, () => true), { code: 'playback-conflict' });
});

test('a rolled-back same-connection write conservatively invalidates an earlier revision', t => {
  const { db, store } = fixture(t), created = store.create(sample(), allowFixtureSources);
  const before = store.readPlaybackControl(created.id).revision;
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE manual_feeds SET playback_enabled = 1 WHERE id = ?').run(created.id);
  db.exec('ROLLBACK');
  assert.equal(store.readPlaybackControl(created.id).enabled, false);
  assert.notEqual(store.readPlaybackControl(created.id).revision, before);
  assert.throws(() => store.setPlaybackControl(created.id, true, before, () => true), { code: 'playback-conflict' });
});

test('creating another feed invalidates an observed control revision', t => {
  const { store } = fixture(t), first = store.create(sample(), allowFixtureSources);
  const stale = store.readPlaybackControl(first.id).revision;
  store.create({ ...sample(), requestId: '1d850243-3496-41ed-872b-33845b0980e2', name: 'Other set' }, allowFixtureSources);
  assert.throws(() => store.setPlaybackControl(first.id, true, stale, () => true), {code:'playback-conflict'});
});

test('a create with a lost commit acknowledgement invalidates old control revisions', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  let loseCommit = false;
  const adapter = {prepare:db.prepare.bind(db), exec(sql) {
    const result = db.exec(sql);
    if (sql === 'COMMIT' && loseCommit) { loseCommit = false; throw new Error('lost acknowledgement'); }
    return result;
  }};
  const store = initializeManualFeedStore(adapter), first = store.create(sample(), allowFixtureSources);
  const stale = store.readPlaybackControl(first.id).revision;
  const second = { ...sample(), requestId: '1d850243-3496-41ed-872b-33845b0980e2', name: 'Other set' };
  loseCommit = true;
  assert.throws(() => store.create(second, allowFixtureSources), /lost acknowledgement/);
  assert.throws(() => store.setPlaybackControl(first.id, true, stale, () => true), {code:'playback-conflict'});
  assert.equal(store.create(second, () => assert.fail('committed retry must not revalidate')).reconciled, true);
});


test('missing local replacement preserves ordinal, other references and disabled state at capacity', t => {
  const {randomUUID}=require('node:crypto'),{store}=fixture(t);
  const old={source:'local',id:randomUUID()}, replacement={source:'local',id:randomUUID()};
  const others=Array.from({length:199},(_,index)=>({source:'google',id:'google-'+index}));
  const made=store.create({requestId:randomUUID(),name:'Full',members:[...others.slice(0,80),old,...others.slice(80)]},allowFixtureSources);
  const before=store.read(made.id), revision=store.readPlaybackControl(made.id).revision;
  let checked=false;
  const result=store.replaceMissing(made.id,old,replacement,revision,(a,b)=>{checked=true;assert.deepEqual([a,b],[old,replacement]);return true;});
  assert.equal(checked,true);assert.equal(result.position,81);assert.equal(result.total,200);
  assert.deepEqual(store.read(made.id),{...before,members:before.members.map(member=>member.id===old.id ? replacement : member)});
  assert.throws(()=>store.replaceMissing(made.id,replacement,old,revision,()=>true),{code:'playback-conflict'});
});

test('missing local replacement refuses collisions and validator failure without a partial write', t => {
  const {randomUUID}=require('node:crypto'),{db,store}=fixture(t);
  const old={source:'local',id:randomUUID()}, existing={source:'local',id:randomUUID()}, replacement={source:'local',id:randomUUID()};
  const made=store.create({requestId:randomUUID(),name:'Small',members:[old,existing]},allowFixtureSources);
  const before=store.read(made.id), revision=store.readPlaybackControl(made.id).revision;
  assert.throws(()=>store.replaceMissing(made.id,old,existing,revision,()=>true),{code:'member-conflict'});
  assert.throws(()=>store.replaceMissing(made.id,old,replacement,revision,()=>false),{code:'preview-conflict'});
  assert.throws(()=>store.replaceMissing(made.id,old,old,revision,()=>true),{code:'invalid'});
  assert.deepEqual(store.read(made.id),before);
  db.exec("CREATE TRIGGER reject_replace BEFORE UPDATE ON manual_feed_members BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;");
  assert.throws(()=>store.replaceMissing(made.id,old,replacement,revision,()=>true),/fixture failure/);
  assert.deepEqual(store.read(made.id),before);
});

test('missing local replacement rejects asynchronous validation and contains rejection', async t => {
  const {randomUUID}=require('node:crypto'),{store}=fixture(t);
  const old={source:'local',id:randomUUID()},replacement={source:'local',id:randomUUID()};
  const made=store.create({requestId:randomUUID(),name:'Async',members:[old]},allowFixtureSources);
  const revision=store.readPlaybackControl(made.id).revision;
  assert.throws(()=>store.replaceMissing(made.id,old,replacement,revision,()=>Promise.reject(new Error('private'))),{code:'preview-conflict'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(store.read(made.id).members,[old]);
});


test('missing Google replacement keeps position and refuses cross-source or duplicate changes', t => {
  const {randomUUID}=require('node:crypto'),{store}=fixture(t);
  const old={source:'google',id:'missing-google'},replacement={source:'google',id:'chosen-google'};
  const other=Array.from({length:199},(_,i)=>({source:'google',id:'g-'+i}));
  const made=store.create({requestId:randomUUID(),name:'Google full',members:[...other.slice(0,80),old,...other.slice(80)]},allowFixtureSources);
  const before=store.read(made.id),revision=store.readPlaybackControl(made.id).revision;
  assert.throws(()=>store.replaceMissing(made.id,old,other[0],revision,()=>true),{code:'member-conflict'});
  assert.throws(()=>store.replaceMissing(made.id,old,{source:'local',id:randomUUID()},revision,()=>true),{code:'invalid'});
  assert.throws(()=>store.replaceMissing(made.id,old,replacement,revision,()=>false),{code:'preview-conflict'});
  assert.deepEqual(store.read(made.id),before);
  const result=store.replaceMissing(made.id,old,replacement,revision,(a,b)=>{
    assert.deepEqual([a,b],[old,replacement]);return true;
  });
  assert.equal(result.position,81);assert.equal(result.total,200);
  assert.deepEqual(store.read(made.id),{...before,members:before.members.map(member=>member.id===old.id ? replacement : member)});
  assert.throws(()=>store.replaceMissing(made.id,replacement,old,revision,()=>true),{code:'playback-conflict'});
});

test('restore removed references returns exact original order and preserves other feed fields', t => {
  const {store}=fixture(t), input={...sample(),members:[
    {source:'google',id:'g1'},{source:'local',id:'g1'},
    {source:'google',id:'g2'},{source:'google',id:'g3'}]};
  const made=store.create(input,allowFixtureSources), initial=store.readPlaybackControl(made.id);
  const enabled=store.setPlaybackControl(made.id,true,initial.revision,allowFixtureSources);
  const before=store.read(made.id), removed=store.removeMembers(made.id,[input.members[0],input.members[3]],enabled.revision);
  const entries=[{member:input.members[0],position:1},{member:input.members[3],position:4}], copy=structuredClone(entries);
  let validation;
  const result=store.restoreMembers(made.id,entries,removed.revision,(members,saved)=>{validation={members,saved};return true;});
  assert.deepEqual({id:result.id,restored:result.restored,total:result.total},{id:made.id,restored:2,total:4});
  assert.deepEqual(store.read(made.id),before);
  assert.deepEqual(validation.members,[input.members[0],input.members[3]]);
  assert.deepEqual(validation.saved.members,[input.members[1],input.members[2]]);
  assert.deepEqual(entries,copy); assert.notEqual(result.revision,removed.revision);
  assert.throws(()=>store.restoreMembers(made.id,entries,removed.revision,allowFixtureSources),{code:'playback-conflict'});
});

test('restore removed references rejects malformed order, duplicates, stale revisions and refused sources', t => {
  const {store}=fixture(t), input={...sample(),members:[{source:'google',id:'g1'},{source:'google',id:'g2'},{source:'google',id:'g3'}]};
  const made=store.create(input,allowFixtureSources),old=store.readPlaybackControl(made.id).revision;
  const removed=store.removeMembers(made.id,[input.members[0],input.members[2]],old), before=store.read(made.id);
  const entries=[{member:input.members[0],position:1},{member:input.members[2],position:3}];
  assert.throws(()=>store.restoreMembers(made.id,entries,old,allowFixtureSources),{code:'playback-conflict'});
  for(const invalid of [[],[{member:input.members[0],position:0}],[{member:input.members[0],position:4}],
    [{member:input.members[0],position:1},{member:input.members[2],position:1}],
    [{member:input.members[0],position:3},{member:input.members[2],position:1}],
    [{member:input.members[0],position:1},{member:input.members[0],position:2}],
    [{member:input.members[0],position:1,extra:true}]]) {
    assert.throws(()=>store.restoreMembers(made.id,invalid,removed.revision,allowFixtureSources));
    assert.deepEqual(store.read(made.id),before);
  }
  assert.throws(()=>store.restoreMembers(made.id,entries,removed.revision,()=>false));
  assert.deepEqual(store.read(made.id),before);
});

test('restore removed references rolls back every member if reinsertion fails', t => {
  const {db,store}=fixture(t),input={...sample(),members:[{source:'google',id:'g1'},{source:'google',id:'g2'},{source:'google',id:'g3'}]};
  const made=store.create(input,allowFixtureSources),rev=store.readPlaybackControl(made.id).revision;
  const removed=store.removeMembers(made.id,[input.members[0]],rev),before=store.read(made.id);
  db.exec("CREATE TRIGGER reject_restore BEFORE INSERT ON manual_feed_members WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT, 'injected restore failure'); END;");
  assert.throws(()=>store.restoreMembers(made.id,[{member:input.members[0],position:1}],removed.revision,allowFixtureSources),/injected restore failure/);
  assert.deepEqual(store.read(made.id),before);
  assert.notEqual(store.readPlaybackControl(made.id).revision,removed.revision,'failed writes conservatively invalidate the receipt');
});

test('restore respects capacity and refuses a reference already in the feed', t => {
  const {store}=fixture(t),members=Array.from({length:200},(_,i)=>({source:'google',id:'capacity-'+i}));
  const made=store.create({...sample(),members},allowFixtureSources),rev=store.readPlaybackControl(made.id).revision;
  const removed=store.removeMembers(made.id,[members[123]],rev);
  const restored=store.restoreMembers(made.id,[{member:members[123],position:124}],removed.revision,allowFixtureSources);
  assert.equal(restored.total,200);assert.deepEqual(store.read(made.id).members,members);
  assert.throws(()=>store.restoreMembers(made.id,[{member:{source:'google',id:'extra'},position:1}],restored.revision,allowFixtureSources),{code:'member-limit'});
  const removedAgain=store.removeMembers(made.id,[members[123]],restored.revision);
  assert.throws(()=>store.restoreMembers(made.id,[{member:members[0],position:1}],removedAgain.revision,allowFixtureSources),{code:'member-conflict'});
  assert.equal(store.read(made.id).members.length,199);
});

test('reserved inventory composes read-only feed observations under the same admission', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-inventory-'));
  const first=new DatabaseSync(path.join(dir,'feeds.sqlite3')), second=new DatabaseSync(path.join(dir,'feeds.sqlite3'));
  t.after(()=>{second.close();first.close();fs.rmSync(dir,{recursive:true,force:true});});
  second.exec('PRAGMA busy_timeout=0');
  const store=initializeManualFeedStore(first);
  const a=store.create({...sample(),name:'First'},allowFixtureSources);
  const b=store.create({...sample(),requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Second',members:[{source:'google',id:'google-1'}]},allowFixtureSources);
  store.setPlaybackControl(b.id,true,store.readPlaybackControl(b.id).revision,()=>true);
  const before=first.prepare('SELECT total_changes() AS count').get().count;
  let escapedReader;
  const seen=store.withReferenceInventory((inventory,reader)=>{
    escapedReader=reader;
    assert.deepEqual(inventory.googleIds,['google-1']);
    assert.deepEqual(Object.keys(reader).sort(),['list','read']);
    const list=reader.list();assert.equal(list.complete,true);
    assert.throws(()=>second.exec('BEGIN IMMEDIATE'),/locked|busy/i);
    return list.feeds.map(feed=>reader.read(feed.id));
  });
  assert.deepEqual(seen.map(feed=>({name:feed.name,enabled:feed.playbackEnabled,members:feed.members})),[
    {name:'First',enabled:false,members:sample().members},
    {name:'Second',enabled:true,members:[{source:'google',id:'google-1'}]}
  ]);
  assert.equal(first.prepare('SELECT total_changes() AS count').get().count,before);
  assert.throws(()=>escapedReader.list(),/admission ended/);
  assert.throws(()=>escapedReader.read(a.id),/admission ended/);
  second.exec('BEGIN IMMEDIATE');second.exec('ROLLBACK');
  assert.equal(store.read(a.id).name,'First');
});
