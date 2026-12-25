const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadCollectionsSnapshot, saveCollectionsSnapshot } = require('./collectionsCodec.js');

test('occurrence curation plans one duplicate and refuses stale observations', () => {
  const {observeOccurrence, planOccurrenceCuration} = require('../domain/occurrenceCuration.js');
  const feeds = {A:[{url:'same',rating:3,title:'first'}, {url:'same',rating:3,title:'second'}], B:[{url:'same',rating:8}]};
  const target = {url:'same',pool:'A',index:1};
  const expected = observeOccurrence(feeds,target);
  const request = {...target,expected,patch:{rating:1,loved:true}};
  const before = structuredClone(feeds), next = planOccurrenceCuration(feeds,request);
  assert.deepEqual(feeds,before);
  assert.deepEqual(next.A, [feeds.A[0], {...feeds.A[1],rating:1,loved:true}]);
  assert.deepEqual(next.B,feeds.B);
  const reordered = {...feeds,A:[...feeds.A].reverse()};
  assert.equal(planOccurrenceCuration(reordered,request),null,'same URL and score do not authorize a reordered row');
  assert.equal(planOccurrenceCuration({...feeds,B:[{...feeds.B[0],title:'changed'}]},request),null);
  assert.equal(planOccurrenceCuration(feeds,{...request,index:0}),null);
  assert.equal(planOccurrenceCuration(feeds,{...request,patch:{title:'not allowed'}}),null);
  assert.equal(planOccurrenceCuration(feeds,{...request,extra:true}),null);
  assert.equal(observeOccurrence(feeds,{...target,pool:'missing'}),null);
});

test('occurrence curation owner writes one row and fails closed on divergence or uncertain rename', t => {
  const previousEnv=process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-occurrence-curation-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const feeds={A:[{url:'same',rating:3,title:'first'},{url:'same',rating:3,title:'second'}],B:[{url:'same',rating:8}]};
  const snapshot={feeds,privatePhotoComments:{entries:{same:'private'}},settings:{keep:true}};
  fs.writeFileSync(jsonPath,JSON.stringify(snapshot));
  const {observeOccurrence}=require('../domain/occurrenceCuration.js');
  const {commitOccurrenceCuration}=require('./collectionsCodec.js');
  const target={url:'same',pool:'A',index:1};
  const request={...target,expected:observeOccurrence(feeds,target),patch:{rating:1,loved:true}};
  const options={jsonPath,collections:structuredClone(feeds)};
  const original=fs.readFileSync(jsonPath,'utf8');
  assert.equal(commitOccurrenceCuration({...options,externalCollections:{remote:[{url:'same'}]}},request),null);
  assert.equal(commitOccurrenceCuration({...options,collections:{...feeds,A:[...feeds.A].reverse()}},request),null);
  const noWrite={...fs,renameSync(){throw new Error('no-op must not write');}};
  assert.deepEqual(commitOccurrenceCuration({...options,fsImpl:noWrite},{...request,patch:{rating:3}}),feeds);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
  const next=commitOccurrenceCuration(options,request), disk=JSON.parse(fs.readFileSync(jsonPath));
  assert.deepEqual(disk.feeds,next);assert.equal(disk.feeds.A[0].rating,3);assert.equal(disk.feeds.A[1].rating,1);
  assert.equal(disk.feeds.B[0].rating,8);assert.deepEqual(disk.privatePhotoComments,snapshot.privatePhotoComments);
  assert.deepEqual(disk.settings,snapshot.settings);assert.deepEqual(options.collections,feeds,'owner does not publish runtime');
  const committed=fs.readFileSync(jsonPath,'utf8');
  const refuseWrites={...fs,writeFileSync(){throw new Error('reconciliation must not write');}};
  assert.deepEqual(commitOccurrenceCuration({...options,fsImpl:refuseWrites},request),next,'original request reconciles without rewriting');
  assert.equal(commitOccurrenceCuration({...options,collections:next},request),null,'old token cannot repeat a write');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),committed);
  const nextRequest={...target,expected:observeOccurrence(next,target),patch:{rating:9,loved:false}};
  const failAfterRename={...fs,renameSync(...args){fs.renameSync(...args);throw new Error('lost acknowledgement');}};
  assert.throws(()=>commitOccurrenceCuration({...options,collections:next,fsImpl:failAfterRename},nextRequest),/not confirmed/);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[1].rating,9);
  const withOtherChanges=JSON.parse(fs.readFileSync(jsonPath));
  withOtherChanges.settings.keep='changed independently';
  fs.writeFileSync(jsonPath,JSON.stringify(withOtherChanges));
  const uncertain=fs.readFileSync(jsonPath,'utf8');
  const recovered=commitOccurrenceCuration({...options,collections:next,fsImpl:refuseWrites},nextRequest);
  assert.deepEqual(recovered,JSON.parse(uncertain).feeds);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),uncertain,'unconfirmed retry does not rewrite');
  assert.equal(commitOccurrenceCuration({...options,collections:next,externalCollections:{remote:[{url:'same'}]}},nextRequest),null);
  assert.equal(commitOccurrenceCuration({...options,collections:next,googleProxy:true},nextRequest),null);
  assert.equal(commitOccurrenceCuration({...options,collections:next},{...nextRequest,patch:{rating:8}}),null);
  assert.equal(commitOccurrenceCuration({...options,collections:next},{...nextRequest,index:0}),null);
  assert.equal(commitOccurrenceCuration({...options,collections:{...next,B:[{...next.B[0],title:'changed'}]}},nextRequest),null);
  for (const changed of [
    {...recovered,A:[recovered.A[0],{...recovered.A[1],loved:true}]},
    {...recovered,A:[recovered.A[0],{...recovered.A[1],title:'changed'}]},
    {...recovered,A:[...recovered.A].reverse()},
    {...recovered,B:[{...recovered.B[0],rating:7}]},
    {...recovered,B:[]}
  ]) {
    const divergent=JSON.stringify({...snapshot,feeds:changed});
    fs.writeFileSync(jsonPath,divergent);
    assert.equal(commitOccurrenceCuration({...options,collections:next,fsImpl:refuseWrites},nextRequest),null);
    assert.equal(fs.readFileSync(jsonPath,'utf8'),divergent);
  }
  fs.writeFileSync(jsonPath,uncertain);
  const fresh={...nextRequest,expected:observeOccurrence(recovered,target)};
  assert.equal(commitOccurrenceCuration({...options,collections:next,fsImpl:refuseWrites},fresh),null,'fresh disk observation does not authorize stale runtime');
  process.env.NODE_ENV='test';
  assert.throws(()=>commitOccurrenceCuration(options,request),/disabled in test mode/);
});

test('strict snapshot compares prior feeds before replacing saved photos', t => {
  const env = process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(() => { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-strict-snapshot-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const jsonPath = path.join(dir, 'collections.json');
  const previous = {A:[{url:'fixture-a',rating:4},{url:'fixture-b',rating:3}]};
  const proposed = {A:[previous.A[0],{...previous.A[1],rating:7}]};
  const saved = {feeds:{A:[{...previous.A[0],rating:9},previous.A[1]]},privatePhotoComments:{entries:{fixture:'private'}}};
  const original = JSON.stringify(saved); fs.writeFileSync(jsonPath,original);
  const options = {jsonPath,collections:proposed,previousCollections:previous,state:{},rejectDuplicateUrls:true};
  assert.throws(() => saveCollectionsSnapshot(options), {code:'COLLECTION_PHOTOS_CHANGED'});
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
  assert.throws(() => saveCollectionsSnapshot({...options,previousCollections:{A:[null]}}), {code:'INVALID_COLLECTIONS_SNAPSHOT'});
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
  fs.writeFileSync(jsonPath,JSON.stringify({...saved,feeds:previous}));
  saveCollectionsSnapshot(options);
  const result=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.equal(result.feeds.A[0].rating,4); assert.equal(result.feeds.A[1].rating,7);
  assert.deepEqual(result.privatePhotoComments,saved.privatePhotoComments);
});

test('unavailable unique entries survive load, strict save, and reload', (t) => {
  // Exercise real file persistence even when the parent test runner uses NODE_ENV=test.
  const previousEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-occurrence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const rows = [{ url: 'unavailable', rating: 1, isBroken: true, title: 'retained' }];
  fs.writeFileSync(jsonPath, JSON.stringify({ feeds: { pool: rows } }));
  const options = { jsonPath, defaultCollections: { pool: [{ url: 'default' }] }, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) };
  const loaded = loadCollectionsSnapshot(options);
  assert.equal(loaded.duplicatesRemoved, false);
  assert.deepEqual(loaded.collections.pool.map(({url, rating, isBroken, title}) => ({url, rating, isBroken, title})), rows);
  saveCollectionsSnapshot({ jsonPath, collections: loaded.collections, state: loaded.persistedState, rejectDuplicateUrls: true });
  const reloaded = loadCollectionsSnapshot(options);
  assert.deepEqual(reloaded.collections.pool.map(({url, rating, isBroken, title}) => ({url, rating, isBroken, title})), rows);
});

test('empty categories still receive defaults', () => {
  const { normalizePersistedSnapshot } = require('./collectionsCodec.js');
  const result = normalizePersistedSnapshot({feeds: {pool: []}}, {defaultCollections: {pool: [{url: 'default'}]}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({})});
  assert.equal(result.collections.pool[0].url, 'default');
});

test('unavailable-only persisted pool remains stored but produces no playback candidates', () => {
  const { normalizePersistedSnapshot } = require('./collectionsCodec.js');
  const { buildBalancedFeed, selectSmartPhotoFromFeed } = require('../domain/selectors.js');
  const rows = [{ url: 'banned', rating: 1 }, { url: 'broken', isBroken: true }];
  const { collections } = normalizePersistedSnapshot({ feeds: { pool: rows } }, {
    defaultCollections: { pool: [{ url: 'default' }] }, defaultState: {}, buildFeedConfigsFromKeywords: () => ({})
  });
  assert.deepEqual(collections.pool.map(({ url }) => url), ['banned', 'broken']);
  const photos = buildBalancedFeed({ selectedCategories: ['pool'], collections, rng: () => 0 });
  assert.deepEqual(photos, []);
  assert.equal(selectSmartPhotoFromFeed({ photos, now: new Date(2026, 0, 1), rng: () => 0 }), null);
});

// Legacy callers may swallow this error, but the saved file must remain intact.
test('legacy save refuses to erase duplicate occurrences already on disk', (t) => {
  const previousEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const original = JSON.stringify({ feeds: { A: [{ url: 'same', title: 'first' }], B: [{ url: 'same', title: 'second' }] } }, null, 2);
  fs.writeFileSync(jsonPath, original);
  for (const options of [{}, { rejectDuplicateUrls: false }]) {
    assert.throws(() => saveCollectionsSnapshot({ jsonPath, collections: { A: [{ url: 'same' }] }, state: {}, ...options }), { code: 'DUPLICATE_COLLECTION_URLS' });
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), original);
  }
  fs.writeFileSync(jsonPath, JSON.stringify({ feeds: { A: [{ url: 'same' }] } }));
  saveCollectionsSnapshot({ jsonPath, collections: { A: [{ url: 'same', title: 'updated' }] }, state: {} });
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].title, 'updated');
});


test('legacy save refuses newly proposed duplicate occurrences without modifying disk', (t) => {
  const previousEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-proposed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const original = JSON.stringify({ feeds: { A: [{ url: 'existing' }] } });
  fs.writeFileSync(jsonPath, original);
  const collections = { A: [{ url: 'same', title: 'first' }], B: [{ url: 'same', title: 'second' }] };
  for (const options of [{}, { rejectDuplicateUrls: false }, { rejectDuplicateUrls: true }]) {
    assert.throws(() => saveCollectionsSnapshot({ jsonPath, collections, state: {}, ...options }), { code: 'DUPLICATE_COLLECTION_URLS' });
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), original);
  }
});


test('save refuses malformed persisted feeds without changing the file', (t) => {
  const previousEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-invalid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  for (const snapshot of [null, [], {feeds: null}, {feeds: []}, {feeds: {pool: {unexpected: 'data'}}}, {feeds: {pool: [null]}}, {feeds: {pool: [{}]}}, {feeds: {pool: [{url: ''}]}}, {feeds: {pool: ['row']}}]) {
    const original = JSON.stringify(snapshot);
    fs.writeFileSync(jsonPath, original);
    assert.throws(() => saveCollectionsSnapshot({jsonPath, collections: {pool: [{url: 'valid'}]}, state: {}}), {code: 'INVALID_COLLECTIONS_SNAPSHOT'});
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), original);
  }
  fs.writeFileSync(jsonPath, JSON.stringify({feeds: {pool: []}}));
  saveCollectionsSnapshot({jsonPath, collections: {pool: [{url: 'valid'}]}, state: {}});
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.pool[0].url, 'valid');
});

// Proposed malformed rows must not be silently dropped by the serializer.
test('save refuses malformed proposed feeds without changing disk', (t) => {
  const previousEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-invalid-proposed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const original = JSON.stringify({ feeds: { pool: [{ url: 'existing' }] } });
  fs.writeFileSync(jsonPath, original);
  for (const collections of [null, [], {pool: null}, {pool: [null]}, {pool: [{}]}, {pool: [{url: ''}]}, {pool: ['row']}]) {
    assert.throws(() => saveCollectionsSnapshot({jsonPath, collections, state: {}}), {code: 'INVALID_COLLECTIONS_SNAPSHOT'});
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), original);
  }
  saveCollectionsSnapshot({jsonPath, collections: {pool: [{url: 'valid'}]}, state: {}});
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.pool[0].url, 'valid');
});

// Storage and playback are separate: excluded provider rows must survive writes.
test('premium Unsplash rows survive a save but never enter the balanced feed', (t) => {
  const previousEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previousEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-premium-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const rows = [
    { url: 'https://plus.unsplash.com/example', source: 'unsplash', title: 'keep' },
    { url: 'https://example.invalid/premium', source: 'unsplash', premium: true, title: 'also keep' }
  ];
  fs.writeFileSync(jsonPath, JSON.stringify({ feeds: { pool: rows } }));
  const options = { jsonPath, defaultCollections: { pool: [{ url: 'default' }] }, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) };
  const loaded = loadCollectionsSnapshot(options);
  assert.deepEqual(loaded.collections.pool.map(({url, title}) => ({url, title})), rows.map(({url, title}) => ({url, title})));
  const { buildBalancedFeed, selectSmartPhotoFromFeed } = require('../domain/selectors.js');
  const photos = buildBalancedFeed({ selectedCategories: ['pool'], collections: loaded.collections, rng: () => 0 });
  assert.deepEqual(photos, []);
  assert.equal(selectSmartPhotoFromFeed({ photos, now: new Date(2026, 0, 1), rng: () => 0 }), null);
  saveCollectionsSnapshot({ jsonPath, collections: loaded.collections, state: loaded.persistedState, rejectDuplicateUrls: true });
  assert.deepEqual(loadCollectionsSnapshot(options).collections.pool.map(({url, title}) => ({url, title})), rows.map(({url, title}) => ({url, title})));
});


test('balanced playback excludes a known premium alias in another pool', () => {
  const { buildBalancedFeed } = require('../domain/selectors.js');
  const collections = { chosen: [{url: 'shared'}, {url: 'allowed'}] };
  const externalCollections = { unselected: [{url: 'shared', source: 'unsplash', premium: true}] };
  const feed = buildBalancedFeed({selectedCategories: ['chosen'], collections, externalCollections, rng: () => 0});
  assert.deepEqual(feed.map(({url}) => url), ['allowed']);
});


test('load retains duplicate aliases and blocks premium playback without rewriting disk', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-alias-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const original = JSON.stringify({feeds: {A: [{url: 'shared', title: 'first'}], B: [{url: 'shared', title: 'premium', source: 'unsplash', premium: true}]}});
  fs.writeFileSync(jsonPath, original);
  const result = loadCollectionsSnapshot({jsonPath, defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({})});
  assert.equal(result.duplicatesDetected, true);
  assert.equal(result.duplicatesRemoved, false);
  assert.equal(result.collections.A[0].title, 'first');
  assert.equal(result.collections.B[0].title, 'premium');
  const { buildBalancedFeed } = require('../domain/selectors.js');
  assert.deepEqual(buildBalancedFeed({ selectedCategories: ['A'], collections: result.collections, rng: () => 0 }), []);
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), original);
});


test('new default snapshot preserves duplicate occurrences on disk and reload', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-default-occurrence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const options = { jsonPath, defaultCollections: { A: [{url: 'same', title: 'first'}], B: [{url: 'same', title: 'second'}] }, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) };
  const created = loadCollectionsSnapshot(options);
  assert.equal(created.needsInitialFile, true);
  assert.equal(fs.existsSync(jsonPath), false);
  require('./collectionsCodec.js').createInitialCollectionsSnapshot(jsonPath, created);
  const disk = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(disk.feeds.A[0].title, 'first');
  assert.equal(disk.feeds.B[0].title, 'second');
  const reloaded = loadCollectionsSnapshot(options);
  assert.equal(reloaded.duplicatesDetected, true);
  assert.equal(reloaded.collections.B[0].title, 'second');
});


test('initial collection publication never overwrites a winning creator and cleans its stage', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-initial-race-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const jsonPath = path.join(dir, 'collections.json');
  const snapshot = loadCollectionsSnapshot({ jsonPath, defaultCollections: {A:[{url:'seed'}]},
    defaultState:{}, buildFeedConfigsFromKeywords:()=>({}) });
  const winner = JSON.stringify({feeds:{A:[{url:'winner'}]}});
  const fsImpl = {...fs, linkSync(from,to) {
    fs.writeFileSync(to, winner, {flag:'wx'});
    fs.linkSync(from,to);
  }};
  assert.throws(() => require('./collectionsCodec.js').createInitialCollectionsSnapshot(jsonPath, snapshot, fsImpl), {code:'EEXIST'});
  assert.equal(fs.readFileSync(jsonPath,'utf8'), winner);
  assert.deepEqual(fs.readdirSync(dir), ['collections.json']);
  assert.equal(loadCollectionsSnapshot({jsonPath,defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})}).collections.A[0].url,'winner');
});

test('initial stage and link failures do not publish partial data or leave owned stages', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-initial-fail-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const jsonPath = path.join(dir, 'collections.json');
  const snapshot = loadCollectionsSnapshot({jsonPath,defaultCollections:{A:[]},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
  for (const operation of ['writeFileSync','linkSync']) {
    const fsImpl = {...fs, [operation](...args) {
      if (operation === 'writeFileSync') fs.writeFileSync(args[0], 'partial', args[2]);
      throw new Error('injected failure');
    }};
    assert.throws(() => require('./collectionsCodec.js').createInitialCollectionsSnapshot(jsonPath, snapshot, fsImpl), /injected failure/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('initial cleanup retry succeeds and a fresh load can recover', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-initial-cleanup-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'), options={jsonPath,defaultCollections:{A:[{url:'seed'}]},
    defaultState:{},buildFeedConfigsFromKeywords:()=>({})};
  const snapshot=loadCollectionsSnapshot(options);let calls=0;
  const fsImpl={...fs,rmSync(...args) {
    if (++calls === 1) throw new Error('cleanup unconfirmed');
    return fs.rmSync(...args);
  }};
  require('./collectionsCodec.js').createInitialCollectionsSnapshot(jsonPath,snapshot,fsImpl);
  assert.equal(calls,2);
  assert.equal(loadCollectionsSnapshot(options).collections.A[0].url,'seed');
  assert.equal(loadCollectionsSnapshot(options).needsInitialFile,undefined);
  assert.deepEqual(fs.readdirSync(dir),['collections.json']);
});

test('overlapping collection stages are isolated and preserve an unrelated legacy temporary file', (t) => {
  const { writeCollectionsFile } = require('./collectionsCodec.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-stages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'collections.json');
  fs.writeFileSync(target, 'original');
  fs.writeFileSync(target + '.tmp', 'other writer');
  let nested = false;
  const interleaved = { ...fs, writeFileSync(file, data, options) {
    fs.writeFileSync(file, data, options);
    if (!nested) {
      nested = true;
      writeCollectionsFile(target, 'second');
    }
  }};
  writeCollectionsFile(target, 'first', interleaved);
  assert.equal(fs.readFileSync(target, 'utf8'), 'first'); // Last rename wins; not a transaction.
  assert.equal(fs.readFileSync(target + '.tmp', 'utf8'), 'other writer');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['collections.json', 'collections.json.tmp']);
});

test('failed collection stage or rename leaves original bytes and removes its own stage', (t) => {
  const { writeCollectionsFile } = require('./collectionsCodec.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-stage-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'collections.json');
  fs.writeFileSync(target, 'original');
  for (const operation of ['writeFileSync', 'renameSync']) {
    const failing = { ...fs, [operation](...args) {
      if (operation === 'writeFileSync') fs.writeFileSync(args[0], 'partial', args[2]);
      throw new Error('injected failure');
    }};
    assert.throws(() => writeCollectionsFile(target, 'new', failing), /injected failure/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync(dir), ['collections.json']);
  }
});

test('nullish collection stage failures retain the original value and clean up', (t) => {
  const { writeCollectionsFile } = require('./collectionsCodec.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-nullish-stage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'collections.json');
  fs.writeFileSync(target, 'original');
  for (const operation of ['writeFileSync', 'renameSync']) {
    for (const failure of [null, undefined]) {
      const failing = { ...fs, [operation](...args) {
        if (operation === 'writeFileSync') fs.writeFileSync(args[0], 'partial', args[2]);
        throw failure;
      } };
      let caught = false;
      try { writeCollectionsFile(target, 'new', failing); } catch (error) { caught = true; assert.equal(error, failure); }
      assert.equal(caught, true);
      assert.equal(fs.readFileSync(target, 'utf8'), 'original');
      assert.deepEqual(fs.readdirSync(dir), ['collections.json']);
    }
  }
});

test('exclusive stage collision never removes another writer’s file', (t) => {
  const { writeCollectionsFile } = require('./collectionsCodec.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-stage-collision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'collections.json');
  fs.writeFileSync(target, 'original');
  let colliding;
  const collision = { ...fs, writeFileSync(file) {
    colliding = file;
    fs.writeFileSync(file, 'other writer', { flag: 'wx' });
    throw Object.assign(new Error('collision'), { code: 'EEXIST' });
  }};
  assert.throws(() => writeCollectionsFile(target, 'new', collision), {code:'EEXIST'});
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  assert.equal(fs.readFileSync(colliding, 'utf8'), 'other writer');
});

// These TODO oracles simulate an uncooperative independent writer, not a
// participating lock client. Advisory locks alone cannot make them pass.
test('occurrence save retains an independent writer update before rename', { todo: 'cross-process writer coordination' }, t => {
  const previous = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-occurrence-race-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const jsonPath = path.join(dir, 'collections.json');
  const feeds = { A: [{ url: 'synthetic', rating: 3 }] };
  fs.writeFileSync(jsonPath, JSON.stringify({ feeds, settings: { label: 'before' } }));
  const { observeOccurrence } = require('../domain/occurrenceCuration.js');
  const { commitOccurrenceCuration } = require('./collectionsCodec.js');
  const target = { url: 'synthetic', pool: 'A', index: 0 };
  const request = { ...target, expected: observeOccurrence(feeds, target), patch: { rating: 7 } };
  const fsImpl = { ...fs, renameSync(from, to) {
    const independent = JSON.parse(fs.readFileSync(to, 'utf8'));
    independent.settings.label = 'other-writer';
    fs.writeFileSync(to, JSON.stringify(independent));
    fs.renameSync(from, to);
  } };
  commitOccurrenceCuration({ jsonPath, collections: structuredClone(feeds), fsImpl }, request);
  const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(saved.feeds.A[0].rating, 7);
  assert.equal(saved.settings.label, 'other-writer');
});

test('comment save retains an independent feed update before rename', { todo: 'cross-process writer coordination' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-comment-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonPath = path.join(dir, 'collections.json');
  const photo = { url: 'https://example.invalid/synthetic.jpg' };
  fs.writeFileSync(jsonPath, JSON.stringify({ feeds: { A: [{ ...photo, rating: 3 }] } }));
  const fsImpl = { ...fs, renameSync(from, to) {
    const independent = JSON.parse(fs.readFileSync(to, 'utf8'));
    independent.feeds.A[0].rating = 9;
    fs.writeFileSync(to, JSON.stringify(independent));
    fs.renameSync(from, to);
  } };
  const { createPhotoCommentStore } = require('../services/photoComments.js');
  assert.equal(createPhotoCommentStore({ jsonPath, fsImpl }).write(photo, 'synthetic note', '').comment, 'synthetic note');
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).feeds.A[0].rating, 9);
});

test('generic snapshot save preserves opaque top-level extensions without reviving omitted managed fields',t=>{
  const previousEnv=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-opaque-extension-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const {buildPersistedSnapshot}=require('./collectionsCodec.js');
  const fullState={widgets:{},searchKeywords:{},feedConfigs:{},poolPolicies:{},autoLocation:true,manualLocation:{},
    visionConfig:{},scaleMode:'cover',splitPortrait:false,splitCropPercent:50,excludedKeywords:[]};
  const managed=buildPersistedSnapshot({A:[{url:'one'}]},fullState,1);
  const current={...managed,...JSON.parse('{"privatePhotoComments":{"version":1,"entries":{"url:one":"private"}},"extension":{"nested":[1,{"keep":true}]},"__proto__":{"safe":"data"}}'),lastFeedUpdated:9};
  fs.writeFileSync(jsonPath,JSON.stringify(current));
  saveCollectionsSnapshot({jsonPath,collections:{A:[{url:'one',rating:7}]},state:{}});
  const saved=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.deepEqual(saved.extension,current.extension);
  assert.deepEqual(saved.privatePhotoComments,current.privatePhotoComments);
  assert.equal(Object.hasOwn(saved,'__proto__'),true);assert.deepEqual(saved.__proto__,{safe:'data'});
  const minimal=buildPersistedSnapshot({A:[{url:'one',rating:7}]},{},1);
  for(const key of Object.keys(managed)) assert.equal(Object.hasOwn(saved,key),Object.hasOwn(minimal,key),
    `managed field ${key} must retain existing omission behavior`);
  assert.equal(saved.lastFeedUpdated,9);assert.equal(saved.feeds.A[0].rating,7);
});

test('unknown extension numeric values are preserved without JavaScript precision loss',t=>{
  const previousEnv=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-opaque-numbers-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  fs.writeFileSync(jsonPath,'{"feeds":{"A":[{"url":"one"}]},"extension":{"values":[9007199254740993,1e400,-0,0.10000000000000001]}}');
  saveCollectionsSnapshot({jsonPath,collections:{A:[{url:'one',rating:7}]},state:{}});
  const saved=fs.readFileSync(jsonPath,'utf8');
  for(const number of ['9007199254740993','1e400','-0','0.10000000000000001']) assert.ok(saved.includes(number),`retains numeric lexeme ${number}`);
  assert.equal(JSON.parse(saved).feeds.A[0].rating,7);
});

const codecWithParser = parser => {
  const {compileFunction}=require('node:vm'),{createRequire}=require('node:module');
  const filename=path.join(__dirname,'collectionsCodec.js'), nativeRequire=createRequire(filename), loaded={exports:{}};
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require','process'],{filename})(loaded,request=>{
    if(request==='jsonc-parser') {if(parser instanceof Error) throw parser;return parser;}
    return nativeRequire(request);
  },process);
  return loaded.exports;
};

test('missing declared parser fails module loading rather than silently accepting writes',()=>{
  assert.throws(()=>codecWithParser(new Error('fixture unavailable')),/fixture unavailable/);
  assert.throws(()=>codecWithParser({}),/Collection JSON parser unavailable/);
});

test('unknown extensions preserve duplicate member names and original numeric lexemes',t=>{
  const previousEnv=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-opaque-duplicates-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const first='"extension":{"x":1,"x":2,"large":9007199254740993,"huge":1e400}';
  const second='"extension":{"nested":[-0,0.10000000000000001]}';
  fs.writeFileSync(jsonPath,'{"feeds":{"A":[{"url":"one"}]},'+first+','+second+'}');
  saveCollectionsSnapshot({jsonPath,collections:{A:[{url:'one',rating:7}]},state:{}});
  const saved=fs.readFileSync(jsonPath,'utf8');
  assert.ok(saved.includes(first),'first unknown member and its nested duplicate survive verbatim');
  assert.ok(saved.includes(second),'second duplicate unknown member survives verbatim');
  assert.equal(JSON.parse(saved).feeds.A[0].rating,7);
});

test('inconsistent parser ranges never replace the saved collection',t=>{
  const previousEnv=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-opaque-bad-parser-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const original='{"feeds":{"A":[{"url":"one"}]},"extension":{"count":3}}';
  fs.writeFileSync(jsonPath,original);
  const codec=codecWithParser({visit:require('jsonc-parser').visit,parseTree:()=>({type:'object',children:[{type:'property',offset:0,length:0,children:[{value:'extension'},{}]}]})});
  assert.throws(()=>codec.saveCollectionsSnapshot({jsonPath,collections:{A:[{url:'one'}]},state:{}}),/Cannot safely preserve/);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
});

test('valid-looking truncated parser ranges never replace the saved collection',t=>{
  const previousEnv=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-opaque-prefix-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const original='{"feeds":{"A":[{"url":"one"}]},"extension":100}';
  fs.writeFileSync(jsonPath,original);
  const key=original.indexOf('"extension"'), value=original.indexOf('100',key);
  const codec=codecWithParser({visit:require('jsonc-parser').visit,parseTree:()=>({type:'object',children:[{type:'property',offset:key,length:value-key+1,
    children:[{value:'extension',offset:key,length:'"extension"'.length},{offset:value,length:1}]}]})});
  assert.throws(()=>codec.saveCollectionsSnapshot({jsonPath,collections:{A:[{url:'one'}]},state:{}}),/Cannot safely preserve/);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),original);
});

test('unknown extensions in invalid UTF-8 never replace the saved collection',t=>{
  const previousEnv=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-opaque-utf8-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const original=Buffer.concat([Buffer.from('{"feeds":{"A":[{"url":"one"}]},"extension":{"text":"'),Buffer.from([0xff]),Buffer.from('"}}')]);
  fs.writeFileSync(jsonPath,original);
  assert.throws(()=>saveCollectionsSnapshot({jsonPath,collections:{A:[{url:'one'}]},state:{}}),/Cannot safely preserve/);
  assert.deepEqual(fs.readFileSync(jsonPath),original);
});

test('collection writers do not replace invalid UTF-8 in known sections',t=>{
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-known-invalid-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {saveCollectionsSnapshot,commitPhotoCuration,commitOccurrenceCuration}=require('./collectionsCodec.js');
  const {projectPhotoCuration}=require('../domain/photoCuration.js');
  const {observeOccurrence}=require('../domain/occurrenceCuration.js');
  const url='synthetic',feeds={A:[{url,rating:3,title:'\ufffd'}]};
  const raw=Buffer.concat([Buffer.from('{"feeds":{"A":[{"url":"synthetic","rating":3,"title":"'),Buffer.from([0xff]),Buffer.from('"}]}}')]);
  ['generic','url','occurrence'].forEach(kind=>{
    const jsonPath=path.join(dir,`${kind}.json`);fs.writeFileSync(jsonPath,raw);
    const options={jsonPath,url,collections:structuredClone(feeds)};
    const action=()=>{
      if(kind==='generic')return saveCollectionsSnapshot({...options,state:{}});
      if(kind==='url'){
        const current=projectPhotoCuration({url,collections:feeds,persisted:feeds});
        return commitPhotoCuration(options,{url,expected:current.expected,capability:current.capability,patch:{rating:7}});
      }
      const target={url,pool:'A',index:0};
      return commitOccurrenceCuration(options,{...target,expected:observeOccurrence(feeds,target),patch:{rating:7}});
    };
    assert.throws(action,`${kind} must reject invalid UTF-8`);
    assert.deepEqual(fs.readFileSync(jsonPath),raw,`${kind} replaced the invalid bytes`);
  });
});

test('opaque serializer retains new supplied fields and an opaque-only record',()=>{
  const {serializeWithOpaqueExtensions}=require('./collectionsCodec.js');
  const raw=Buffer.from('{"extension":9007199254740993}');
  const current=JSON.parse(raw.toString('utf8'));
  const withNew=serializeWithOpaqueExtensions(raw,current,{...current,newSupportedField:'new'});
  assert(withNew.includes('"extension":9007199254740993'));
  assert.equal(JSON.parse(withNew).newSupportedField,'new');
  const withoutNew=serializeWithOpaqueExtensions(raw,current,current);
  assert.equal(withoutNew,'{"extension":9007199254740993}');
});

test('both guarded curation writers preserve opaque top-level extensions',t=>{
  const previous=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-curation-opaque-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {commitPhotoCuration,commitOccurrenceCuration}=require('./collectionsCodec.js');
  const {projectPhotoCuration}=require('../domain/photoCuration.js');
  const {observeOccurrence}=require('../domain/occurrenceCuration.js');
  const url='synthetic',feeds={A:[{url,rating:3}]};
  const first='"extension":{"integer":9007199254740993,"nested":{"k":1,"k":2}}';
  const second='"extension":{"overflow":1e400,"text":"retained"}';
  const source=`{${first},"feeds":${JSON.stringify(feeds)},${second},"privatePhotoComments":{"version":1,"entries":{}}}`;
  const write=(kind,jsonPath)=>{
    const options={jsonPath,url,collections:structuredClone(feeds)};
    if(kind==='url'){
      const current=projectPhotoCuration({url,collections:feeds,persisted:feeds});
      return commitPhotoCuration(options,{url,expected:current.expected,capability:current.capability,patch:{rating:7}});
    }
    const target={url,pool:'A',index:0};
    return commitOccurrenceCuration(options,{...target,expected:observeOccurrence(feeds,target),patch:{rating:7}});
  };
  ['url','occurrence'].forEach(kind=>{
    const jsonPath=path.join(dir,`${kind}.json`);fs.writeFileSync(jsonPath,source);
    write(kind,jsonPath);const after=fs.readFileSync(jsonPath,'utf8');
    assert(after.includes(first),`${kind} lost the first opaque member`);
    assert(after.includes(second),`${kind} lost the second opaque member`);
    assert.equal(JSON.parse(after).feeds.A[0].rating,7);
    const invalid=Buffer.concat([Buffer.from('{"extension":"'),Buffer.from([0xff]),Buffer.from(`","feeds":${JSON.stringify(feeds)}}`)]);
    fs.writeFileSync(jsonPath,invalid);assert.throws(()=>write(kind,jsonPath));
    assert.deepEqual(fs.readFileSync(jsonPath),invalid,`${kind} replaced invalid UTF-8`);
  });
});

test('process exit after missing required parser releases its admitted writer lock',t=>{
  const {spawnSync}=require('node:child_process');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-missing-parser-owner-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const lock=path.join(dir,'owner.lock'), owner=path.join(__dirname,'../runtime/writerOwnership.js'), codec=path.join(__dirname,'collectionsCodec.js');
  const script=`const Module=require('node:module'),load=Module._load;
    Module._load=function(name,...args){if(name==='jsonc-parser')throw new Error('fixture parser missing');return load.call(this,name,...args);};
    require(process.argv[1]).acquireWriterOwnership(process.argv[2]);require(process.argv[3]);`;
  const child=spawnSync(process.execPath,['-e',script,owner,lock,codec],{encoding:'utf8',timeout:10000});
  assert.notEqual(child.status,0);assert.match(child.stderr,/fixture parser missing/);
  const contender=spawnSync('/usr/bin/flock',['--nonblock',lock,'true'],{timeout:5000});
  assert.equal(contender.status,0,'OS releases ownership on process exit');
});

const localReferenceFixture = t => {
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-ref-owner-'));
  t.after(()=>{fs.rmSync(dir,{recursive:true,force:true});if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const jsonPath=path.join(dir,'collections.json');
  const source='{"extension":{"big":9007199254740993,"nested":{"k":1,"k":2}},"feeds":{"A":[{"url":"same","rating":4,"note":{"k":1,"k":2}}],"B":[{"url":"same","rating":8}]},"privatePhotoComments":{"version":1,"entries":{}}}';
  fs.writeFileSync(jsonPath,source);
  const feeds=JSON.parse(source).feeds, target={url:'same',pool:'A',index:0};
  const id='75f2a975-826c-4cb2-8813-f30c94ff7031';
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  const request={...target,id,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(Buffer.from(source))};
  const options={jsonPath,collections:feeds,externalCollections:{},externalSourcesComplete:true,googleProxy:false,
    referenceInventory:{status:'available',complete:true,ids:[]}};
  return {jsonPath,source,feeds,target,id,request,options};
};

test('local reference assignment edits only one observed row and preserves all original bytes',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t), before=structuredClone(f.feeds);
  const result=assignLocalReference(f.options,f.request);
  assert.equal(result.status,'assigned');assert.equal(result.collections.A[0].localReferenceId,f.id);
  assert.equal(result.collections.B[0].localReferenceId,undefined);assert.deepEqual(f.feeds,before);
  const after=fs.readFileSync(f.jsonPath,'utf8');
  assert.equal(after.replace(`,"localReferenceId": "${f.id}"`,''),f.source,'only the new member may be inserted');
});

test('local reference assignment reconciles only the exact original uncertain save',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t);
  const lost={...fs,renameSync(from,to){fs.renameSync(from,to);throw new Error('lost acknowledgement');}};
  assert.throws(()=>assignLocalReference({...f.options,fsImpl:lost},f.request),/not confirmed/);
  const saved=fs.readFileSync(f.jsonPath), noWrite={...fs,writeFileSync(){throw new Error('must not rewrite');}};
  const confirmed=assignLocalReference({...f.options,fsImpl:noWrite},f.request);
  assert.equal(confirmed.status,'confirmed');assert.equal(confirmed.collections.A[0].localReferenceId,f.id);
  assert.equal(assignLocalReference({...f.options,collections:confirmed.collections,fsImpl:noWrite},f.request).status,'confirmed');
  assert.deepEqual(fs.readFileSync(f.jsonPath),saved);
  const changed=structuredClone(f.feeds);changed.B[0].rating=9;
  assert.equal(assignLocalReference({...f.options,collections:changed,fsImpl:noWrite},f.request),null);
  assert.equal(assignLocalReference({...f.options,fsImpl:noWrite},{...f.request,id:'1d850243-3496-41ed-872b-33845b0980e2'}),null);
  assert.equal(assignLocalReference({...f.options,referenceInventory:{status:'available',complete:true,ids:[f.id]}},f.request),null);
  assert.deepEqual(fs.readFileSync(f.jsonPath),saved);
});

test('local reference assignment refuses stale, incomplete, mixed, malformed or colliding observations',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t), opts=f.options;
  const stale=structuredClone(f.feeds);stale.B[0].rating=6;
  for(const [options,request] of [
    [{...opts,collections:stale},f.request],
    [{...opts,externalCollections:{External:[{url:'same'}]}},f.request],
    [{...opts,externalSourcesComplete:false},f.request],
    [{...opts,normalizeFeeds:()=>null},f.request],
    [{...opts,googleProxy:true},f.request],
    [{...opts,referenceInventory:undefined},f.request],
    [{...opts,referenceInventory:{status:'available',complete:false,ids:[]}},f.request],
    [{...opts,referenceInventory:{status:'available',complete:true,ids:[f.id]}},f.request],
    [opts,{...f.request,id:'not-a-uuid'}],
    [opts,{...f.request,expected:'0'.repeat(64)}],
    [opts,{...f.request,savedExpected:'0'.repeat(64)}],
    [opts,{...f.request,extra:true}]
  ]) {assert.equal(assignLocalReference(options,request),null);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),f.source);}
  const sameParsed=f.source.replace('9007199254740993','9007199254740992');fs.writeFileSync(f.jsonPath,sameParsed);
  assert.deepEqual(JSON.parse(sameParsed),JSON.parse(f.source),'control: JSON.parse rounds both integers identically');
  assert.equal(assignLocalReference(opts,f.request),null,'the saved-byte observation must catch a raw-only change');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),sameParsed);
  for(const otherId of [f.id,' invalid ',null]) {
    const changed=structuredClone(f.feeds);changed.B[0].localReferenceId=otherId;
    const source=JSON.stringify({feeds:changed});fs.writeFileSync(f.jsonPath,source);
    const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
    const request={...f.request,expected:observeOccurrence(changed,f.target),savedExpected:observeSavedDocument(Buffer.from(source))};
    assert.equal(assignLocalReference({...opts,collections:changed},request),null);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),source);
  }
});

test('crawl identity-tree observation refuses ambiguous raw keys and duplicate local IDs',()=>{
  const {isValidLocalReferenceTree}=require('./collectionsCodec.js');
  const valid=Buffer.from('{"feeds":{"A":[{"url":"same","localReferenceId":"one"}],"B":[{"url":"other"}]}}');
  assert.equal(isValidLocalReferenceTree(valid,JSON.parse(valid).feeds),true);
  for(const source of [
    '{"feeds":{"A":[{"url":"same"}]},"feeds":{"A":[{"url":"same"}]}}',
    '{"feeds":{"A":[{"url":"same"}],"A":[{"url":"same"}]}}',
    '{"feeds":{"A":[{"url":"other","url":"same"}]}}',
    '{"feeds":{"A":[{"url":"same","localReferenceId":"hidden","localReferenceId":"visible"}]}}',
    '{"feeds":{"A":[{"url":"a","localReferenceId":"same"}],"B":[{"url":"b","localReferenceId":"same"}]}}'
  ]) assert.equal(isValidLocalReferenceTree(Buffer.from(source),JSON.parse(source).feeds),false);
  assert.equal(isValidLocalReferenceTree(Buffer.from([0xff]),{}),false);
  assert.equal(isValidLocalReferenceTree('not a buffer',{}),false);
});

test('local reference assignment refuses ambiguous JSON ownership keys and invalid UTF-8',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t);
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  const cases=[
    '{"feeds":{"A":[{"url":"same"}]},"feeds":{"A":[{"url":"same"}]}}',
    '{"feeds":{"A":[{"url":"same"}],"A":[{"url":"same"}]}}',
    '{"feeds":{"A":[{"url":"other","url":"same"}]}}',
    '{"feeds":{"A":[{"url":"same","localReferenceId":"hidden","localReferenceId":"visible"}]}}',
    '{"feeds":{"A":[{"url":"same"}],"B":[{"url":"x","localReferenceId":"hidden","localReferenceId":"other"}]}}'
  ];
  cases.forEach(source=>{
    fs.writeFileSync(f.jsonPath,source);const feeds=JSON.parse(source).feeds;
    const request={...f.request,expected:observeOccurrence(feeds,f.target),savedExpected:observeSavedDocument(Buffer.from(source))};
    assert.equal(assignLocalReference({...f.options,collections:feeds},request),null);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),source);
  });
  const raw=Buffer.concat([Buffer.from('{"feeds":{"A":[{"url":"same","title":"'),Buffer.from([0xff]),Buffer.from('"}]}}')]);
  fs.writeFileSync(f.jsonPath,raw);const feeds=JSON.parse(raw.toString('utf8')).feeds;
  const request={...f.request,expected:observeOccurrence(feeds,f.target),savedExpected:observeSavedDocument(raw)};
  assert.throws(()=>assignLocalReference({...f.options,collections:feeds},request));
  assert.deepEqual(fs.readFileSync(f.jsonPath),raw);
});


test('local reference assignment rejects old observations after process restart',t=>{
  const {spawnSync}=require('node:child_process'),{assignLocalReference}=require('./collectionsCodec.js');
  const f=localReferenceFixture(t);
  assert.equal(assignLocalReference(f.options,f.request).status,'assigned');
  const saved=fs.readFileSync(f.jsonPath);
  const child=spawnSync(process.execPath,['-e',`const fs=require('node:fs');
    const {assignLocalReference}=require('./server/config/collectionsCodec.js');
    const {options,request}=JSON.parse(fs.readFileSync(0,'utf8'));
    process.stdout.write(JSON.stringify(assignLocalReference(options,request)));`],
  {cwd:path.join(__dirname,'../..'),input:JSON.stringify({options:f.options,request:f.request}),encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);assert.equal(child.stdout,'null');
  assert.deepEqual(fs.readFileSync(f.jsonPath),saved);
});

test('local reference assignment rejects malformed parser edits without replacing bytes',t=>{
  const f=localReferenceFixture(t), parser=require('jsonc-parser');
  for(const modify of [()=>[],()=>[{offset:0,length:1,content:''}],()=>[{offset:1,length:0,content:',"other":1'}],
    ()=>[{offset:1,length:0,content:'x'},{offset:2,length:0,content:'y'}]]) {
    const codec=codecWithParser({...parser,modify});
    assert.throws(()=>codec.assignLocalReference(f.options,f.request),/safely serialized/);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),f.source);
  }
  const malformed=codecWithParser({...parser,parseTree:()=>({type:'object',children:[]})});
  assert.equal(malformed.assignLocalReference(f.options,f.request),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),f.source);
});


test('local reference assignment rejects hidden or non-JSON runtime container metadata',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t);
  const cases=[
    feeds=>{feeds.A.extra='not-json-array';},
    feeds=>{feeds.A[Symbol('fixture')]='private';},
    feeds=>{const altered=Object.create(Array.prototype);altered.map=()=>[];Object.setPrototypeOf(feeds.A,altered);},
    feeds=>{Object.defineProperty(feeds.A[0],'hidden',{value:'private'});},
    feeds=>{Object.setPrototypeOf(feeds.A[0],null);},
    feeds=>{Object.setPrototypeOf(feeds,null);},
    feeds=>{feeds.A[0][Symbol('fixture')]='private';},
    feeds=>{Object.defineProperty(feeds.A[0],'getter',{enumerable:true,get:()=>42});},
    feeds=>{feeds[Symbol('pool')]=[{url:'hidden'}];}
  ];
  cases.forEach(change=>{
    const feeds=structuredClone(f.feeds);change(feeds);
    assert.equal(assignLocalReference({...f.options,collections:feeds},f.request),null);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),f.source);
  });
});

test('local reference assignment refuses a disguised Google proxy and duplicate existing local IDs',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'),f=localReferenceFixture(t);
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  const cases=[
    {A:[{url:'/api/google-photos/media/synthetic?w=100'}]},
    {A:[{url:'same'}],B:[{url:'a',localReferenceId:'existing'}],C:[{url:'b',localReferenceId:'existing'}]}
  ];
  cases.forEach(feeds=>{
    const raw=Buffer.from(JSON.stringify({feeds}));fs.writeFileSync(f.jsonPath,raw);
    const target={...f.target,url:feeds.A[0].url};
    const request={...f.request,...target,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(raw)};
    assert.equal(assignLocalReference({...f.options,collections:feeds},request),null);
    assert.deepEqual(fs.readFileSync(f.jsonPath),raw);
  });
});

test('observed duplicate local reference survives quiescent JSON and SQLite restore', t => {
  const { DatabaseSync } = require('node:sqlite');
  const { spawnSync } = require('node:child_process');
  const { assignLocalReference } = require('./collectionsCodec.js');
  const { initializeManualFeedStore } = require('../services/manualFeedStore.js');
  const { observeSavedDocument } = require('../domain/occurrenceCuration.js');
  const { resolveManualMembers } = require('../domain/manualFeedIdentity.js');
  const f = localReferenceFixture(t), dir = path.dirname(f.jsonPath);
  const source = f.source.replace('"privatePhotoComments":{"version":1,"entries":{}}',
    '"privatePhotoComments":{"version":1,"entries":{"url:same":"synthetic private comment"}}');
  assert.notEqual(source, f.source);
  fs.writeFileSync(f.jsonPath,source);
  const request = {...f.request,savedExpected:observeSavedDocument(Buffer.from(source))};
  const dbPath = path.join(dir,'feeds.db'), db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=DELETE');
  const store = initializeManualFeedStore(db);
  const contender = new DatabaseSync(dbPath);
  let first, second;
  try {
    contender.exec('PRAGMA busy_timeout=0');
    const options = {...f.options,externalCollections:{'Google Photos':[{id:'other-google',url:'other-url'}]}};
    const mixed = store.withLocalReferenceInventory(inventory => assignLocalReference({
      ...options,referenceInventory:inventory,externalCollections:{'Google Photos':[{id:'other-google',url:'same'}]}
    },request));
    assert.equal(mixed,null,'mixed external ownership cannot be assigned');
    const stale = structuredClone(f.feeds); stale.B[0].rating=9;
    const changed = store.withLocalReferenceInventory(inventory => assignLocalReference({
      ...options,referenceInventory:inventory,collections:stale
    },request));
    assert.equal(changed,null,'a newer duplicate row invalidates the whole observation');
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),source);
    const assigned = store.withLocalReferenceInventory(inventory => {
      assert.throws(() => contender.exec('BEGIN IMMEDIATE'), /locked|busy/i);
      return assignLocalReference({...options,referenceInventory:inventory},request);
    });
    assert.equal(assigned.status,'assigned');
    const assignedRaw = fs.readFileSync(f.jsonPath,'utf8');
    assert.equal(assignedRaw.replace(',"localReferenceId": "'+f.id+'"',''),source);
    const ref = {source:'local',id:f.id};
    const resolves = () => resolveManualMembers([ref],{local:{status:'available',collections:assigned.collections}})[0]?.status === 'resolved';
    db.exec("CREATE TRIGGER reject_feed BEFORE INSERT ON manual_feeds BEGIN SELECT RAISE(ABORT, 'synthetic feed failure'); END");
    assert.throws(() => store.create({requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'first',members:[ref]},resolves), /synthetic feed failure/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),assignedRaw,'a later feed failure does not roll back the assigned source reference');
    db.exec('DROP TRIGGER reject_feed');
    first=store.create({requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'first',members:[ref]},resolves);
    second=store.create({requestId:'1a850243-3496-41ed-872b-33845b0980e2',name:'second',members:[ref]},resolves);
  } finally { try { contender.close(); } finally { db.close(); } }
  const restoredJson=path.join(dir,'restored.json'),restoredDb=path.join(dir,'restored.db');
  fs.copyFileSync(f.jsonPath,restoredJson); fs.copyFileSync(dbPath,restoredDb);
  const script = [
    "const assert=require('node:assert/strict'),fs=require('node:fs');",
    "const {DatabaseSync}=require('node:sqlite');",
    "const {initializeManualFeedStore}=require('./server/services/manualFeedStore.js');",
    "const {resolveManualMembers}=require('./server/domain/manualFeedIdentity.js');",
    "const {createPhotoCommentStore}=require('./server/services/photoComments.js');",
    "const [jsonPath,dbPath,first,second,id]=process.argv.slice(1), raw=fs.readFileSync(jsonPath,'utf8'), doc=JSON.parse(raw);",
    "const db=new DatabaseSync(dbPath), store=initializeManualFeedStore(db);",
    "for(const feedId of [first,second]) {const members=store.read(feedId).members; assert.deepEqual(members,[{source:'local',id}]); const row=resolveManualMembers(members,{local:{status:'available',collections:doc.feeds}})[0]; assert.equal(row.status,'resolved'); assert.deepEqual(row.observation,{pool:'A',position:0});}",
    "const missing=structuredClone(doc.feeds); delete missing.A[0].localReferenceId; assert.equal(resolveManualMembers([{source:'local',id}],{local:{status:'available',collections:missing}})[0].status,'missing');",
    "assert.equal(doc.feeds.A[0].rating,4); assert.equal(doc.feeds.B[0].rating,8); assert.equal(doc.feeds.B[0].localReferenceId,undefined);",
    "assert.equal(createPhotoCommentStore({jsonPath}).read({url:'same'}).comment,'synthetic private comment');",
    "assert.ok(raw.includes('\\\"nested\\\":{\\\"k\\\":1,\\\"k\\\":2}')); db.close();"
  ].join('\n');
  const child=spawnSync(process.execPath,['-e',script,restoredJson,restoredDb,first.id,second.id,f.id],
    {cwd:path.resolve(__dirname,'../..'),encoding:'utf8',timeout:15000});
  assert.equal(child.status,0,child.stderr);
});


test('duplicate occurrence custody survives lost acknowledgement and a fenced quiescent snapshot', async t => {
  const {spawn,spawnSync}=require('node:child_process'),{once}=require('node:events');
  const readline=require('node:readline');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-occurrence-custody-'));
  const jsonPath=path.join(dir,'collections.json'), dbPath=path.join(dir,'feeds.db');
  const cachePath=path.join(dir,'google-cache.json'), lockPath=path.join(dir,'writer.lock');
  const restoreDir=path.join(dir,'restored');
  const source='{"extension":{"big":9007199254740993,"nested":{"k":1,"k":2}},"feeds":{"A":[{"url":"same","rating":4}],"B":[{"url":"same","rating":8}]},"privatePhotoComments":{"version":1,"entries":{"url:same":"synthetic private comment"}}}';
  const cache='[{"id":"synthetic-google","googleBaseUrl":"https://fixture.invalid/other"}]';
  fs.writeFileSync(jsonPath,source);fs.writeFileSync(cachePath,cache);fs.mkdirSync(restoreDir);
  let owner,ownerDone,lines;
  const bounded=(promise,ms,message)=>{
    let timer;
    return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(message)),ms);})])
      .finally(()=>clearTimeout(timer));
  };
  t.after(async()=>{
    lines?.close();
    if (owner?.pid && owner.exitCode===null && owner.signalCode===null) {
      try { process.kill(-owner.pid,'SIGKILL'); } catch (error) { if(error.code!=='ESRCH')throw error; }
      try { await bounded(ownerDone,3000,'Synthetic owner termination not confirmed; fixture retained.'); }
      catch (error) { owner.stdin.destroy();owner.stdout.destroy();owner.stderr.destroy();owner.unref();throw error; }
    }
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const ownerScript=[
    'delete process.env.NODE_ENV;',
    "const fs=require('node:fs'),assert=require('node:assert/strict'),{DatabaseSync}=require('node:sqlite');",
    "const {acquireWriterOwnership}=require('./server/runtime/writerOwnership.js');",
    "const {initializeManualFeedStore}=require('./server/services/manualFeedStore.js');",
    "const {assignLocalReference}=require('./server/config/collectionsCodec.js');",
    "const {observeOccurrence,observeSavedDocument}=require('./server/domain/occurrenceCuration.js');",
    "const {resolveManualMembers}=require('./server/domain/manualFeedIdentity.js');",
    'const [jsonPath,dbPath,lockPath]=process.argv.slice(1);acquireWriterOwnership(lockPath);',
    "const db=new DatabaseSync(dbPath);db.exec('PRAGMA journal_mode=DELETE');const store=initializeManualFeedStore(db);",
    'const raw=fs.readFileSync(jsonPath),collections=JSON.parse(raw).feeds;',
    "const target={url:'same',pool:'A',index:0},id='75f2a975-826c-4cb2-8813-f30c94ff7031';",
    'const request={...target,id,expected:observeOccurrence(collections,target),savedExpected:observeSavedDocument(raw)};',
    "let lost=true;const injected={...fs,renameSync(from,to){fs.renameSync(from,to);if(lost){lost=false;throw new Error('synthetic lost acknowledgement');}}};",
    'const assigned=store.withLocalReferenceInventory(referenceInventory=>{',
    " const options={jsonPath,collections,externalCollections:{'Google Photos':[]},externalSourcesComplete:true,googleProxy:false,referenceInventory};",
    ' assert.throws(()=>assignLocalReference({...options,fsImpl:injected},request),/not confirmed/);',
    ' return assignLocalReference(options,request);',
    "});assert.equal(assigned.status,'confirmed');",
    "const ref={source:'local',id},ready=()=>resolveManualMembers([ref],{local:{status:'available',collections:assigned.collections}})[0].status==='resolved';",
    "const first=store.create({requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'first',members:[ref]},ready);",
    "const second=store.create({requestId:'1a850243-3496-41ed-872b-33845b0980e2',name:'second',members:[ref]},ready);",
    "process.stdout.write(JSON.stringify({phase:'ready',ids:[first.id,second.id]})+'\\n');",
    "process.stdin.once('data',()=>{db.close();process.exit(0);});process.stdin.resume();"
  ].join('\n');
  owner=spawn(process.execPath,['-e',ownerScript,jsonPath,dbPath,lockPath],
    {cwd:path.resolve(__dirname,'../..'),stdio:['pipe','pipe','pipe'],detached:true,timeout:20000,killSignal:'SIGKILL'});
  let stderr='';owner.stderr.on('data',chunk=>{stderr+=chunk.toString();});owner.stdin.on('error',()=>{});
  ownerDone=new Promise(resolve=>{
    owner.once('close',(code,signal)=>resolve({code,signal}));
    owner.once('error',error=>{if(!owner.pid)resolve({error});});
  });
  lines=readline.createInterface({input:owner.stdout});
  const readyLine=await bounded(Promise.race([
    once(lines,'line').then(([line])=>line),
    ownerDone.then(result=>{throw new Error('Synthetic owner exited before ready: '+JSON.stringify(result)+' '+stderr);})
  ]),15000,'Synthetic owner readiness timed out');
  const receipt=JSON.parse(readyLine);assert.equal(receipt.phase,'ready');assert.equal(receipt.ids.length,2);assert.notEqual(receipt.ids[0],receipt.ids[1]);
  const copyScript="const fs=require('node:fs'),p=require('node:path'),{acquireWriterOwnership}=require('./server/runtime/writerOwnership.js');const [a,b,c,d,lock]=process.argv.slice(1);try{acquireWriterOwnership(lock);}catch{process.exit(7);}for(const [src,name] of [[a,'collections.json'],[b,'feeds.db'],[c,'google-cache.json']])fs.copyFileSync(src,p.join(d,name));";
  const copy=()=>spawnSync(process.execPath,['-e',copyScript,jsonPath,dbPath,cachePath,restoreDir,lockPath],
    {cwd:path.resolve(__dirname,'../..'),encoding:'utf8',timeout:15000,killSignal:'SIGKILL'});
  const held=copy();
  assert.equal(held.status,7,'a cooperating snapshot cannot enter while the owner holds the lock');
  assert.deepEqual(fs.readdirSync(restoreDir),[],'a refused snapshot copies no source or database');
  owner.stdin.end('stop');
  const stopped=await bounded(ownerDone,5000,'Synthetic owner shutdown timed out');
  assert.equal(stopped.code,0,stderr);assert.equal(stopped.signal,null);owner=null;lines.close();
  const copied=copy();
  assert.equal(copied.status,0,copied.stderr);
  const restoredJson=path.join(restoreDir,'collections.json'),restoredDb=path.join(restoreDir,'feeds.db');
  const restoredCache=path.join(restoreDir,'google-cache.json'),id='75f2a975-826c-4cb2-8813-f30c94ff7031';
  const restoredRaw=fs.readFileSync(restoredJson,'utf8');
  assert.equal(restoredRaw.replace(',"localReferenceId": "'+id+'"',''),source,'snapshot preserves all unrelated source bytes');
  assert.equal(fs.readFileSync(restoredCache,'utf8'),cache);
  const verifyScript=[
    "const fs=require('node:fs'),assert=require('node:assert/strict'),{DatabaseSync}=require('node:sqlite');",
    "const {initializeManualFeedStore}=require('./server/services/manualFeedStore.js');",
    "const {resolveManualMembers}=require('./server/domain/manualFeedIdentity.js');",
    "const {createPhotoCommentStore}=require('./server/services/photoComments.js');",
    "const {acquireWriterOwnership}=require('./server/runtime/writerOwnership.js');",
    'const [jsonPath,dbPath,id,first,second,lock]=process.argv.slice(1);',
    "acquireWriterOwnership(lock);const doc=JSON.parse(fs.readFileSync(jsonPath,'utf8'));const db=new DatabaseSync(dbPath),store=initializeManualFeedStore(db);",
    "for(const feedId of [first,second]){const refs=store.read(feedId).members;assert.deepEqual(refs,[{source:'local',id}]);const row=resolveManualMembers(refs,{local:{status:'available',collections:doc.feeds}})[0];assert.equal(row.status,'resolved');assert.deepEqual(row.observation,{pool:'A',position:0});}",
    "const missing=structuredClone(doc.feeds);delete missing.A[0].localReferenceId;assert.equal(resolveManualMembers([{source:'local',id}],{local:{status:'available',collections:missing}})[0].status,'missing');",
    'assert.equal(doc.feeds.A[0].rating,4);assert.equal(doc.feeds.B[0].rating,8);assert.equal(doc.feeds.B[0].localReferenceId,undefined);',
    "assert.equal(createPhotoCommentStore({jsonPath}).read({url:'same'}).comment,'synthetic private comment');db.close();"
  ].join('\n');
  const verified=spawnSync(process.execPath,['-e',verifyScript,restoredJson,restoredDb,id,...receipt.ids,path.join(restoreDir,'writer.lock')],
    {cwd:path.resolve(__dirname,'../..'),encoding:'utf8',timeout:15000,killSignal:'SIGKILL'});
  assert.equal(verified.status,0,verified.stderr);
});


test('explicit duplicate choice binds current row and raw document before assignment or reuse', t => {
  const {prepareLocalReference}=require('./collectionsCodec.js');
  const {readOccurrenceView}=require('../runtime/occurrencePublication.js');
  const f=localReferenceFixture(t);
  const inventory=ids=>callback=>callback({status:'available',complete:true,ids});
  const review=collections=>{
    const view=readOccurrenceView({...f.options,collections,url:'same'});
    const row=view.occurrences.find(item=>item.pool==='A' && item.index===0);
    assert.equal(view.editable,true);assert.ok(row);
    return {index:row.index,expected:row.expected,savedExpected:row.savedExpected,rawExpected:view.rawExpected};
  };
  const choice=review(f.feeds),base={...f.options,withLocalReferenceInventory:inventory([])};
  for (const bad of [
    {...choice,rawExpected:'0'.repeat(64)},
    {...choice,savedExpected:'0'.repeat(64)},
    {...choice,expected:'0'.repeat(64)},
    {...choice,index:1},
    {...choice,rawExpected:undefined}
  ]) assert.equal(prepareLocalReference(base,{url:'same',pool:'A',occurrence:bad}),null);
  assert.equal(prepareLocalReference(base,{url:'same',pool:'B',occurrence:choice}),null,'a row observation cannot move to another pool');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),f.source);

  fs.writeFileSync(f.jsonPath,f.source+' ');
  assert.equal(prepareLocalReference(base,{url:'same',pool:'A',occurrence:choice}),null,'raw-only edits invalidate the review');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),f.source+' ');
  fs.writeFileSync(f.jsonPath,f.source);
  const fresh=review(f.feeds);
  const made=prepareLocalReference(base,{url:'same',pool:'A',occurrence:fresh});
  assert.equal(made.status,'assigned');assert.match(made.reference.id,/^[0-9a-f-]{36}$/);
  const saved=fs.readFileSync(f.jsonPath,'utf8');
  assert.equal(saved.replace(',"localReferenceId": "'+made.reference.id+'"',''),f.source);
  assert.equal(made.collections.A[0].rating,4);assert.equal(made.collections.B[0].rating,8);
  assert.equal(made.collections.B[0].localReferenceId,undefined);
  const repeated=review(made.collections);
  const reused=prepareLocalReference({...base,collections:made.collections,withLocalReferenceInventory:inventory([made.reference.id])},
    {url:'same',pool:'A',occurrence:repeated});
  assert.equal(reused.status,'confirmed');assert.deepEqual(reused.reference,made.reference);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),saved,'reuse never rewrites the source');
});


test('explicit local choice refuses reorder, invalid identity paths and assigning in existing-only mode', t => {
  const {prepareLocalReference}=require('./collectionsCodec.js');
  const {readOccurrenceView}=require('../runtime/occurrencePublication.js');
  const f=localReferenceFixture(t),inventory=callback=>callback({status:'available',complete:true,ids:[]});
  const initial={A:[{url:'same',rating:4},{url:'same',rating:8}],B:[{url:'other'}]};
  const source=JSON.stringify({feeds:initial,privatePhotoComments:{version:1,entries:{}}});
  fs.writeFileSync(f.jsonPath,source);
  const options={...f.options,collections:initial,withLocalReferenceInventory:inventory};
  const review=collections=>{
    const v=readOccurrenceView({...options,collections,url:'same'}),row=v.occurrences[0];
    assert.equal(v.editable,true);
    return {index:row.index,expected:row.expected,savedExpected:row.savedExpected,rawExpected:v.rawExpected};
  };
  const old=review(initial),reordered={...initial,A:[...initial.A].reverse()};
  const changed=JSON.stringify({feeds:reordered,privatePhotoComments:{version:1,entries:{}}});
  fs.writeFileSync(f.jsonPath,changed);
  assert.equal(prepareLocalReference({...options,collections:reordered},{url:'same',pool:'A',occurrence:old}),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),changed);
  const fresh=review(reordered);
  assert.equal(prepareLocalReference({...options,collections:reordered,existingOnly:true},{url:'same',pool:'A',occurrence:fresh}),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),changed,'existing-only never assigns an ID');

  const ambiguous=source.replace('"url":"same","rating":4','"url":"hidden","url":"same","rating":4');
  assert.deepEqual(JSON.parse(ambiguous),JSON.parse(source),'parser-only comparison misses duplicate identity-path keys');
  fs.writeFileSync(f.jsonPath,ambiguous);
  const invalid=review(initial);
  assert.equal(prepareLocalReference(options,{url:'same',pool:'A',occurrence:invalid}),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),ambiguous,'invalid raw identity tree never rewrites');
});

test('explicit local choice cannot turn a displayed row observation into an undisplayed row', t => {
  const {prepareLocalReference}=require('./collectionsCodec.js');
  const {readOccurrenceView}=require('../runtime/occurrencePublication.js');
  const f=localReferenceFixture(t),many={A:Array.from({length:22},(_,index)=>({url:'same',rating:index%10+1}))};
  const source=JSON.stringify({feeds:many});fs.writeFileSync(f.jsonPath,source);
  const options={...f.options,collections:many,withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})};
  const view=readOccurrenceView({...options,url:'same'}),last=view.occurrences[19];
  assert.equal(view.count,22);assert.equal(view.occurrences.length,20);
  const forged={index:20,expected:last.expected,savedExpected:last.savedExpected,rawExpected:view.rawExpected};
  assert.equal(prepareLocalReference(options,{url:'same',pool:'A',occurrence:forged}),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),source);
});

test('explicit local preparation assigns once, reuses the ID, and refuses ambiguity', t => {
  const {prepareLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t);
  const unique={...f.feeds,B:[{url:'other',rating:8}]};
  const source=JSON.stringify({extension:{keep:'yes'},feeds:unique});
  fs.writeFileSync(f.jsonPath,source);
  const inventory=callback=>callback({status:'available',complete:true,ids:[]});
  const options={...f.options,collections:unique,withLocalReferenceInventory:inventory};
  const selected={url:'same',pool:'A'}, made=prepareLocalReference(options,selected);
  assert.equal(made.status,'assigned');
  assert.match(made.reference.id,/^[0-9a-f-]{36}$/);
  const after=fs.readFileSync(f.jsonPath,'utf8');
  assert.equal(after.replace(`,"localReferenceId": "${made.reference.id}"`,''),source);
  const reused=prepareLocalReference({...options,collections:made.collections},selected);
  assert.deepEqual(reused.reference,made.reference);
  assert.equal(reused.status,'confirmed');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),after);
  assert.equal(prepareLocalReference({...options,collections:made.collections},{url:'same',pool:'B'}),null);
  const ambiguous=structuredClone(made.collections);
  ambiguous.B[0].url='same';
  fs.writeFileSync(f.jsonPath,JSON.stringify({feeds:ambiguous}));
  assert.equal(prepareLocalReference({...options,collections:ambiguous},selected),null);
  assert.equal(prepareLocalReference({...options,collections:ambiguous,externalSourcesComplete:false},selected),null);
});

test('explicit local preparation reconciles a lost assignment acknowledgement with the same ID', t => {
  const {prepareLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t);
  const unique={...f.feeds,B:[{url:'other'}]}; fs.writeFileSync(f.jsonPath,JSON.stringify({feeds:unique}));
  let writes=0;
  const lost={...fs,renameSync(from,to){fs.renameSync(from,to);writes++;throw new Error('lost acknowledgement');}};
  const result=prepareLocalReference({...f.options,collections:unique,fsImpl:lost,
    withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})},{url:'same',pool:'A'});
  assert.equal(result.status,'confirmed');
  assert.equal(writes,1);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath,'utf8')).feeds.A[0].localReferenceId,result.reference.id);
});

test('existing-only local lookup never assigns an ID to an unprepared photo', t => {
  const {prepareLocalReference}=require('./collectionsCodec.js'), f=localReferenceFixture(t);
  const feeds={...f.feeds,B:[{url:'other'}]}, source=JSON.stringify({feeds});
  fs.writeFileSync(f.jsonPath,source);
  const inventory=callback=>callback({status:'available',complete:true,ids:[]});
  const options={...f.options,collections:feeds,withLocalReferenceInventory:inventory,existingOnly:true};
  assert.equal(prepareLocalReference(options,{url:'same',pool:'A'}),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),source,'lookup must not assign an ID');
  const prepared=prepareLocalReference({...options,existingOnly:false},{url:'same',pool:'A'});
  const saved=fs.readFileSync(f.jsonPath,'utf8');
  const found=prepareLocalReference({...options,collections:prepared.collections},{url:'same',pool:'A'});
  assert.deepEqual(found.reference,prepared.reference);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),saved,'existing identity lookup is read-only');
});

test('recovery confirms a successful rename immediately when its acknowledgement fails', t => {
  const previous=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-recovery-rename-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const feeds={A:[{url:'sample',rating:1,isBroken:true,title:'Untouched'}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds}));
  const {readPhotoCuration,commitPhotoCuration}=require('./collectionsCodec.js');
  const options={jsonPath,collections:structuredClone(feeds),recovery:true,recoveryGeneration:'a'.repeat(64)};
  const observed=readPhotoCuration({...options,url:'sample'}).current;
  assert.equal(observed.editable,true);
  const failAfterRename={...fs,renameSync(...args){fs.renameSync(...args);throw new Error('lost acknowledgement');}};
  const result=commitPhotoCuration({...options,fsImpl:failAfterRename},
    {url:'sample',capability:'curated-fields-v1',expected:observed.expected,patch:{isBroken:false,rating:null}});
  assert.equal(result.editable,true);
  const saved=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.deepEqual(saved.feeds.A[0],{url:'sample',rating:null,isBroken:false,title:'Untouched'});
  assert.equal(options.collections.A[0].isBroken,true,'dispatcher remains the runtime publication owner');
});


test('ordinary load, save and reload preserve ambiguous recorded timestamps', t => {
  const previousEnv=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previousEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousEnv;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-timestamp-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const rows=[{url:'ambiguous',addedAt:'2020-12-31T23:30:00',rating:7},
    {url:'invalid-day',addedAt:'2021-02-30T00:00:00Z',rating:4},
    {url:'extended',addedAt:'+010000-01-01T00:00:00.000Z',rating:1},
    {url:'valid',addedAt:'2020-12-31T23:30:00-05:00',rating:5}];
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{A:rows}}));
  const options={jsonPath,defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})};
  const loaded=loadCollectionsSnapshot(options);
  saveCollectionsSnapshot({jsonPath,collections:loaded.collections,state:loaded.persistedState});
  const stored=JSON.parse(fs.readFileSync(jsonPath)), reloaded=loadCollectionsSnapshot(options);
  for(let i=0;i<3;i++){
    assert.equal(stored.feeds.A[i].addedAt,rows[i].addedAt);
    assert.equal(reloaded.collections.A[i].addedAt,rows[i].addedAt);
    assert.equal(reloaded.collections.A[i].rating,rows[i].rating);
  }
  assert.equal(stored.feeds.A[3].addedAt,'2021-01-01T04:30:00.000Z');
});

test('crawl snapshot safety rejects lossy managed data and preserves opaque extensions on the real writer', t => {
  const previous=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-crawl-snapshot-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'),codec=require('./collectionsCodec.js');
  const opaque='"vendor":{"huge":9007199254740993,"dup":1,"dup":2}';
  const raw=`{${opaque},"feeds":{"A":[{"url":"one","category":"A","rating":8,"addedAt":"2026-11-01T00:00:00.000Z"}]}}`;
  const safe=source=>{const bytes=Buffer.from(source),saved=JSON.parse(source);return codec.isSafeCrawlSnapshot(bytes,saved,saved.feeds,{},x=>x);};
  assert.equal(safe(raw),true,'unowned opaque bytes need not be representable by the managed writer');
  for(const unsafe of [
    raw.replace('"rating":8','"rating":7,"rating":8'),
    raw.replace('"addedAt":"2026-11-01T00:00:00.000Z"','"addedAt":"not-a-date"'),
    raw.replace('"rating":8','"rating":8.0'),
    raw.replace('"feeds":','"feeds":{},"feeds":')
  ]) assert.equal(safe(unsafe),false,'managed data that the broad writer would lose is refused');
  fs.writeFileSync(jsonPath,raw);const snapshot=JSON.parse(raw);
  codec.saveCollectionsSnapshot({jsonPath,collections:snapshot.feeds,state:{}});
  const written=fs.readFileSync(jsonPath,'utf8');
  assert(written.includes(opaque),'the actual broad writer retains exact opaque extension bytes');
  assert.equal(JSON.parse(written).feeds.A[0].rating,8);
});

test('generation-aware local curation rejects a cooperating ABA before undo', t => {
  const previous=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-batch-generation-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'), url='fixture:photo';
  const feeds={Fixture:[{url,rating:7,loved:true}]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds,privatePhotoComments:{entries:{'fixture:photo':'private'}}}));
  const {readPhotoCuration,commitPhotoCuration}=require('./collectionsCodec.js');
  const {patchCuratedRows}=require('../domain/photoCuration.js');
  const read=collections=>readPhotoCuration({jsonPath,url,collections,batchUndoEnabled:true}).current;
  const guarded=(observation,patch,generation=observation.batchGuard.generation)=>({url,patch,
    capability:'curated-fields-generation-v1',expected:{...observation.expected,generation}});
  const initial=read(feeds);
  assert.match(initial.batchGuard.generation,/^[a-f0-9]{64}$/);
  assert.equal(readPhotoCuration({jsonPath,url,collections:feeds}).current.batchGuard,undefined);
  assert.equal(commitPhotoCuration({jsonPath,collections:feeds},guarded(initial,{rating:8})).conflict,true,
    'the capability is refused when the application has not admitted its writer');
  const saved=commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:feeds},guarded(initial,{rating:8}));
  const eight=patchCuratedRows(feeds,url,{rating:8});
  assert.equal(saved.occurrences[0].savedScore,8);
  assert.notEqual(saved.batchGuard.generation,initial.batchGuard.generation);
  // A failed broad save may follow an in-memory change before validation runs.
  const beforeRefusal=fs.readFileSync(jsonPath);
  assert.throws(()=>saveCollectionsSnapshot({jsonPath,collections:{Fixture:[null]},state:{}}),{code:'INVALID_COLLECTIONS_SNAPSHOT'});
  const refusedUndo=commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},guarded(saved,{rating:7}));
  assert.equal(refusedUndo.conflict,true,'a refused snapshot invalidates an older Undo');
  assert.deepEqual(fs.readFileSync(jsonPath),beforeRefusal,'neither the failed save nor rejected Undo changes disk');
  const staleNoop=commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},guarded(initial,{rating:8},saved.batchGuard.generation));
  assert.equal(staleNoop.conflict,true,'a newer generation cannot authorize a stale row observation merely because the desired value already matches');
  const beforeNine=read(eight);
  commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},{url,patch:{rating:9},expected:beforeNine.expected,capability:'curated-fields-v1'});
  const nine=patchCuratedRows(eight,url,{rating:9}),beforeEight=read(nine);
  commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:nine},{url,patch:{rating:8},expected:beforeEight.expected,capability:'curated-fields-v1'});
  const before=fs.readFileSync(jsonPath);
  const stale=commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},guarded(saved,{rating:7}));
  assert.equal(stale.conflict,true,'an intervening same-value ABA is not authorized');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
  const fresh=read(eight), same=commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},
    {url,patch:{rating:8},expected:fresh.expected,capability:'curated-fields-v1'});
  assert.deepEqual(fs.readFileSync(jsonPath),before,'a confirmed no-op does not rewrite the file');
  assert.notEqual(same.batchGuard.generation,fresh.batchGuard.generation,'a later same-value decision invalidates Undo');
  assert.equal(commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},guarded(fresh,{rating:7})).conflict,true);
  const latest=read(eight), restored=commitPhotoCuration({jsonPath,batchUndoEnabled:true,collections:eight},guarded(latest,{rating:7}));
  assert.equal(restored.occurrences[0].savedScore,7);
  assert.notEqual(restored.batchGuard.generation,latest.batchGuard.generation);
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments,{entries:{'fixture:photo':'private'}});
});

test('local pool export preserves exact pool values and includes private notes only by choice', t => {
  const {exportLocalPoolMetadata}=require('./collectionsCodec.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-pool-export-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const feeds='{"Fixture":[{"url":"fixture:photo","rating":6,"large":9007199254740993,"extension":1,"extension":2}]}';
  const notes='{"version":1,"entries":{"url:fixture":"PRIVATE_NOTE"}}';
  const raw=`{"visionConfig":{"apiKey":"FAKE_SECRET"},"feeds":${feeds},"privatePhotoComments":${notes},"settings":{"token":"OTHER_SECRET"}}`;
  fs.writeFileSync(jsonPath,raw);
  const ordinary=exportLocalPoolMetadata({jsonPath,includePrivateComments:false});
  assert.ok(ordinary.includes(`"feeds":${feeds}`),'source values and duplicate extensions retain their original text');
  assert.doesNotMatch(ordinary,/PRIVATE_NOTE|FAKE_SECRET|OTHER_SECRET|visionConfig|privatePhotoComments/);
  assert.equal(JSON.parse(ordinary).format,'lumina-local-pools-v1');
  const opted=exportLocalPoolMetadata({jsonPath,includePrivateComments:true});
  assert.ok(opted.includes(`"privatePhotoComments":${notes}`));
  assert.doesNotMatch(opted,/FAKE_SECRET|OTHER_SECRET|visionConfig/);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw,'export never changes the saved document');
});

test('local pool export refuses ambiguous, invalid and unsafe saved files', t => {
  const {exportLocalPoolMetadata}=require('./collectionsCodec.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-pool-export-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  for (const bytes of ['{"feeds":{},"feeds":{}}','{"feeds":[],"privatePhotoComments":{}}',
    '{"feeds":',Buffer.from([0xff])]) {
    fs.writeFileSync(jsonPath,bytes);
    assert.throws(()=>exportLocalPoolMetadata({jsonPath,includePrivateComments:false}));
  }
  for (const raw of ['{"feeds":{},"privatePhotoComments":"x"}',
    '{"feeds":{},"privatePhotoComments":{},"privatePhotoComments":{}}',
    '{"feeds":{},"privatePhotoComments":{"version":1,"version":1,"entries":{}}}',
    '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{"url:x":" bad ","url:x":"good"}}}',
    '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{},"extra":{"k":1,"k":2}}}']) {
    fs.writeFileSync(jsonPath,raw);
    assert.doesNotMatch(exportLocalPoolMetadata({jsonPath,includePrivateComments:false}),/privatePhotoComments/,
      'unselected corrupt notes do not prevent a pool-only export');
    assert.throws(()=>exportLocalPoolMetadata({jsonPath,includePrivateComments:true}),
      'selected corrupt or ambiguous notes are not presented as a usable export');
    assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
  }
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{}}));
  assert.throws(()=>exportLocalPoolMetadata({jsonPath,includePrivateComments:'yes'}));
  const link=path.join(dir,'link.json');fs.symlinkSync(jsonPath,link);
  assert.throws(()=>exportLocalPoolMetadata({jsonPath:link,includePrivateComments:false}));
  assert.throws(()=>exportLocalPoolMetadata({jsonPath:path.join(dir,'missing'),includePrivateComments:false}));
});

test('local curation refuses changed source observation before writing or confirming a no-op', t => {
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-curation-owner-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'),url='fixture:owner';
  const row={url,rating:4,loved:false,addedAt:'2026-01-01T00:00:00Z'};
  const original={Fixture:[row]},next={Fixture:[{...row,addedAt:'2026-02-01T00:00:00Z'}]};
  const {readPhotoCuration,commitPhotoCuration}=require('./collectionsCodec.js');
  const saved=feeds=>JSON.stringify({feeds,privatePhotoComments:{entries:{'fixture:owner':'fixture note'}}});
  fs.writeFileSync(jsonPath,saved(original));
  const observed=readPhotoCuration({jsonPath,url,collections:original}).current;
  fs.writeFileSync(jsonPath,saved(next));const before=fs.readFileSync(jsonPath,'utf8');
  const request=patch=>({url,patch,expected:observed.expected,capability:observed.capability});
  assert.equal(commitPhotoCuration({jsonPath,collections:next},request({rating:8})).conflict,true);
  assert.equal(commitPhotoCuration({jsonPath,collections:next},request({rating:4})).conflict,true);
  assert.equal(commitPhotoCuration({jsonPath,collections:original},request({rating:8})).conflict,true);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),before,'conflict does not change saved data');
  const fresh=readPhotoCuration({jsonPath,url,collections:next}).current;
  const result=commitPhotoCuration({jsonPath,collections:next},{url,patch:{rating:8},expected:fresh.expected,capability:fresh.capability});
  assert.equal(result.occurrences[0].savedScore,8);
  const current=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.equal(current.feeds.Fixture[0].rating,8);
  assert.equal(current.feeds.Fixture[0].addedAt,next.Fixture[0].addedAt);
  assert.equal(current.privatePhotoComments.entries['fixture:owner'],'fixture note');
});


test('ordinary collection writers refuse lossy managed data before a rewrite', async t => {
  const previous=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-managed-preservation-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {readPhotoCuration,commitPhotoCuration,commitOccurrenceCuration,saveCollectionsSnapshot}=require('./collectionsCodec.js');
  const {observeOccurrence}=require('../domain/occurrenceCuration.js');
  const invalid=[
    ['non-finite number','"extra":1e400'],
    ['unsafe integer','"extra":9007199254740993'],
    ['duplicate nested key','"extra":{"key":1,"key":2}']
  ];
  for (const [description,field] of invalid) {
    for (const kind of ['url','occurrence','snapshot']) {
      await t.test(`${kind}: ${description}`,()=>{
        const source=`{"feeds":{"A":[{"url":"chosen","rating":3},{"url":"other","rating":5,${field}}]}}`;
        const jsonPath=path.join(dir,`${kind}-${description.replaceAll(' ','-')}.json`);
        fs.writeFileSync(jsonPath,source);
        const feeds=JSON.parse(source).feeds, collections=structuredClone(feeds);
        const options={jsonPath,url:'chosen',collections};
        const write=()=>{
          if(kind==='url'){
            const current=readPhotoCuration(options).current;
            return commitPhotoCuration(options,{url:'chosen',expected:current.expected,capability:current.capability,patch:{rating:7}});
          }
          if(kind==='occurrence'){
            const target={url:'chosen',pool:'A',index:0};
            return commitOccurrenceCuration(options,{...target,expected:observeOccurrence(collections,target),patch:{rating:7}});
          }
          const changed={...collections,A:collections.A.map((row,index)=>index===0?{...row,rating:7}:row)};
          return saveCollectionsSnapshot({jsonPath,collections:changed,state:{}});
        };
        const expected=kind==='snapshot'?{code:'UNSAFE_COLLECTIONS_DOCUMENT'}:/[Cc]uration save not confirmed/;
        assert.throws(write,expected,'a lossy managed document must be refused');
        assert.equal(fs.readFileSync(jsonPath,'utf8'),source,'a refused operation must retain every original byte');
        assert.deepEqual(collections,feeds,'the file owner must not publish runtime changes');
      });
    }
  }
});

test('same-value local curation remains read-only even if managed data is unsafe', async t => {
  const previous=process.env.NODE_ENV; delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-managed-noop-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {readPhotoCuration,commitPhotoCuration,commitOccurrenceCuration}=require('./collectionsCodec.js');
  const {observeOccurrence}=require('../domain/occurrenceCuration.js');
  for(const kind of ['url','occurrence']) await t.test(kind,()=>{
    const source='{"feeds":{"A":[{"url":"chosen","rating":3},{"url":"other","extra":1e400}]}}';
    const jsonPath=path.join(dir,`${kind}.json`); fs.writeFileSync(jsonPath,source);
    const collections=JSON.parse(source).feeds;
    const fsImpl={...fs,renameSync(){throw new Error('no-op must not rename');}};
    const options={jsonPath,url:'chosen',collections,fsImpl};
    if(kind==='url'){
      const current=readPhotoCuration(options).current;
      const result=commitPhotoCuration(options,{url:'chosen',expected:current.expected,capability:current.capability,patch:{rating:3}});
      assert.equal(result.conflict,undefined);
    }else{
      const target={url:'chosen',pool:'A',index:0};
      assert.deepEqual(commitOccurrenceCuration(options,{...target,expected:observeOccurrence(collections,target),patch:{rating:3}}),collections);
    }
    assert.equal(fs.readFileSync(jsonPath,'utf8'),source);
  });
});


test('managed JSON guard validates syntax without inspecting opaque values',()=>{
  const {serializeWithOpaqueExtensions}=require('./collectionsCodec.js');
  const cases=[
    ['{"feeds":{"A":[{"url":"a","rating":7}]}}',true],
    ['{"vendor":{"number":1e400,"key":1,"key":2},"feeds":{}}',true],
    ['{"vendor":1,"vendor":2,"feeds":{}}',true],
    ['{"feeds":{},"feeds":{}}',false],
    ['{"feeds":{"A":[{"url":"a","x":1,"x":2}]}}',false],
    ['{"feeds":{"A":[{"url":"a","x":1.0}]}}',false],
    ['{"feeds":{"A":[{"url":"a","x":1e400}]}}',false],
    ['{"vendor":{"x":},"feeds":{}}',false],
    ['{"feeds":{},}',false],
    ['[]',false],
    [Buffer.from([123,255,125]),false],
    ['{"feeds":'+'['.repeat(20000)+'0'+']'.repeat(20000)+'}',false]
  ];
  for(const [source,allowed] of cases){
    const raw=Buffer.isBuffer(source)?source:Buffer.from(source);
    let current={};
    try { current=JSON.parse(raw.toString('utf8')); } catch { /* malformed inputs remain refused */ }
    const write=()=>serializeWithOpaqueExtensions(raw,current,current);
    if(allowed) assert.doesNotThrow(write); else assert.throws(write,{code:'UNSAFE_COLLECTIONS_DOCUMENT'});
  }
});

test('canonical collection JSON avoids the managed safety scan without weakening fallback', () => {
  const {compileFunction}=require('node:vm'),{createRequire}=require('node:module');
  const file=require.resolve('./collectionsCodec.js'),actual=createRequire(file),parser=actual('jsonc-parser');
  let visits=0;
  const module={exports:{}};
  compileFunction(fs.readFileSync(file,'utf8'),['module','require'],{filename:file})(module,
    name=>name==='jsonc-parser'?{...parser,visit(...args){visits++;return parser.visit(...args);}}:actual(name));
  const {serializeWithOpaqueExtensions:serialize}=module.exports;
  const doc={feeds:{A:[{url:'synthetic',rating:3}]}},canonical=JSON.stringify(doc,null,2);
  for(const text of [canonical,canonical+'\n']) {
    assert.doesNotThrow(()=>serialize(Buffer.from(text),doc,doc));
    assert.equal(visits,0,'canonical input must not be rescanned');
  }
  const safe='{"feeds":{"A":[{"url":"synthetic","rating":3}]}}';
  assert.doesNotThrow(()=>serialize(Buffer.from(safe),JSON.parse(safe),JSON.parse(safe)));
  assert.equal(visits,1,'noncanonical input must be checked');
  const compact=JSON.parse(safe);
  let stringifications=0;
  Object.defineProperty(compact,'toJSON',{value(){stringifications++;return JSON.parse(safe);}});
  assert.doesNotThrow(()=>serialize(Buffer.from(safe),compact,JSON.parse(safe)));
  assert.equal(stringifications,0,'obviously compact JSON should not be canonicalized');
  for(const text of ['{"feeds":{"A":[{"x":1,"x":2}]}}','{"feeds":{"A":[{"x":1e400}]}}','{"feeds":{"A":[{"x":9007199254740993}]}}','[]']) {
    const before=visits;
    assert.throws(()=>serialize(Buffer.from(text),JSON.parse(text),JSON.parse(text)),{code:'UNSAFE_COLLECTIONS_DOCUMENT'});
    assert.equal(visits,before+1,'ambiguous input must be checked');
  }
  const before=visits;
  assert.throws(()=>serialize(Buffer.from([123,255,125]),{},{}),{code:'UNSAFE_COLLECTIONS_DOCUMENT'});
  assert.equal(visits,before,'invalid UTF-8 is refused before the parser');
});

test('local curation refuses changed or malformed references without touching the saved file',t=>{
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-curation-reference-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'),url='fixture:reference';
  const row={url,rating:4,loved:false,localReferenceId:'source-a'};
  const original={Fixture:[row]},next={Fixture:[{...row,localReferenceId:'source-b'}]};
  const {readPhotoCuration,commitPhotoCuration}=require('./collectionsCodec.js');
  const saved=feeds=>JSON.stringify({feeds,privatePhotoComments:{entries:{fixture:'private note'}}});
  fs.writeFileSync(jsonPath,saved(original));
  const before=readPhotoCuration({jsonPath,url,collections:original}).current;
  fs.writeFileSync(jsonPath,saved(next));const changed=fs.readFileSync(jsonPath,'utf8');
  const request=patch=>({url,patch,expected:before.expected,capability:before.capability});
  assert.equal(commitPhotoCuration({jsonPath,collections:next},request({rating:8})).conflict,true);
  assert.equal(commitPhotoCuration({jsonPath,collections:next},request({rating:4})).conflict,true);
  assert.equal(commitPhotoCuration({jsonPath,collections:original},request({rating:8})).conflict,true);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),changed);
  const fresh=readPhotoCuration({jsonPath,url,collections:next}).current;
  assert.equal(commitPhotoCuration({jsonPath,collections:next},{...request({rating:8}),expected:fresh.expected}).occurrences[0].savedScore,8);
  const committed=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.equal(committed.feeds.Fixture[0].localReferenceId,'source-b');
  assert.equal(committed.privatePhotoComments.entries.fixture,'private note');
  const invalid={Fixture:[{...row,localReferenceId:null}]};
  fs.writeFileSync(jsonPath,saved(invalid));const invalidBytes=fs.readFileSync(jsonPath,'utf8');
  const observed=readPhotoCuration({jsonPath,url,collections:invalid}).current;
  assert.equal(observed.editable,false);
  assert.equal(commitPhotoCuration({jsonPath,collections:invalid},{...request({rating:8}),expected:observed.expected}).conflict,true);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),invalidBytes);
});

test('reference assignment recovery rechecks the exact original safety gates after a lost acknowledgement',t=>{
  const {assignLocalReference}=require('./collectionsCodec.js'),f=localReferenceFixture(t);
  const {observeOccurrence,observeSavedDocument}=require('../domain/occurrenceCuration.js');
  const feeds={A:[{url:'same',rating:4,isBroken:true}]},source=JSON.stringify({feeds});
  const target={url:'same',pool:'A',index:0};
  const request={...target,id:f.id,expected:observeOccurrence(feeds,target),savedExpected:observeSavedDocument(Buffer.from(source))};
  const options={...f.options,collections:feeds,recovery:true,recoveryGeneration:'a'.repeat(64)};
  fs.writeFileSync(f.jsonPath,source);
  const lost={...fs,renameSync(from,to){fs.renameSync(from,to);throw new Error('lost acknowledgement');}};
  assert.throws(()=>assignLocalReference({...options,fsImpl:lost},request),/not confirmed/);
  const saved=fs.readFileSync(f.jsonPath,'utf8');
  const noWrite={...fs,writeFileSync(){throw new Error('must not rewrite');}};
  const result=assignLocalReference({...options,fsImpl:noWrite},request);
  assert.equal(result.status,'confirmed');
  assert.equal(result.collections.A[0].localReferenceId,f.id);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),saved);

  const unsafe='{"extra":{"x":1,"x":2},"feeds":{"A":[{"url":"same","rating":4}]}}';
  const unsafeFeeds=JSON.parse(unsafe).feeds;
  const unsafeRequest={...request,expected:observeOccurrence(unsafeFeeds,target),savedExpected:observeSavedDocument(Buffer.from(unsafe))};
  const apparent=unsafe.replace('"rating":4}',`"rating":4,"localReferenceId": "${f.id}"}`);
  fs.writeFileSync(f.jsonPath,apparent);
  assert.equal(assignLocalReference({...options,collections:unsafeFeeds,fsImpl:noWrite},unsafeRequest),null,
    'the reconstructed original must still pass recovery JSON validation');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),apparent);
});

test('explicit local preparation retries only the original assignment after a pre-rename failure',t=>{
  const {prepareLocalReference}=require('./collectionsCodec.js'),f=localReferenceFixture(t);
  const unique={...f.feeds,B:[{url:'other'}]},source=JSON.stringify({feeds:unique});
  fs.writeFileSync(f.jsonPath,source);
  let attempts=0;
  const failOnce={...fs,renameSync(from,to){attempts++;if(attempts===1)throw new Error('failure before rename');fs.renameSync(from,to);}};
  const result=prepareLocalReference({...f.options,collections:unique,fsImpl:failOnce,
    withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})},{url:'same',pool:'A'});
  assert.equal(result.status,'assigned');
  assert.equal(attempts,2);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath,'utf8')).feeds.A[0].localReferenceId,result.reference.id);
  assert.equal(result.collections.A[0].localReferenceId,result.reference.id);
});


test('local preparation reports uncertainty when a saved assignment can no longer be reconciled',t=>{
  const {prepareLocalReference}=require('./collectionsCodec.js'),f=localReferenceFixture(t);
  const unique={...f.feeds,B:[{url:'other'}]};
  fs.writeFileSync(f.jsonPath,JSON.stringify({feeds:unique,privatePhotoComments:{version:1,entries:{}}}));
  let renames=0;
  const changedAfterWrite={...fs,renameSync(from,to){
    fs.renameSync(from,to); renames++;
    const saved=JSON.parse(fs.readFileSync(to,'utf8'));
    saved.feeds.A[0].rating=9;
    fs.writeFileSync(to,JSON.stringify(saved));
    throw new Error('lost acknowledgement');
  }};
  const options={...f.options,collections:unique,fsImpl:changedAfterWrite,
    withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})};
  assert.deepEqual(prepareLocalReference(options,{url:'same',pool:'A'}),{status:'unconfirmed'});
  const saved=JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));
  assert.equal(renames,1,'a changed saved observation must not be rewritten');
  assert.equal(saved.feeds.A[0].rating,9);
  assert.match(saved.feeds.A[0].localReferenceId,/^[0-9a-f-]{36}$/);
  assert.equal(unique.A[0].localReferenceId,undefined);
});


test('local preparation reports uncertainty when the second attempt is the uncertain write',t=>{
  const {prepareLocalReference}=require('./collectionsCodec.js'),f=localReferenceFixture(t);
  const unique={...f.feeds,B:[{url:'other'}]};
  fs.writeFileSync(f.jsonPath,JSON.stringify({feeds:unique}));
  let reads=0,renames=0;
  const uncertainSecond={...fs,
    readFileSync(file,...args) {
      if (file===f.jsonPath && ++reads===2) throw new Error('synthetic read failure');
      return fs.readFileSync(file,...args);
    },
    renameSync(from,to) {fs.renameSync(from,to);renames++;throw new Error('lost acknowledgement');}
  };
  const result=prepareLocalReference({...f.options,collections:unique,fsImpl:uncertainSecond,
    withLocalReferenceInventory:callback=>callback({status:'available',complete:true,ids:[]})},
  {url:'same',pool:'A'});
  assert.deepEqual(result,{status:'unconfirmed'});
  assert.equal(renames,1);
  assert.match(JSON.parse(fs.readFileSync(f.jsonPath,'utf8')).feeds.A[0].localReferenceId,/^[0-9a-f-]{36}$/);
  assert.equal(unique.A[0].localReferenceId,undefined);
});

test('local preparation does not report a write uncertainty when inventory prevents any write',t=>{
  const {prepareLocalReference}=require('./collectionsCodec.js'),f=localReferenceFixture(t);
  const unique={...f.feeds,B:[{url:'other'}]},source=JSON.stringify({feeds:unique});
  fs.writeFileSync(f.jsonPath,source);
  let renames=0;
  const observe={...fs,renameSync(){renames++;throw new Error('unexpected write');}};
  const result=prepareLocalReference({...f.options,collections:unique,fsImpl:observe,
    withLocalReferenceInventory:callback=>callback({status:'unavailable',complete:false,ids:[]})},
  {url:'same',pool:'A'});
  assert.equal(result,null);
  assert.equal(renames,0);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),source);
});


test('private notes projection returns validated note entries without unrelated metadata', t => {
  const {exportPrivatePhotoNotes}=require('./collectionsCodec.js');
  assert.equal(typeof exportPrivatePhotoNotes,'function','private note projection must be exported');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-private-notes-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const raw=JSON.stringify({
    feeds:{A:[{url:'PRIVATE_FEED_URL',padding:'x'.repeat(8192)}]},
    settings:{token:'PRIVATE_SETTING'},
    privatePhotoComments:{version:1,entries:{'url:fixture-note':'A private fixture note'},extension:{secret:'PRIVATE_EXTENSION'}}
  });
  fs.writeFileSync(jsonPath,raw);
  const body=exportPrivatePhotoNotes({jsonPath});
  assert.deepEqual(JSON.parse(body),{format:'lumina-private-photo-notes-v1',entries:{'url:fixture-note':'A private fixture note'}});
  assert.doesNotMatch(body,/PRIVATE_FEED_URL|PRIVATE_SETTING|PRIVATE_EXTENSION/);
  assert.ok(Buffer.byteLength(body)<256,'the response excludes the large unrelated feed');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw,'review must never rewrite the source');
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{}}));
  assert.deepEqual(JSON.parse(exportPrivatePhotoNotes({jsonPath})),{format:'lumina-private-photo-notes-v1',entries:{}});
});

test('private notes projection fails closed on ambiguous, unsafe and oversized source', t => {
  const {exportPrivatePhotoNotes}=require('./collectionsCodec.js');
  assert.equal(typeof exportPrivatePhotoNotes,'function','private note projection must be exported');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-private-notes-bad-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const invalid=[
    '{"feeds":{},"privatePhotoComments":{},"privatePhotoComments":{}}',
    '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{"url:x":"one","url:x":"two"}}}',
    '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{"url:x":" padded "}}}',
    '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{},"extra":{"k":1,"k":2}}}',
    '{"feeds":[],"privatePhotoComments":{"version":1,"entries":{}}}',
    Buffer.from([0xff]),
    '{"feeds":{},"padding":"'+'x'.repeat(8*1024*1024)+'"}'
  ];
  for(const raw of invalid) {
    fs.writeFileSync(jsonPath,raw);
    const before=fs.readFileSync(jsonPath);
    assert.throws(()=>exportPrivatePhotoNotes({jsonPath}));
    assert.deepEqual(fs.readFileSync(jsonPath),before);
  }
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:{}}));
  const link=path.join(dir,'link.json');fs.symlinkSync(jsonPath,link);
  assert.throws(()=>exportPrivatePhotoNotes({jsonPath:link}));
  assert.throws(()=>exportPrivatePhotoNotes({jsonPath:path.join(dir,'missing')}));
});
