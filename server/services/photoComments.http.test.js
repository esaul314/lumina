// Real loopback REST + domain interpreter + task-owned durable collection file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Worktrees may reuse the installed client dependencies without creating another copy.
const socketClient = () => require(path.join(process.env.LUMINA_TEST_CLIENT_NODE_MODULES ?? path.join(__dirname, '../../client/node_modules'), 'socket.io-client'));
const http = require('node:http');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const { createDomainDispatcher } = require('../domain/dispatch.js');
const { decodePhotoCommentCommand } = require('../domain/commands.js');
const { createPhotoCommentStore } = require('./photoComments.js');
const { buildGooglePhotoProxyUrl, mergeSyncedMediaItems, normalizeCachedMediaItem, dedupeMediaItemsById } = require('./googlePhotosCache.js');
const { loadCollectionsSnapshot, saveCollectionsSnapshot, readPhotoCuration, commitPhotoCuration } = require('../config/collectionsCodec.js');

const a = { url: 'https://images.example.test/a.jpg', title: 'Caption', rating: 7 };
const g = { id: 'picker-id', url: buildGooglePhotoProxyUrl('picker-id'), googleBaseUrl: 'signed', rating: 6 };
const routesPath = path.join(__dirname, '../routes.js');
function loadRoutes(googleRows, reads = [], identity, dedupeCache = false) {
  const module = { exports: {} }, nativeRequire = createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath, 'utf8'), ['module', 'require'], { filename: routesPath })(
    module, name => name === './services/googlePhotos.js'
      ? {
          getCachedMediaItems: (options) => {
            reads.push(options);
            if (identity.browseUnavailable) throw new Error('Synthetic browse owner unavailable');
            return dedupeCache ? dedupeMediaItemsById(googleRows.map(normalizeCachedMediaItem).filter(Boolean)) : structuredClone(googleRows);
          },
          getCachedMediaItemsForIdentity: () => {
            identity.calls++;
            if (identity.unavailable) throw new Error('Synthetic identity owner unavailable');
            const rows = structuredClone(identity.rows ?? googleRows);
            return dedupeCache ? rows.map(normalizeCachedMediaItem) : rows;
          }
        }
      : name === './services/weather.js' ? {} : nativeRequire(name)
  );
  return module.exports;
}
async function withHttp(run, { missingWriter = false, missingReader = false, failWrite = false, snapshotPath = null, persistRatings = false, uniqueInitial = false, googleRows = [structuredClone(g)], storeFactory = createPhotoCommentStore, curationFailure = false, curationCommit = commitPhotoCuration, missingCurationWriter = false, emitFailure = false, dedupeCache = false } = {}) {
  const dir = snapshotPath ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-comments-http-'));
  const jsonPath = snapshotPath ?? path.join(dir, 'collections.json');
  const collections = fs.existsSync(jsonPath)
    ? loadCollectionsSnapshot({ jsonPath, defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) }).collections
    : { A: [structuredClone(a)], B: [uniqueInitial ? { ...a, url: a.url + '?other=1' } : structuredClone(a)] };
  const state = { currentCategory: 'A', photosList: [structuredClone(a)], activePhoto: structuredClone(a), widgets: {},
    searchKeywords: {}, feedConfigs: {}, poolPolicies: {}, excludedKeywords: [], manualLocation: {} };
  if (!fs.existsSync(jsonPath)) fs.writeFileSync(jsonPath, JSON.stringify({ feeds: collections }));
  const store = storeFactory({ jsonPath });
  const events = [], saved = [], cacheReads = [], identity = {calls:0, unavailable:false};
  const failures = {write:curationFailure, emit:emitFailure, afterRename:false, renames:0};
  const curationOptions = url => ({jsonPath, collections, externalCollections:{'Google Photos':googleRows},
    googleProxy:typeof url === 'string' && url.startsWith('/api/google-photos/'),
    fsImpl:{...fs, renameSync(...args) {
      if (failures.write) throw new Error('Injected file failure');
      fs.renameSync(...args);failures.renames++;
      if (failures.afterRename) {failures.afterRename=false;throw new Error('Injected uncertainty after actual rename');}
    }}});
  const sockets = new Map([['timer-socket', {connected: true, emit: (...args) => events.push(args)}]]);
  const io = { sockets: {sockets}, emit: (...args) => { if (failures.emit) throw new Error('Injected lost acknowledgement'); events.push(args); } };
  const dispatcher = createDomainDispatcher({
    state, collections, io, getRuntimeContext: () => ({ externalCollections: { 'Google Photos': googleRows } }),
    persistCollections(collections, state) {
      if (!persistRatings) throw new Error('Must not persist normal collections for a comment');
      saveCollectionsSnapshot({ jsonPath, collections, state });
    },
    persistExternalPhotoMetadata({ url, metadata }) {
      const row = googleRows.find(row => row.url === url);
      if (row) Object.assign(row, metadata);
    },
    ...(!missingCurationWriter ? {commitPhotoCuration:payload => curationCommit(curationOptions(payload.url),payload)} : {}),
    persistEnvVars() { throw new Error('Must not persist secrets'); },
    ...(!missingWriter ? { savePhotoComment: ({ url, comment, expected, generation }) => {
      if (failWrite) throw new Error('Injected persistence failure');
      saved.push({ url, comment });
      return store.write({ url }, comment, expected, generation);
    } } : {})
  });
  const app = require('express')(); app.use(require('express').json());
  loadRoutes(googleRows, cacheReads, identity, dedupeCache)({ app, state, collections, io, port: 0, getWeatherData: () => null, setWeatherData() {},
    dispatchCommand: dispatcher.dispatchCommand,
    readPhotoCuration:url => readPhotoCuration({...curationOptions(url),url}).current,
    ...(!missingReader ? { readPhotoComment: photo => store.read(photo) } : {})
  });
  const server = http.createServer(app);
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const request = async (method, body = {}, url = '/api/admin/photo-comment') => {
      if (url === '/api/photos/next-smart' && body.expectedRevision && !Object.hasOwn(body, 'socketId')) body = {...body, socketId: 'timer-socket'};
      if (method === 'PUT' && url === '/api/admin/photo-comment') {
        if (!Object.hasOwn(body, 'expected')) body={...body,expected:store.read({url:body.url || 'fixture-unknown'}).comment};
        if (!Object.hasOwn(body, 'generation')) body={...body,generation:require('../config/atomicFile.js').getMutationGeneration()};
      }
      const response = await fetch(origin + (method === 'GET' ? url + '?url=' + encodeURIComponent(body.url ?? '') : url), {
        method, ...(method !== 'GET' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
      });
      return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
    };
    await run({ request, state, collections, store, jsonPath, events, saved, dispatcher, origin, googleRows, cacheReads, identity, failures, curationOptions, sockets, io });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('strict comment command decoder allows clear, trims text, rejects malformed/oversized payloads', () => {
  assert.deepEqual(decodePhotoCommentCommand({ url: a.url, comment: '  Note  ', expected: '' }), {
    type: 'set-photo-comment', payload: { url: a.url, comment: 'Note', expected: '' }
  });
  assert.equal(decodePhotoCommentCommand({ url: a.url, comment: '', expected: '' }).payload.comment, '');
  [null, [], {}, { url: '' }, { url: a.url }, { url: a.url, comment: null },
    { url: a.url, comment: 1 }, { url: a.url, comment: 'x'.repeat(2001) }]
    .forEach(input => assert.equal(decodePhotoCommentCommand(input), null));
});

test('REST create/read/edit/clear awaits durable effect, never changes ratings/captions or broadcasts comments', () => withHttp(async f => {
  assert.equal((await f.request('GET', { url: a.url })).body.comment, '');
  for (const comment of ['Private note', 'Edited note', '']) {
    const result = await f.request('PUT', { url: a.url, comment, rating: 1 });
    assert.equal(result.status, 200);
    assert.equal(result.body.comment, comment);
    assert.equal((await f.request('GET', { url: a.url })).body.comment, comment);
    assert.equal(createPhotoCommentStore({ jsonPath: f.jsonPath }).read(a).comment, comment);
    assert.equal(f.collections.A[0].rating, 7);
    assert.equal(f.collections.B[0].title, 'Caption');
  }
  assert.equal(f.saved.length, 3);
  assert.deepEqual(f.events, []);
}));

test('Google and duplicate-pool photos share comments without injecting them into normal API/state/photo responses', () => withHttp(async f => {
  for (const url of [a.url, g.url]) {
    assert.equal((await f.request('PUT', { url, comment: 'PRIVATE-SENTINEL' })).status, 200);
    assert.equal((await f.request('GET', { url })).body.comment, 'PRIVATE-SENTINEL');
  }
  const snapshot = f.dispatcher.refreshSnapshot();
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE-SENTINEL'));
  assert.ok(!JSON.stringify(f.state).includes('PRIVATE-SENTINEL'));
  for (const route of ['/api/state', '/api/pools/A/photos', '/api/pools/Google%20Photos/photos']) {
    const response = await fetch(f.origin + route);
    assert.ok(!(await response.text()).includes('PRIVATE-SENTINEL'));
  }
  assert.equal(f.store.read(f.collections.B[0]).comment, 'PRIVATE-SENTINEL');
}));

test('Google notes refuse a duplicated retained ID without leaking or rewriting the note', () => withHttp(async f => {
  const first = (await f.request('GET', {url:g.url})).body;
  assert.equal((await f.request('PUT', {url:g.url, comment:'PRIVATE-ORIGINAL', expected:first.comment, generation:first.generation})).status, 200);
  const observed = (await f.request('GET', {url:g.url})).body;
  const before = fs.readFileSync(f.jsonPath);
  const saved = f.saved.length;
  f.googleRows.push({...structuredClone(g), googleBaseUrl:'https://other.synthetic.invalid/image'});
  const duplicate = structuredClone(f.googleRows);
  const read = await f.request('GET', {url:g.url});
  const write = await f.request('PUT', {url:g.url, comment:'PRIVATE-REPLACEMENT', expected:observed.comment, generation:observed.generation});
  assert.equal(read.status, 503); assert.equal(write.status, 503);
  assert.equal(read.cache, 'no-store'); assert.equal(write.cache, 'no-store');
  for (const result of [read, write]) assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE-ORIGINAL|PRIVATE-REPLACEMENT/);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before);
  assert.equal(f.saved.length, saved); assert.deepEqual(f.googleRows, duplicate); assert.deepEqual(f.events, []);
  f.googleRows.pop();
  const recovered = await f.request('GET', {url:g.url});
  assert.equal(recovered.status, 200); assert.equal(recovered.body.comment, 'PRIVATE-ORIGINAL');
  assert.equal((await f.request('PUT', {url:g.url, comment:'Deliberate retry', expected:recovered.body.comment, generation:recovered.body.generation})).status, 200);
}, {dedupeCache:true}));

test('unavailable Google note identity does not block unrelated local notes', () => withHttp(async f => {
  const observed = (await f.request('GET', {url:g.url})).body;
  const before = fs.readFileSync(f.jsonPath);
  f.identity.unavailable = true;
  f.identity.browseUnavailable = true;
  const read = await f.request('GET', {url:g.url});
  const write = await f.request('PUT', {url:g.url, comment:'PRIVATE-DRAFT', expected:observed.comment, generation:observed.generation});
  assert.equal(read.status, 503); assert.equal(write.status, 503);
  assert.doesNotMatch(JSON.stringify([read.body, write.body]), /PRIVATE-DRAFT/);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before); assert.deepEqual(f.saved, []);
  const calls = f.identity.calls;
  const local = await f.request('GET', {url:a.url});
  assert.equal(local.status, 200);
  assert.equal((await f.request('PUT', {url:a.url, comment:'Local note', expected:local.body.comment, generation:local.body.generation})).status, 200);
  assert.equal(f.identity.calls, calls, 'local note does not require the Google identity owner');
}, {dedupeCache:true}));

test('a malformed exact local URL retains note access without a Google cache', () => withHttp(async f => {
  const url='http://[malformed', photo={url,title:'Synthetic legacy local row'};
  f.collections.A.push(photo);f.identity.browseUnavailable=true;f.identity.unavailable=true;
  const read=await f.request('GET',{url});
  assert.equal(read.status,200);assert.equal(read.body.comment,'');
  const write=await f.request('PUT',{url,comment:'Local recovery note',expected:read.body.comment,generation:read.body.generation});
  assert.equal(write.status,200);assert.equal(f.store.read(photo).comment,'Local recovery note');
  assert.equal(f.identity.calls,0,'an unrelated unavailable Google owner is not consulted');
}));

test('Google note lookup distinguishes an unavailable owner from a missing photo', () => withHttp(async f => {
  const observed = (await f.request('GET', {url:g.url})).body;
  const before = fs.readFileSync(f.jsonPath);
  f.identity.rows = [];
  const missingOwner = await f.request('GET', {url:g.url});
  const write = await f.request('PUT', {url:g.url, comment:'PRIVATE-DRAFT', expected:observed.comment, generation:observed.generation});
  assert.equal(missingOwner.status, 503); assert.equal(write.status, 503);
  assert.doesNotMatch(JSON.stringify([missingOwner.body, write.body]), /PRIVATE-DRAFT/);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before); assert.deepEqual(f.saved, []);
  f.identity.rows = [structuredClone(g)];
  f.googleRows.length = 0;
  assert.equal((await f.request('GET', {url:g.url})).status, 503, 'a vanished browse projection is not a known missing photo');
  f.identity.rows = [];
  assert.equal((await f.request('GET', {url:g.url})).status, 404);
  f.identity.unavailable = true;
  assert.equal((await f.request('GET', {url:g.url})).status, 503, 'an unreadable owner is not a known missing photo');
}, {dedupeCache:true}));

test('Google note lookup refuses inconsistent browse and strict source observations', () => withHttp(async f => {
  const observed = (await f.request('GET', {url:g.url})).body;
  const before = fs.readFileSync(f.jsonPath);
  f.identity.rows = [{...structuredClone(g), googleBaseUrl:'https://changed.synthetic.invalid/image'}];
  const read = await f.request('GET', {url:g.url});
  const write = await f.request('PUT', {url:g.url, comment:'PRIVATE-DRAFT', expected:observed.comment, generation:observed.generation});
  assert.equal(read.status, 503); assert.equal(write.status, 503);
  assert.doesNotMatch(JSON.stringify([read.body, write.body]), /PRIVATE-DRAFT/);
  assert.deepEqual(fs.readFileSync(f.jsonPath), before); assert.deepEqual(f.saved, []);
}, {dedupeCache:true}));

test('noncanonical Google note ID is refused without affecting saved bytes', () => {
  const id = ' picker-id ', url = buildGooglePhotoProxyUrl(id), googleRows = [{...structuredClone(g), id, url}];
  return withHttp(async f => {
    const before = fs.readFileSync(f.jsonPath);
    const read = await f.request('GET', {url});
    const write = await f.request('PUT', {url, comment:'PRIVATE-DRAFT', expected:'', generation:require('../config/atomicFile.js').getMutationGeneration()});
    assert.equal(read.status, 503); assert.equal(write.status, 503);
    assert.doesNotMatch(JSON.stringify([read.body, write.body]), /PRIVATE-DRAFT/);
    assert.deepEqual(fs.readFileSync(f.jsonPath), before); assert.deepEqual(f.saved, []);
  }, {googleRows, dedupeCache:true});
});

test('Google note identity refuses a curated proxy URL whose rendered owner differs', () => {
  const id = 'picker-id/', url = '/api/google-photos/media/picker-id/';
  const different = {...structuredClone(g), id, url:buildGooglePhotoProxyUrl(id)};
  const duplicate = {...structuredClone(g), googleBaseUrl:'https://different.synthetic.invalid/image'};
  return withHttp(async f => {
    f.collections.A.push({url, title:'Synthetic trailing slash'});
    f.store.write({url}, 'PRIVATE-TRAILING', '');
    const before = fs.readFileSync(f.jsonPath);
    const read = await f.request('GET', {url});
    const write = await f.request('PUT', {url, comment:'PRIVATE-DRAFT', expected:'PRIVATE-TRAILING',
      generation:require('../config/atomicFile.js').getMutationGeneration()});
    assert.equal(read.status, 503); assert.equal(write.status, 503);
    assert.equal(read.cache, 'no-store'); assert.equal(write.cache, 'no-store');
    assert.doesNotMatch(JSON.stringify([read.body, write.body]), /PRIVATE-TRAILING|PRIVATE-DRAFT/);
    assert.deepEqual(fs.readFileSync(f.jsonPath), before); assert.deepEqual(f.saved, []);
    assert.equal((await f.request('GET', {url:a.url})).status, 200);
  }, {googleRows:[different, structuredClone(g), duplicate], dedupeCache:true});
});

test('Google note identity refuses non-ASCII outer whitespace with different browser routing', () => withHttp(async f => {
  const base = '/api/google-photos/media/picker-id';
  const urls = ['\u00a0' + base, base + '\u00a0'];
  f.store.write({url:urls[0]}, 'PRIVATE-WHITESPACE', '');
  const before=fs.readFileSync(f.jsonPath);
  assert.notEqual(new URL(urls[0], 'http://fixture.invalid').pathname, base);
  assert.notEqual(new URL(urls[1], 'http://fixture.invalid').pathname, base);
  for(const url of urls) {
    f.collections.A.push({url});
    const read=await f.request('GET',{url});
    const write=await f.request('PUT',{url,comment:'PRIVATE-DRAFT',expected:'PRIVATE-WHITESPACE',
      generation:require('../config/atomicFile.js').getMutationGeneration()});
    assert.equal(read.status,503);assert.equal(write.status,503);
    assert.equal(read.cache,'no-store');assert.equal(write.cache,'no-store');
    assert.doesNotMatch(JSON.stringify([read.body,write.body]),/PRIVATE-WHITESPACE|PRIVATE-DRAFT/);
    assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  }
  assert.equal((await f.request('GET',{url:g.url})).status,200,'ordinary canonical Google URL remains readable');
  assert.deepEqual(f.saved,[]);
}, {dedupeCache:true}));

test('local-looking note URL is refused when browser normalization reaches an ambiguous Google route', () => {
  const url='/api/google-photos/./media/picker-id';
  const duplicate={...structuredClone(g),googleBaseUrl:'https://different.synthetic.invalid/image'};
  return withHttp(async f => {
    f.collections.A.push({url,title:'Synthetic proxy alias'});
    f.store.write({url},'PRIVATE-ALIAS','');
    const before=fs.readFileSync(f.jsonPath);
    assert.equal(new URL(url,'http://fixture.invalid').pathname,'/api/google-photos/media/picker-id');
    const read=await f.request('GET',{url});
    const write=await f.request('PUT',{url,comment:'PRIVATE-DRAFT',expected:'PRIVATE-ALIAS',
      generation:require('../config/atomicFile.js').getMutationGeneration()});
    assert.equal(read.status,503);assert.equal(write.status,503);
    assert.equal(read.cache,'no-store');assert.equal(write.cache,'no-store');
    assert.doesNotMatch(JSON.stringify([read.body,write.body]),/PRIVATE-ALIAS|PRIVATE-DRAFT/);
    assert.deepEqual(fs.readFileSync(f.jsonPath),before);assert.deepEqual(f.saved,[]);
    assert.equal((await f.request('GET',{url:a.url})).status,200);
  },{googleRows:[structuredClone(g),duplicate],dedupeCache:true});
});

test('C0-wrapped local note URLs cannot evade browser proxy detection', () => {
  const base='/api/google-photos/./media/picker-id';
  const duplicate={...structuredClone(g),googleBaseUrl:'https://different.synthetic.invalid/image'};
  return withHttp(async f => {
    for(const [index,url] of ['\u001f'+base,base+'\u001f'].entries()) {
      const note='PRIVATE-CONTROL-'+index;
      f.collections.A.push({url,title:'Synthetic proxy alias'});
      f.store.write({url},note,'');
      const before=fs.readFileSync(f.jsonPath);
      assert.equal(new URL(url,'http://fixture.invalid').pathname,'/api/google-photos/media/picker-id');
      const read=await f.request('GET',{url});
      const write=await f.request('PUT',{url,comment:'PRIVATE-DRAFT',expected:note,
        generation:require('../config/atomicFile.js').getMutationGeneration()});
      assert.equal(read.status,503);assert.equal(write.status,503);
      assert.equal(read.cache,'no-store');assert.equal(write.cache,'no-store');
      assert.doesNotMatch(JSON.stringify([read.body,write.body]),/PRIVATE-CONTROL|PRIVATE-DRAFT/);
      assert.deepEqual(fs.readFileSync(f.jsonPath),before);assert.deepEqual(f.saved,[]);
    }
    assert.equal((await f.request('GET',{url:a.url})).status,200);
  },{googleRows:[structuredClone(g),duplicate],dedupeCache:true});
});

test('non-ASCII proxy-alias paths follow the actual browser route', () => withHttp(async f => {
  const proxy='/api/google-photos/./media/\u00a0', notProxy='/api/google-photos/./media/OWNER/\u00a0';
  f.collections.A.push({url:proxy},{url:notProxy});
  f.store.write({url:proxy},'PRIVATE-PROXY','');f.store.write({url:notProxy},'PRIVATE-LOCAL','');
  f.identity.browseUnavailable=true;f.identity.unavailable=true;
  assert.equal(new URL(proxy,'http://fixture.invalid').pathname,'/api/google-photos/media/%C2%A0');
  assert.equal(new URL(notProxy,'http://fixture.invalid').pathname,'/api/google-photos/media/OWNER/%C2%A0');
  const before=fs.readFileSync(f.jsonPath), blocked=await f.request('GET',{url:proxy});
  const write=await f.request('PUT',{url:proxy,comment:'PRIVATE-DRAFT',expected:'PRIVATE-PROXY',
    generation:require('../config/atomicFile.js').getMutationGeneration()});
  assert.equal(blocked.status,503);assert.equal(write.status,503);
  assert.doesNotMatch(JSON.stringify([blocked.body,write.body]),/PRIVATE-PROXY|PRIVATE-DRAFT/);
  const local=await f.request('GET',{url:notProxy});
  assert.equal(local.status,200);assert.equal(local.body.comment,'PRIVATE-LOCAL');
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);assert.deepEqual(f.saved,[]);assert.equal(f.identity.calls,0);
}, {dedupeCache:true}));

test('noncanonical Google note identity is refused before any cache observation', () => {
  const id=' picker-id ',url=buildGooglePhotoProxyUrl(id),googleRows=[{...structuredClone(g),id,url}];
  return withHttp(async f => {
    const before=fs.readFileSync(f.jsonPath);
    const read=await f.request('GET',{url});
    const write=await f.request('PUT',{url,comment:'PRIVATE-DRAFT',expected:'',
      generation:require('../config/atomicFile.js').getMutationGeneration()});
    assert.equal(read.status,503);assert.equal(write.status,503);
    assert.equal(f.cacheReads.length,0);assert.equal(f.identity.calls,0);
    assert.deepEqual(fs.readFileSync(f.jsonPath),before);assert.deepEqual(f.saved,[]);
  },{googleRows,dedupeCache:true});
});

test('unrelated duplicate Google IDs do not block a unique note owner', () => {
  const other = {...structuredClone(g), id:'other-id', url:buildGooglePhotoProxyUrl('other-id')};
  return withHttp(async f => {
    const read = await f.request('GET', {url:g.url});
    assert.equal(read.status, 200);
    assert.equal((await f.request('PUT', {url:g.url, comment:'Unique note', expected:read.body.comment, generation:read.body.generation})).status, 200);
    assert.ok(f.identity.calls >= 2);
  }, {googleRows:[structuredClone(g), other, {...other,googleBaseUrl:'https://different.synthetic.invalid/image'}], dedupeCache:true});
});

test('invalid or unknown photo requests refuse before any persistence', () => withHttp(async f => {
  for (const method of ['GET', 'PUT']) {
    assert.equal((await f.request(method, { url: '', comment: 'Note' })).status, 400);
    assert.equal((await f.request(method, { url: 'https://missing.example.test', comment: 'Note' })).status, 404);
  }
  for (const comment of [null, {}, 'x'.repeat(2001)]) {
    assert.equal((await f.request('PUT', { url: a.url, comment })).status, 400);
  }
  assert.deepEqual(f.saved, []);
}));

test('missing comment capabilities report unavailable instead of false save/read success', async () => {
  await withHttp(async f => assert.equal((await f.request('PUT', { url: a.url, comment: 'Note' })).status, 503), { missingWriter: true });
  await withHttp(async f => assert.equal((await f.request('GET', { url: a.url })).status, 503), { missingReader: true });
});

test('persistence rejection returns failure and preserves private text and normal state', () => withHttp(async f => {
  const result = await f.request('PUT', { url: a.url, comment: 'Rejected' });
  assert.equal(result.status, 500);
  assert.ok(!result.body.success);
  assert.equal(f.store.read(a).comment, '');
  assert.equal(f.state.activePhoto.rating, 7);
  assert.deepEqual(f.events, []);
}, { failWrite: true }));


test('assembled comments survive real crawl/save, Google refresh and HTTP application reconstruction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-comments-reconstruction-'));
  const snapshotPath = path.join(dir, 'collections.json');
  const googleRows = [structuredClone(g)];
  let privateBefore;
  try {
    await withHttp(async f => {
      for (const url of [a.url, g.url]) assert.equal((await f.request('PUT', { url, comment: 'PRIVATE_INTEGRATED' })).status, 200);
      const observed=await f.request('GET',{url:a.url},'/api/admin/photo-curation');
      assert.equal((await f.request('PATCH',{url:a.url,capability:'curated-fields-v1',expected:observed.body.expected,patch:{rating:9,loved:true}},'/api/admin/photo-curation')).status,200);
      // Closed credential adapter; real crawler with an offline provider response.
      const filename = require.resolve('./crawler.js'), module = { exports: {} }, native = createRequire(filename);
      compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'exports'], { filename })(
        name => name === '../config/env.js' ? { readEnvVar: (_name, fallback = '') => fallback } : native(name), module, module.exports
      );
      let calls = 0;
      const crawled = await module.exports.crawlAllCollections(f.collections, { A: { unsplash: { enabled: true, keywords: ['forest'] } } },
        null, [], null, () => new Date('2026-11-25T00:00:00Z'), {
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ results: ++calls === 1
            ? [{ width: 1200, height: 800, urls: { raw: 'https://images.unsplash.com/new-fixture' }, description: 'New fixture' }] : [] }) })
        });
      assert.equal(crawled.updatedAny, true);
      assert.ok(crawled.updatedCollections.A.some(row => row.url.includes('new-fixture')));
      saveCollectionsSnapshot({ jsonPath: f.jsonPath, collections: crawled.updatedCollections, state: f.state });
      // Seed a legacy duplicate after a successful ordinary unique-row save.
      const persisted = JSON.parse(fs.readFileSync(f.jsonPath, 'utf8'));
      assert.equal(persisted.feeds.A.filter(row => row.url === a.url).length, 1);
      privateBefore = structuredClone(persisted.privatePhotoComments);
      persisted.feeds.A.push(structuredClone(persisted.feeds.A.find(row => row.url === a.url)));
      fs.writeFileSync(f.jsonPath, JSON.stringify(persisted));
      assert.equal(JSON.parse(fs.readFileSync(f.jsonPath, 'utf8')).feeds.A.filter(row => row.url === a.url).length, 2);
      const refreshed = mergeSyncedMediaItems([{ ...g, url: buildGooglePhotoProxyUrl(g.id, { width: 400 }), googleBaseUrl: 'fresh-signed' }], googleRows);
      googleRows.splice(0, googleRows.length, ...refreshed);
      assert.equal((await f.request('GET', { url: googleRows[0].url })).body.comment, 'PRIVATE_INTEGRATED');
      assert.equal((await f.request('GET', { url: g.url })).status, 404);
    }, { snapshotPath, googleRows, uniqueInitial: true }); // closes first listener and discards its dispatcher/store
    await withHttp(async f => {
      assert.equal((await f.request('GET', { url: a.url })).body.comment, 'PRIVATE_INTEGRATED');
      assert.equal((await f.request('GET', { url: googleRows[0].url })).body.comment, 'PRIVATE_INTEGRATED');
      assert.equal(f.collections.A.filter(row => row.url === a.url).length, 2, 'reconstruction retains legacy occurrences');
      const persisted = JSON.parse(fs.readFileSync(f.jsonPath, 'utf8'));
      assert.equal(persisted.feeds.A.filter(row => row.url === a.url).length, 2, 'reconstruction does not rewrite the legacy duplicate');
      assert.deepEqual(persisted.privatePhotoComments, privateBefore);
      assert.equal(f.collections.A.find(row => row.url === a.url).rating, 9);
      assert.equal(f.collections.A.find(row => row.url === a.url).loved, true);
      for (const route of ['/api/state', '/api/photos', '/api/pools', '/api/pools/A/photos']) {
        assert.ok(!(await (await fetch(f.origin + route)).text()).includes('PRIVATE_INTEGRATED'));
      }
      for (const pool of Object.keys(f.collections)) f.collections[pool] = f.collections[pool].filter(row => row.url !== a.url);
      const beforeRefusedSave = fs.readFileSync(f.jsonPath, 'utf8');
      assert.throws(() => saveCollectionsSnapshot({ jsonPath: f.jsonPath, collections: f.collections, state: f.state }), { code: 'DUPLICATE_COLLECTION_URLS' });
      assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), beforeRefusedSave, 'duplicate guard retains the saved comments and occurrences');
      assert.equal((await f.request('GET', { url: a.url })).status, 404, 'in-memory removal is not a durable save');
      assert.equal(f.store.read(a).comment, 'PRIVATE_INTEGRATED');
      f.collections.A.push({ ...a, url: a.url + '?new-identity=1' });
      assert.equal((await f.request('GET', { url: a.url + '?new-identity=1' })).body.comment, '');
      assert.equal((await f.request('PUT', { url: googleRows[0].url, comment: '' })).status, 200);
    }, { snapshotPath, googleRows }); // same durable path, reconstructed real HTTP app
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('explicit rating reset survives real HTTP, durable reconstruction and Google refresh without losing comments', async () => {
  const { decodePhotoRatingCommand } = require('../domain/commands.js');
  const { selectWeightedRandomPhoto, filterVisiblePhotos } = require('../domain/selectors.js');
  const { normalizeCachedMediaItem, buildCachedMediaItem } = require('./googlePhotosCache.js');
  const { projectPhotoRatingUpdate } = require('../config/collectionPhotoUpdaters.js');
  const reset = decodePhotoRatingCommand({ url: a.url, rating: null });
  assert.equal(reset.payload.rating, null);
  [undefined, NaN, 0, 11, 'bad'].forEach(rating => assert.equal(decodePhotoRatingCommand({ url: a.url, rating }), null));
  assert.equal(projectPhotoRatingUpdate(null).updater(a).rating, null);
  assert.equal(projectPhotoRatingUpdate('8suffix').rating, 8); // legacy coercion retained
  assert.equal(buildCachedMediaItem({ id: 'new' }, '', {}, 0).rating, null);
  assert.equal(normalizeCachedMediaItem({ id: 'new' }).rating, null);
  assert.equal(normalizeCachedMediaItem({ id: 'legacy', rating: 10 }).rating, 10);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-unrated-'));
  const snapshotPath = path.join(dir, 'collections.json'), googleRows = [structuredClone(g)];
  try {
    await withHttp(async f => {
      await f.request('PUT', { url: a.url, comment: 'PRIVATE_RATING_NOTE' });
      for (const url of [a.url, g.url]) {
        for (const rating of [4, null]) {
          const result = await f.request('PATCH', { url, rating }, '/api/photos');
          assert.equal(result.status, 200);
          assert.equal(result.body.photo.rating, rating);
        }
      }
      assert.equal(f.collections.A[0].rating, null);
      assert.equal(JSON.parse(fs.readFileSync(snapshotPath, 'utf8')).feeds.A[0].rating, null);
      assert.equal((await f.request('PATCH', { url: a.url }, '/api/photos')).status, 404);
      assert.equal((await f.request('PATCH', { url: a.url, rating: 11 }, '/api/photos')).status, 400);
      const updated = mergeSyncedMediaItems([{ ...g, googleBaseUrl: 'refreshed', rating: 10 }], googleRows);
      googleRows.splice(0, googleRows.length, ...updated);
      assert.equal(googleRows[0].rating, null);
      assert.equal(f.store.read(a).comment, 'PRIVATE_RATING_NOTE');
      assert.ok(!JSON.stringify(f.dispatcher.refreshSnapshot()).includes('PRIVATE_RATING_NOTE'));
    }, { snapshotPath, googleRows, persistRatings: true, uniqueInitial: true });
    await withHttp(async f => {
      assert.equal(f.collections.A[0].rating, null);
      assert.equal(f.store.read(a).comment, 'PRIVATE_RATING_NOTE');
    }, { snapshotPath, googleRows, persistRatings: true, uniqueInitial: true });
    const rows = [{ url: 'unrated', rating: null }, { url: 'explicit', rating: 10 }, { url: 'banned', rating: 1 }, { url: 'broken', rating: null, isBroken: true }];
    assert.deepEqual(filterVisiblePhotos(rows).map(row => row.url), ['unrated', 'explicit']);
    assert.equal(selectWeightedRandomPhoto({ photos: rows, rng: () => 0.25 }).url, 'unrated');
    assert.equal(selectWeightedRandomPhoto({ photos: rows, rng: () => 0.75 }).url, 'explicit');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PUT requires an exact last-read value, including identical requests; two stale clients cannot overwrite', () => withHttp(async f => {
  const observed = await f.request('GET', {url:a.url});assert.equal(observed.cache,'no-store');
  const first = observed.body;
  const second = (await f.request('GET', {url:a.url})).body;
  const original = fs.readFileSync(f.jsonPath,'utf8');
  for (const expected of [undefined,null,12,' untrimmed ']) {
    const result = await f.request('PUT',{url:a.url,comment:'First',expected});
    assert.equal(result.status,expected===undefined?428:400);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),original);
  }
  assert.equal((await f.request('PUT',{url:a.url,comment:'First',expected:first.comment})).status,200);
  const bytes = fs.readFileSync(f.jsonPath,'utf8');
  const conflict = await f.request('PUT',{url:a.url,comment:'Second',expected:second.comment});
  assert.equal(conflict.status,409);assert.equal(conflict.cache,'no-store');assert.match(conflict.body.latest.generation,/^[a-f0-9]{64}$/);assert.deepEqual(conflict.body.latest,{key:first.key,comment:'First',precondition:'exact-comment-v1',generation:conflict.body.latest.generation});
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes,'conflict has no write');
  assert.equal((await f.request('PUT',{url:a.url,comment:'First',expected:second.comment})).status,200,'lost success acknowledgement can retry identically');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes,'identical retry needs no rewrite');
  assert.equal((await f.request('PUT',{url:a.url,comment:'Second',expected:conflict.body.latest.comment})).status,200);
  assert.equal((await f.request('PUT',{url:a.url,comment:'',expected:'First'})).status,409,'stale clear cannot erase newer text');
  assert.equal((await f.request('PUT',{url:a.url,comment:'',expected:'Second'})).status,200);
  assert.deepEqual(f.events,[]);assert.equal(f.collections.A[0].rating,7);
}));

test('comment-only lookups request retained read-only Google rows, including unavailable media', () => withHttp(async f => {
  assert.equal((await f.request('GET',{url:g.url})).status,200);
  assert.equal((await f.request('PUT',{url:g.url,comment:'Private',expected:''})).status,200);
  assert(f.cacheReads.length>=2);assert(f.cacheReads.every(options=>options?.readOnly===true&&options.includeUnavailable===true));
  for(const route of ['/api/state','/api/admin/permanent-gallery','/api/admin/permanent-gallery?scope=google-cache']) {
    const text=await (await fetch(f.origin+route)).text();assert(!text.includes('Private'),'private comment never joins a list/shared projection');
  }
}));

test('disabled store comparison negative control is caught by actual HTTP stale-write oracle', async () => {
  const filename=require.resolve('./photoComments.js'),module={exports:{}},native=createRequire(filename);
  compileFunction(fs.readFileSync(filename,'utf8'),['require','module','exports'],{filename})(name=>name==='../domain/photoComments.js'
    ? {...native(name),comparePhotoComment:()=> 'write'}:native(name),module,module.exports);
  const oracle=async f=>{
    assert.equal((await f.request('PUT',{url:a.url,comment:'Newer',expected:''})).status,200);
    assert.equal((await f.request('PUT',{url:a.url,comment:'Stale',expected:''})).status,409);
  };
  await withHttp(oracle);
  await assert.rejects(withHttp(oracle,{storeFactory:module.exports.createPhotoCommentStore}),/200 !== 409/);
});

test('actual unreadable private file rejects HTTP read/write without reconstructing or leaking a false empty comment', () => withHttp(async f => {
  const valid=fs.readFileSync(f.jsonPath,'utf8');fs.writeFileSync(f.jsonPath,'{');
  assert.equal((await f.request('GET',{url:a.url})).status,500);
  assert.equal((await f.request('PUT',{url:a.url,comment:'Must not replace',expected:''})).status,500);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),'{');
  fs.writeFileSync(f.jsonPath,valid);assert.equal((await f.request('GET',{url:a.url})).body.comment,'');
}));

// Curation uses the same actual HTTP/dispatcher/file harness, never the legacy echo.
const curationPath = '/api/admin/photo-curation';
const observeCuration = f => f.request('GET',{url:a.url},curationPath);
const curationBody = (observed, patch) => ({url:a.url,capability:'curated-fields-v1',expected:observed.body.expected,patch});
test('curation strict HTTP CAS updates all exact local occurrences and preserves latest raw metadata/comments', () => withHttp(async f => {
  const left = await observeCuration(f), right = await observeCuration(f);
  assert.equal(left.cache,'no-store'); assert.equal(left.body.editable,true); assert.equal(left.body.count,2);
  const latest=JSON.parse(fs.readFileSync(f.jsonPath)); latest.privatePhotoComments={version:1,entries:{'url:fixture':'Retain private'}};
  latest.extra={preserve:true}; latest.feeds.A[0].dimensions={width:123}; latest.feeds.B[0].isBroken=true;
  fs.writeFileSync(f.jsonPath,JSON.stringify(latest));
  const saved=await f.request('PATCH',curationBody(left,{rating:9,loved:true}),curationPath);
  assert.equal(saved.status,200);assert.equal(saved.body.url,a.url);assert.equal(saved.body.occurrences[0].savedScore,9);
  const disk=JSON.parse(fs.readFileSync(f.jsonPath));
  assert.deepEqual(disk.extra,latest.extra);assert.deepEqual(disk.privatePhotoComments,latest.privatePhotoComments);
  assert.deepEqual(disk.feeds.A[0].dimensions,{width:123});assert.equal(disk.feeds.B[0].isBroken,true);
  assert.ok(Object.values(disk.feeds).flat().every(p=>p.rating===9&&p.loved===true));
  assert.ok(Object.values(f.collections).flat().every(p=>p.rating===9&&p.loved===true));
  const stale=await f.request('PATCH',curationBody(right,{rating:3}),curationPath);
  assert.equal(stale.status,409);assert.equal(stale.body.latest.occurrences[0].savedScore,9);
  assert.equal(f.collections.A[0].rating,9);assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,9);
  assert.ok(!JSON.stringify(saved.body).includes('Retain private')); assert.ok(!JSON.stringify(f.events).includes('Retain private'));
  assert.equal((await f.request('PUT',{url:a.url,comment:'Private after curation'})).status,200);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,9);
  const cold=loadCollectionsSnapshot({jsonPath:f.jsonPath,defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
  assert.equal(cold.collections.A[0].rating,9);assert.ok(Object.values(cold.collections).flat().filter(p=>p.url===a.url).every(p=>p.loved===true));
}));
test('curation confirms already-matching values without rewriting and still persists a real change', () => withHttp(async f => {
  const observed = await observeCuration(f);
  const before = fs.readFileSync(f.jsonPath, 'utf8');
  f.failures.write = true;
  const unchanged = await f.request('PATCH', curationBody(observed, {rating: 7}), curationPath);
  assert.equal(unchanged.status, 200);
  assert.equal(f.failures.renames, 0);
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before);
  f.failures.write = false;
  const changed = await f.request('PATCH', curationBody(observed, {rating: 8}), curationPath);
  assert.equal(changed.status, 200);
  assert.equal(f.failures.renames, 1);
  assert.ok(Object.values(JSON.parse(fs.readFileSync(f.jsonPath)).feeds).flat().every(row => row.rating === 8));
}));
test('curation atomic file failure leaves memory untouched; identical retry and lost-ack retry confirm actual disk', () => withHttp(async f => {
  const observed=await observeCuration(f), body=curationBody(observed,{rating:8,loved:true});
  const before=fs.readFileSync(f.jsonPath,'utf8'); f.failures.write=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,500);
  assert.equal(f.collections.A[0].rating,7);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);assert.deepEqual(f.events,[]);
  f.failures.write=false;f.failures.emit=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,500);
  assert.equal(f.collections.A[0].rating,8);assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,8);
  f.failures.emit=false;f.failures.write=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,200,'retry reads actual disk and needs no rewrite');
  assert.deepEqual(fs.readdirSync(require('node:path').dirname(f.jsonPath)),['collections.json']);
}));
test('curation rating1 recovers playback; unrate leaves broken flag and global fallback unchanged; loved never deletes', () => withHttp(async f => {
  f.state.unratedPlaybackWeight=6;
  f.collections.A.push({url:'https://images.example.test/next.jpg',rating:8,title:'Next'});
  const snapshot=JSON.parse(fs.readFileSync(f.jsonPath));snapshot.feeds=f.collections;fs.writeFileSync(f.jsonPath,JSON.stringify(snapshot));
  let read=await observeCuration(f);
  assert.equal((await f.request('PATCH',curationBody(read,{rating:1}),curationPath)).status,200);
  assert.notEqual(f.state.activePhoto?.url,a.url);assert.ok(f.state.photosList.every(p=>p.url!==a.url));
  Object.values(f.collections).flat().filter(p=>p.url===a.url).forEach(p=>{p.isBroken=true;});
  const raw=JSON.parse(fs.readFileSync(f.jsonPath));Object.values(raw.feeds).flat().filter(p=>p.url===a.url).forEach(p=>{p.isBroken=true;});fs.writeFileSync(f.jsonPath,JSON.stringify(raw));
  read=await observeCuration(f);
  assert.equal((await f.request('PATCH',curationBody(read,{rating:null,loved:false}),curationPath)).status,200);
  assert.equal(f.state.unratedPlaybackWeight,6);assert.equal(f.collections.A[0].isBroken,true);assert.equal(f.collections.A[0].rating,null);
  assert.equal(f.collections.B.length,1);assert.equal(f.collections.B[0].loved,false);
}));
test('curation allowlist rejects coercion, missing preconditions, capability downgrade and unknown fields', () => withHttp(async f => {
  const read=await observeCuration(f), valid=curationBody(read,{rating:5});
  for (const patch of [{rating:'5'},{rating:0},{rating:11},{rating:1.5},{loved:1},{loved:null},{comment:'no'},{isBroken:true},{isBroken:'false'},{rating:5,title:'no'},{}]) {
    assert.equal((await f.request('PATCH',{...valid,patch},curationPath)).status,400);
  }
  assert.equal((await f.request('PATCH',{...valid,patch:{isBroken:false}},curationPath)).status,400,'recovery requires its generation');
  assert.equal((await f.request('PATCH',{...valid,capability:'old'},curationPath)).status,400);
  assert.equal((await f.request('PATCH',{...valid,comment:'no'},curationPath)).status,400);
  const missing={...valid};delete missing.expected;
  assert.equal((await f.request('PATCH',missing,curationPath)).status,428);
  assert.equal(f.collections.A[0].rating,7);
}));
test('curation external, mixed, proxy, deleted and divergent saved/runtime rows stay explicitly read-only', () => withHttp(async f => {
  for (const url of [g.url,'unknown']) {
    const read=await f.request('GET',{url},curationPath);assert.equal(read.body.editable,false);assert.ok(read.body.reason);
    assert.equal((await f.request('PATCH',{...curationBody(read,{rating:5}),url},curationPath)).status,409);
  }
  f.googleRows.push({...a});let read=await observeCuration(f);assert.equal(read.body.editable,false);assert.match(read.body.reason,/Mixed/);
  f.googleRows.pop();f.collections.A[0].rating=2;read=await observeCuration(f);assert.equal(read.body.editable,false);assert.match(read.body.reason,/differ/);
  assert.equal((await f.request('PATCH',curationBody(read,{rating:5}),curationPath)).status,409);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,7);
}));
test('curation detects old generic writer changes, preserves unknown untouched fields, and supports explicit reconciliation', () => withHttp(async f => {
  delete f.collections.B;const initial=JSON.parse(fs.readFileSync(f.jsonPath));delete initial.feeds.B;fs.writeFileSync(f.jsonPath,JSON.stringify(initial));
  let first=await observeCuration(f);
  assert.equal((await f.request('PATCH',{url:a.url,rating:4},'/api/photos')).status,200);
  assert.equal((await f.request('PATCH',curationBody(first,{loved:true}),curationPath)).status,409);
  const next=await observeCuration(f);assert.equal((await f.request('PATCH',curationBody(next,{loved:true}),curationPath)).status,200);
  assert.equal(f.collections.A[0].rating,4);
  const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds.A[0].rating='legacy';f.collections.A[0].rating='legacy';
  fs.writeFileSync(f.jsonPath,JSON.stringify(disk));first=await observeCuration(f);
  assert.equal(first.body.occurrences[0].scoreState,'unknown');
  assert.equal((await f.request('PATCH',curationBody(first,{loved:false}),curationPath)).status,200);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,'legacy');
}, {persistRatings:true}));
test('curation unavailable writer/read failures never acknowledge a save or leak a file path', () => withHttp(async f => {
  const read=await observeCuration(f);
  assert.equal((await f.request('PATCH',curationBody(read,{rating:5}),curationPath)).status,500);
  fs.writeFileSync(f.jsonPath,'{');const error=await observeCuration(f);
  assert.equal(error.status,500);assert.ok(!JSON.stringify(error.body).includes(f.jsonPath));assert.equal(f.collections.A[0].rating,7);
}, {missingCurationWriter:true}));

const curationStaleOracle=async f=>{
  const first=await observeCuration(f),other=await observeCuration(f);
  assert.equal((await f.request('PATCH',curationBody(first,{rating:8}),curationPath)).status,200);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,8,'A response echo must not pass durability');
  assert.equal((await f.request('PATCH',curationBody(other,{rating:2}),curationPath)).status,409,'Stale writes must be rejected');
};
test('disabled CAS and disabled writer fail the actual curation HTTP/disk oracles',async()=>{
  await assert.rejects(withHttp(curationStaleOracle,{curationCommit:(options,payload)=>{
    const {current}=readPhotoCuration({...options,url:payload.url});return commitPhotoCuration(options,{...payload,expected:current.expected});
  }}),assert.AssertionError);
  await assert.rejects(withHttp(curationStaleOracle,{curationCommit:(options,payload)=>{
    const {projectPhotoCuration,patchCuratedRows}=require('../domain/photoCuration.js');
    const imagined=patchCuratedRows(options.collections,payload.url,payload.patch);
    return projectPhotoCuration({url:payload.url,collections:imagined,persisted:imagined});
  }}),assert.AssertionError);
});

test('strict curation keeps the established test-mode production write protection without a false acknowledgement',()=>withHttp(async f=>{
  const observed=await observeCuration(f),before=fs.readFileSync(f.jsonPath,'utf8'),mode=process.env.NODE_ENV;
  try {process.env.NODE_ENV='test';assert.throws(()=>commitPhotoCuration(f.curationOptions(a.url),curationBody(observed,{rating:5})),/disabled in test mode/);}
  finally {if(mode===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=mode;}
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);assert.equal(f.collections.A[0].rating,7);
}));


const committedRenameOracle=async f=>{
  const observed=await observeCuration(f),body=curationBody(observed,{rating:8,loved:true});
  const originalRuntime=structuredClone(f.collections);f.failures.afterRename=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,500);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,8);
  assert.deepEqual(f.collections,originalRuntime);assert.deepEqual(f.events,[]);
  assert.equal((await observeCuration(f)).body.editable,false,'GET alone cannot authorize reconciliation');
  const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.privatePhotoComments={version:1,entries:{'url:fixture':'Private concurrent note'}};disk.settings={latest:true};
  fs.writeFileSync(f.jsonPath,JSON.stringify(disk));
  const bytes=fs.readFileSync(f.jsonPath,'utf8'),renames=f.failures.renames;f.failures.write=true;
  const retry=await f.request('PATCH',body,curationPath);
  assert.equal(retry.status,200,'the original identical request must recover after an actual committed rename');
  assert.equal(retry.body.editable,true);assert.deepEqual(retry.body.occurrences.map(p=>[p.savedScore,p.membership]),[[8,'true'],[8,'true']]);
  assert.ok(Object.values(f.collections).flat().every(p=>p.rating===8&&p.loved===true));
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes,'recovery must not rewrite even unrelated latest metadata/comments');assert.equal(f.failures.renames,renames);
  assert.equal((await f.request('PATCH',body,curationPath)).status,200,'post-memory identical retry remains safe');
};
test('actual rename-success then throw recovers only by original identical request without disk rewrite',()=>withHttp(committedRenameOracle));

test('unconfirmed curation without refresh locks the original draft through an actual rename and retry',()=>withHttp(async f=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {updateCurationEntries:step}=await import('data:text/javascript,'+encodeURIComponent(source));
  const observed=await observeCuration(f),read=Symbol(),save=Symbol();
  let session=step([],{url:a.url,type:'read',request:read});
  session=step(session,{url:a.url,type:'loaded',request:read,result:observed.body});
  session=step(session,{url:a.url,type:'edit',field:'rating',value:'8'});
  const body=curationBody(observed,session[0].draft),before=structuredClone(f.collections);
  session=step(session,{url:a.url,type:'saving',request:save});f.failures.afterRename=true;
  const failed=await f.request('PATCH',body,curationPath);assert.equal(failed.status,500);
  session=step(session,{url:a.url,type:'save-error',request:save,error:'Unconfirmed'});
  assert.equal(session[0].uncertain,true);assert.deepEqual(f.collections,before);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].rating,8);
  assert.equal(step(session,{url:a.url,type:'edit',field:'rating',value:'3'}),session);
  const original=structuredClone({draft:session[0].draft,expected:session[0].saved.expected});
  const retry=Symbol();session=step(session,{url:a.url,type:'saving',request:retry});
  assert.deepEqual({draft:session[0].draft,expected:session[0].saved.expected},original);
  f.failures.write=true;const bytes=fs.readFileSync(f.jsonPath,'utf8');
  const confirmed=await f.request('PATCH',curationBody({body:session[0].saved},session[0].draft),curationPath);
  assert.equal(confirmed.status,200);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes);
  session=step(session,{url:a.url,type:'saved',request:retry,result:confirmed.body});
  assert.equal(session[0].uncertain,false);assert.deepEqual(session[0].draft,{});
  assert.ok(Object.values(f.collections).flat().every(row=>row.rating===8));
}));

test('unconfirmed curation reload requires deliberate reconciliation before changing the draft',()=>withHttp(async f=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {updateCurationEntries:step}=await import('data:text/javascript,'+encodeURIComponent(source));
  const observed=await observeCuration(f),read=Symbol(),save=Symbol();
  let session=step([],{url:a.url,type:'read',request:read});
  session=step(session,{url:a.url,type:'loaded',request:read,result:observed.body});
  session=step(session,{url:a.url,type:'edit',field:'loved',value:'true'});
  session=step(session,{url:a.url,type:'saving',request:save});
  f.failures.write=true;assert.equal((await f.request('PATCH',curationBody(observed,session[0].draft),curationPath)).status,500);
  session=step(session,{url:a.url,type:'save-error',request:save});
  const refresh=Symbol();session=step(session,{url:a.url,type:'read',request:refresh});
  f.googleRows.push({...a});const latest=await observeCuration(f);
  session=step(session,{url:a.url,type:'loaded',request:refresh,result:latest.body});
  assert.equal(session[0].saved,observed.body);assert.equal(session[0].latest.editable,false);
  assert.equal(step(session,{url:a.url,type:'edit',field:'loved',value:'false'}),session);
  assert.equal(step(session,{url:a.url,type:'reconcile',keep:true}),session);
  const retry=Symbol();session=step(session,{url:a.url,type:'saving',request:retry});
  const conflict=await f.request('PATCH',curationBody({body:session[0].saved},session[0].draft),curationPath);
  assert.equal(conflict.status,409);assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).feeds.A[0].loved,undefined);
  session=step(session,{url:a.url,type:'conflict',request:retry,result:conflict.body.latest});
  session=step(session,{url:a.url,type:'reconcile',keep:false});
  assert.equal(session[0].saved.editable,false);assert.deepEqual(session[0].draft,{});
}));

const recoveryRejectionOracle=async(f,mutate)=>{
  // Give the owner a real positional witness, independent of saved curation values.
  f.collections.A.push({url:'other',rating:6,loved:false});
  const initial=JSON.parse(fs.readFileSync(f.jsonPath));initial.feeds=f.collections;fs.writeFileSync(f.jsonPath,JSON.stringify(initial));
  const observed=await observeCuration(f),body=curationBody(observed,{rating:8});f.failures.afterRename=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,500);
  await mutate(f,body);
  const bytes=fs.readFileSync(f.jsonPath,'utf8'),memory=JSON.stringify(f.collections);f.failures.write=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,409,'unrelated divergence is not an uncertain-commit recovery');
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes);assert.equal(JSON.stringify(f.collections),memory);
};
const recoveryMutations={
  'runtime no longer original':f=>{f.collections.A[0].rating=2;},
  'untouched saved field changed':f=>{const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds.A[0].loved=true;fs.writeFileSync(f.jsonPath,JSON.stringify(disk));},
  'only one occurrence committed':f=>{const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds.B[0].rating=7;fs.writeFileSync(f.jsonPath,JSON.stringify(disk));},
  'disk occurrence reordered':f=>{const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds.A.reverse();fs.writeFileSync(f.jsonPath,JSON.stringify(disk));},
  'runtime occurrence reordered':f=>{f.collections.A.reverse();},
  'both owners reordered since read':f=>{f.collections.A.reverse();const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds.A.reverse();fs.writeFileSync(f.jsonPath,JSON.stringify(disk));},
  'owner renamed':f=>{const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds.Renamed=disk.feeds.B;delete disk.feeds.B;fs.writeFileSync(f.jsonPath,JSON.stringify(disk));},
  'external owner added':f=>{f.googleRows.push({...a});},
  'deleted disk owner':f=>{const disk=JSON.parse(fs.readFileSync(f.jsonPath));delete disk.feeds.B;fs.writeFileSync(f.jsonPath,JSON.stringify(disk));},
  'new GET precondition is not original':async(f,body)=>{body.expected=(await observeCuration(f)).body.expected;},
  'different requested patch':(_f,body)=>{body.patch.rating=9;}
};
for(const [name,mutate] of Object.entries(recoveryMutations))test('committed-rename recovery refuses '+name,()=>withHttp(f=>recoveryRejectionOracle(f,mutate)));

test('post-rename rating1 recovery applies existing playback plan, not broken/default mutations',()=>withHttp(async f=>{
  f.collections.A.push({url:'next',rating:9});const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds=f.collections;fs.writeFileSync(f.jsonPath,JSON.stringify(disk));
  f.state.unratedPlaybackWeight=6;const observed=await observeCuration(f),body=curationBody(observed,{rating:1});f.failures.afterRename=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,500);assert.equal(f.state.activePhoto.url,a.url);
  f.failures.write=true;assert.equal((await f.request('PATCH',body,curationPath)).status,200);
  assert.notEqual(f.state.activePhoto?.url,a.url);assert.ok(f.state.photosList.every(p=>p.url!==a.url));
  assert.equal(f.collections.A[0].isBroken,undefined);assert.equal(f.state.unratedPlaybackWeight,6);
}));

test('actual-file recovery oracles catch disabled recovery and missing original-runtime CAS',async()=>{
  const codecFile=require.resolve('../config/collectionsCodec.js'),domainFile=require.resolve('../domain/photoCuration.js');
  const native=createRequire(codecFile),actual=native('../domain/photoCuration.js');
  const loadCommit=domain=>{const module={exports:{}};compileFunction(fs.readFileSync(codecFile,'utf8'),['module','require'],{filename:codecFile})(module,name=>name==='../domain/photoCuration.js'?domain:native(name));return module.exports.commitPhotoCuration;};
  await assert.rejects(withHttp(committedRenameOracle,{curationCommit:loadCommit({...actual,confirmCommittedPhotoCuration:()=>null})}),assert.AssertionError);
  const source=fs.readFileSync(domainFile,'utf8'),unsafe=source.replace('original.expected.revision === expected.revision','true');assert.notEqual(unsafe,source);
  const module={exports:{}};compileFunction(unsafe,['module','require'],{filename:domainFile})(module,createRequire(domainFile));
  await assert.rejects(withHttp(f=>recoveryRejectionOracle(f,recoveryMutations['runtime no longer original']),{curationCommit:loadCommit(module.exports)}),assert.AssertionError);
});

for(const patch of [{rating:null},{loved:false},{loved:true}])test('committed-rename partial patch retains untouched fields '+JSON.stringify(patch),()=>withHttp(async f=>{
  if(patch.loved===true){Object.values(f.collections).flat().forEach(row=>{row.rating='legacy';});const disk=JSON.parse(fs.readFileSync(f.jsonPath));disk.feeds=f.collections;fs.writeFileSync(f.jsonPath,JSON.stringify(disk));}
  const observed=await observeCuration(f),body=curationBody(observed,patch);f.failures.afterRename=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,500);const bytes=fs.readFileSync(f.jsonPath,'utf8');f.failures.write=true;
  assert.equal((await f.request('PATCH',body,curationPath)).status,200);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes);
  if(patch.loved===true)assert.equal(f.collections.A[0].rating,'legacy');
  else if(Object.hasOwn(patch,'loved'))assert.equal(f.collections.A[0].rating,7);
  else assert.equal(f.collections.A[0].loved,undefined);
}));


test('curation actual no-store HTTP classifies external-only legacy capability without weakening strict writes',()=>withHttp(async f=>{
  const local=await observeCuration(f);
  assert.equal(local.body.legacyEditable,false);
  const external=await f.request('GET',{url:g.url},curationPath);
  assert.equal(external.cache,'no-store');assert.equal(external.body.editable,false);assert.equal(external.body.legacyEditable,true);
  const raw=fs.readFileSync(f.jsonPath,'utf8');
  const refused=await f.request('PATCH',{url:g.url,capability:'curated-fields-v1',expected:external.body.expected,patch:{rating:9}},curationPath);
  assert.equal(refused.status,409);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),raw);
  f.googleRows.push({...a});
  const mixed=await observeCuration(f);assert.equal(mixed.body.editable,false);assert.equal(mixed.body.legacyEditable,false);
  f.googleRows.pop();f.collections.A[0].rating=3;
  const diverged=await observeCuration(f);assert.equal(diverged.body.editable,false);assert.equal(diverged.body.legacyEditable,false);
  assert.equal((await f.request('GET',{url:'unknown'},curationPath)).body.legacyEditable,false);
}));


test('Google transport views omit private upstream fields without mutating the cache', () => withHttp(async f => {
  const google = f.googleRows[0];
  Object.assign(google,{googleBaseUrl:'SYNTHETIC_BASE_SENTINEL',googlePickerSessionId:'SYNTHETIC_SESSION_SENTINEL',googleBaseUrlFetchedAt:123,
    baseUrl:'SYNTHETIC_FLAT_SENTINEL',mediaFile:{baseUrl:'SYNTHETIC_NESTED_SENTINEL',mimeType:'image/jpeg'},customMetadata:'kept'});
  f.state.currentCategory='Google Photos';f.state.photosList=[structuredClone(google)];f.state.activePhoto=structuredClone(google);
  f.state.currentFrame={primary:structuredClone(google),secondary:null};
  f.state.library={collections:{},externalCollections:{'Google Photos':[structuredClone(google)]},photosList:[structuredClone(google)]};
  const original=structuredClone(google);
  for(const route of ['/api/state','/api/config','/api/photos','/api/pools/Google%20Photos/photos']) {
    const response=await fetch(f.origin+route);assert.equal(response.status,200,route);
    const text=await response.text();
    assert.ok(!text.includes('SYNTHETIC_BASE_SENTINEL'),route);
    assert.ok(!text.includes('SYNTHETIC_SESSION_SENTINEL'),route);
    assert.ok(!text.includes('SYNTHETIC_FLAT_SENTINEL'),route);
    assert.ok(!text.includes('SYNTHETIC_NESTED_SENTINEL'),route);
    assert.ok(!text.includes('googleBaseUrlFetchedAt'),route);
    assert.ok(text.includes(google.url),route);
    assert.ok(text.includes('customMetadata'),route);
  }
  f.state.activePhoto=null;
  const preview=await fetch(f.origin+'/api/photos/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:google.url})});
  assert.equal(preview.status,200);const previewText=await preview.text();
  assert.ok(!previewText.includes('SYNTHETIC_BASE_SENTINEL'));assert.ok(!previewText.includes('SYNTHETIC_SESSION_SENTINEL'));
  assert.ok(!previewText.includes('SYNTHETIC_FLAT_SENTINEL'));assert.ok(!previewText.includes('SYNTHETIC_NESTED_SENTINEL'));assert.ok(previewText.includes(google.url));
  assert.deepEqual(google,original,'public projection must not mutate private cache rows');
}, {googleRows:[normalizeCachedMediaItem(g)]}));


test('initial socket omits private Google fields and has no secondary-photo mutation', async () => {
  const socketsPath=path.join(__dirname,'../sockets.js'), sockets={exports:{}}, nativeRequire=createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath,'utf8'),['module','require','console'],{filename:socketsPath})(sockets,
    name => ['./services/googlePhotos.js','./services/system.js'].includes(name)
      ? {} : nativeRequire(name), {log(){},warn(){},error(){}});
  const configureSockets=sockets.exports, handlers=new Map(), sent=[], broadcast=[];
  const photo={url:'/api/google-photos/media/synthetic',category:'A',orientation:'portrait',googleBaseUrl:'SOCKET_BASE_SENTINEL',googlePickerSessionId:'SOCKET_SESSION_SENTINEL',googleBaseUrlFetchedAt:123};
  const secondary={...photo,url:'/api/google-photos/media/synthetic-secondary'};
  const collections={A:[photo,secondary]};
  const state={currentCategory:'A',splitPortrait:true,photosList:[photo,secondary],activePhoto:photo,activeSecondPhoto:secondary};
  require('../domain/snapshot.js').syncLegacySnapshot(state,collections,{externalCollections:{'Google Photos':[photo,secondary]}});
  const before=structuredClone(state.currentFrame.secondary);
  let connect;const io={on:(_event,fn)=>{connect=fn;},emit:(...args)=>broadcast.push(args)};
  const statePublisher=require('../statePublisher.js').createStatePublisher({io,readSnapshot:()=>require('../domain/snapshot.js').publicSnapshot(state)});
  configureSockets({io,state,collections,statePublisher,broadcastStateSync:()=>broadcast.push(['state-sync']),
    dispatchCommand:async()=>{},getLocalIpAddresses:()=>[],port:0});
  connect({id:'synthetic',on:(name,fn)=>handlers.set(name,fn),emit:(...args)=>sent.push(args)});
  const initial=sent.find(([name])=>name==='state-sync')[1];
  assert.ok(!JSON.stringify(initial).includes('SOCKET_BASE_SENTINEL'));
  assert.ok(!JSON.stringify(initial).includes('SOCKET_SESSION_SENTINEL'));
  assert.equal(initial.currentFrame.secondary.url,secondary.url);
  assert.equal(Object.hasOwn(initial,'activeSecondPhoto'),false);
  assert.deepEqual(state.currentFrame.secondary,before);
  assert.equal(state.photosList[0].googleBaseUrl,'SOCKET_BASE_SENTINEL');
  assert.equal(handlers.has('set-active-second-photo'),false,'obsolete socket cannot overwrite secondary state');
  assert.equal(broadcast.some(([name])=>name==='second-photo-update'),false);
  assert.equal(broadcast.some(([name])=>name==='state-sync'),false,'connect does not broadcast to other sockets');
});


test('obsolete broken socket cannot alter photo, while deliberate REST flag still persists', () => withHttp(async f => {
  const socketsPath=path.join(__dirname,'../sockets.js'), sockets={exports:{}}, nativeRequire=createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath,'utf8'),['module','require','console'],{filename:socketsPath})(sockets,
    name => ['./services/googlePhotos.js','./services/system.js'].includes(name)
      ? {} : nativeRequire(name), {log(){},warn(){},error(){}});
  const {Server}=require('socket.io'), {io:connectClient}=socketClient();
  const server=http.createServer(), io=new Server(server,{transports:['websocket']}), broadcasts=[];
  const emit=io.emit.bind(io);io.emit=(event,...args)=>{broadcasts.push(event);return emit(event,...args);};
  const statePublisher=require('../statePublisher.js').createStatePublisher({io,readSnapshot:()=>require('../domain/snapshot.js').publicSnapshot(f.state)});
  sockets.exports({io,state:f.state,collections:f.collections,statePublisher,dispatchCommand:f.dispatcher.dispatchCommand,
    broadcastStateSync:f.dispatcher.broadcastStateSync,getLocalIpAddresses:()=>[],port:0});
  // The barrier establishes packet order, not completion of arbitrary async work.
  let serverSocket;
  io.on('connection',socket=>{serverSocket=socket;socket.on('fixture-barrier',ack=>setImmediate(ack));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const client=connectClient(`http://127.0.0.1:${server.address().port}`,{autoConnect:false,transports:['websocket'],reconnection:false});
  try {
    const connected=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('socket fixture timed out')),5000);
      client.once('state-sync',()=>{clearTimeout(timer);resolve();});});
    client.connect();await connected;
    assert.equal(serverSocket.listeners('mark-photo-broken').length,0,'the real socket registers no legacy handler');
    assert.equal(serverSocket.listenersAny().length,0,'no wildcard handler can receive the legacy event');
    const disk=fs.readFileSync(f.jsonPath), before=structuredClone({state:f.state,collections:f.collections});
    const events=f.events.length, received=[];
    client.onAny(event=>received.push(event));
    client.emit('mark-photo-broken',{url:a.url});
    await new Promise((resolve,reject)=>client.timeout(5000).emit('fixture-barrier',error=>error?reject(error):resolve()));
    assert.deepEqual({state:f.state,collections:f.collections},before,'old socket must not alter in-memory state');
    assert.deepEqual(fs.readFileSync(f.jsonPath),disk,'old socket must not alter saved photos');
    assert.equal(f.events.length,events,'old socket must not dispatch changes');
    assert.deepEqual(broadcasts,[],'the real socket server must not broadcast changes');
    assert.equal(received.filter(event=>event==='photo-update'||event==='state-sync').length,0);
    const response=await f.request('PATCH',{url:a.url,isBroken:true},'/api/photos');
    assert.equal(response.status,200);
    assert.deepEqual(response.body.photo,{url:a.url,isBroken:true});
    assert.equal(f.collections.A[0].isBroken,true);
    assert.equal(f.collections.A[0].rating,7);
    const saved=JSON.parse(fs.readFileSync(f.jsonPath,'utf8')).feeds.A[0];
    assert.equal(saved.isBroken,true);assert.equal(saved.rating,7);
  } finally {client.disconnect();await new Promise(resolve=>io.close(resolve));}
}, {uniqueInitial:true,persistRatings:true}));


test('actual socket transport redacts connect, broadcast and photo-update while retaining server rows', async () => {
  const socketsPath=path.join(__dirname,'../sockets.js'), sockets={exports:{}}, nativeRequire=createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath,'utf8'),['module','require','console'],{filename:socketsPath})(sockets,
    name => ['./services/googlePhotos.js','./services/system.js'].includes(name)
      ? {} : nativeRequire(name), {log(){},warn(){},error(){}});
  const {Server}=require('socket.io'), {io:connectClient}=socketClient();
  const bad={url:'socket-bad',title:'Bad',rating:8},next={url:'socket-next',source:'google_photos',title:'Next',rating:8,googleBaseUrl:'SOCKET_REAL_BASE',googlePickerSessionId:'SOCKET_REAL_SESSION',googleBaseUrlFetchedAt:123,baseUrl:'SOCKET_FLAT',mediaFile:{baseUrl:'SOCKET_NESTED',mimeType:'image/jpeg'}};
  const collections={A:[bad,next]},state={currentCategory:'A',photosList:[bad,next],activePhoto:bad,widgets:{},searchKeywords:{A:['x']},feedConfigs:{},poolPolicies:{},excludedKeywords:[],manualLocation:{},visionConfig:{apiKey:'SOCKET_VISION_SECRET',fallbackApiKey:'SOCKET_FALLBACK_SECRET'},library:{externalCollections:{Google:[next]}}};
  const server=http.createServer(),io=new Server(server,{transports:['websocket']});
  const statePublisher=require('../statePublisher.js').createStatePublisher({io,readSnapshot:()=>require('../domain/snapshot.js').publicSnapshot(state)});
  const dispatcher=createDomainDispatcher({state,collections,io,publishSnapshot:statePublisher.broadcast,getRuntimeContext:()=>({externalCollections:{Google:[next]}}),persistCollections(){},persistEnvVars(){}});
  dispatcher.refreshSnapshot();
  assert.equal(state.library.externalCollections.Google[0].googleBaseUrl,'SOCKET_REAL_BASE');
  sockets.exports({io,state,collections,statePublisher,dispatchCommand:dispatcher.dispatchCommand,broadcastStateSync:dispatcher.broadcastStateSync,getLocalIpAddresses:()=>[],port:0});
  const received=socket=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('socket fixture timed out')),5000);socket.once('state-sync',value=>{clearTimeout(timer);resolve(value);});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const client=connectClient(`http://127.0.0.1:${server.address().port}`,{autoConnect:false,transports:['websocket'],reconnection:false});
  try {
    let nextState=received(client);client.connect();let value=await nextState;
    assert.equal(value.currentFrame.primary.url,'socket-bad');
    assert.equal(Object.hasOwn(value,'activePhoto'),false);
    assert.ok(!JSON.stringify(value).includes('SOCKET_REAL_BASE'));assert.ok(!JSON.stringify(value).includes('SOCKET_REAL_SESSION'));assert.ok(!JSON.stringify(value).includes('SOCKET_FALLBACK_SECRET'));
    assert.ok(!JSON.stringify(value).includes('SOCKET_FLAT'));assert.ok(!JSON.stringify(value).includes('SOCKET_NESTED'));
    nextState=received(client);dispatcher.broadcastStateSync();value=await nextState;
    assert.ok(!JSON.stringify(value).includes('SOCKET_REAL_BASE'));assert.ok(!JSON.stringify(value).includes('SOCKET_FALLBACK_SECRET'));
    assert.equal(value.photoListUnchanged,true);assert.equal(Object.hasOwn(value,'photosList'),false);
    assert.equal(Object.hasOwn(value,'library'),false);
    nextState=received(client);client.emit('request-state-sync',1);value=await nextState;
    assert.ok(value.photosList.some(row=>row.url==='socket-next'));
    assert.ok(!JSON.stringify(value).includes('SOCKET_REAL_BASE'));assert.ok(!JSON.stringify(value).includes('SOCKET_FALLBACK_SECRET'));
    const initialRevision = value.slideshowRevision;
    assert.equal(typeof initialRevision, 'string');
    const photo=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('photo update timed out')),5000);client.once('photo-update',value=>{clearTimeout(timer);resolve(value);});});
    nextState = received(client);
    await dispatcher.dispatchCommand({type:'mark-photo-broken',payload:{url:'socket-bad'}});value=await photo;
    const changedState = await nextState;
    assert.equal(changedState.currentFrame.primary.url, 'socket-next');
    assert.equal(Object.hasOwn(changedState,'library'),false);
    for (const secret of ['SOCKET_REAL_BASE','SOCKET_REAL_SESSION','SOCKET_FALLBACK_SECRET','SOCKET_FLAT','SOCKET_NESTED']) {
      assert.ok(!JSON.stringify(changedState).includes(secret),'changed frame and state must remain private');
    }
    assert.equal(state.library.externalCollections.Google[0].googleBaseUrl,'SOCKET_REAL_BASE');
    assert.notEqual(changedState.slideshowRevision, initialRevision);
    assert.equal(changedState.slideshowRevision, state.slideshowRevision);
    assert.equal(value.url,'socket-next');assert.ok(!JSON.stringify(value).includes('SOCKET_REAL_BASE'));
    assert.ok(!JSON.stringify(value).includes('SOCKET_FLAT'));assert.ok(!JSON.stringify(value).includes('SOCKET_NESTED'));assert.equal(value.mediaFile.mimeType,'image/jpeg');
    assert.equal(collections.A[1].googleBaseUrl,'SOCKET_REAL_BASE');
    assert.equal(collections.A[1].mediaFile.baseUrl,'SOCKET_NESTED');
  } finally {client.disconnect();await new Promise(resolve=>io.close(resolve));}
});


test('Vision secrets stay private and unguarded model updates preserve keys', () => withHttp(async f => {
  const primary='SYNTHETIC_VISION_PRIMARY',fallback='SYNTHETIC_VISION_FALLBACK';
  f.state.visionConfig={apiUrl:'https://vision.example.test',apiKey:primary,model:'m',fallbackUrl:'https://fallback.example.test',fallbackApiKey:fallback,fallbackModel:'f'};
  const saved=JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));saved.visionConfig={...f.state.visionConfig};fs.writeFileSync(f.jsonPath,JSON.stringify(saved));
  f.dispatcher.refreshSnapshot();
  for(const route of ['/api/state','/api/config']) {
    const response=await fetch(f.origin+route);const body=await response.text();
    assert.ok(!body.includes(primary),route);assert.ok(!body.includes(fallback),route);
  }
  f.events.length=0;f.dispatcher.broadcastStateSync();
  assert.ok(!JSON.stringify(f.events).includes(primary));assert.ok(!JSON.stringify(f.events).includes(fallback));
  let result=await f.request('PATCH',{visionConfig:{model:'updated'}},'/api/state');
  assert.equal(result.status,200);assert.ok(!JSON.stringify(result.body).includes(fallback));
  assert.equal(f.state.visionConfig.apiKey,primary);assert.equal(f.state.visionConfig.fallbackApiKey,fallback);assert.equal(f.state.visionConfig.model,'m');
  assert.equal(result.body.visionConfig.hasApiKey,true);assert.equal(result.body.visionConfig.hasFallbackApiKey,true);assert.equal(result.body.visionConfig.secretUpdateMode,'local-only');
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath,'utf8')).visionConfig.fallbackApiKey,fallback);
  result=await f.request('PATCH',{visionConfig:{apiKey:''}},'/api/state');assert.equal(result.status,500);assert.equal(f.state.visionConfig.apiKey,primary);
  result=await f.request('PATCH',{visionConfig:{fallbackApiKey:'SYNTHETIC_REPLACEMENT'}},'/api/state');assert.equal(result.status,500);
  assert.ok(!JSON.stringify(result.body).includes('SYNTHETIC_REPLACEMENT'));assert.equal(f.state.visionConfig.fallbackApiKey,fallback);
}, {persistRatings:true}));

// A delayed automatic tick must not override a different current selection.
test('smart timer rejects stale photo or feed without dispatch', () => withHttp(async f => {
  const url = '/api/photos/next-smart';
  assert.equal((await f.request('POST', {}, url)).status, 400);
  assert.equal((await f.request('POST', {expectedRevision: 'stale'}, url)).status, 409);
  assert.equal((await f.request('POST', {expectedRevision: 'stale-again'}, url)).status, 409);
  assert.equal(f.state.activePhoto.url, a.url);
  assert.deepEqual(f.events.map(([event]) => event), ['state-sync', 'state-sync']);
  f.collections.A.push({url: 'https://images.example.test/b.jpg'});
  f.state.photosList = structuredClone(f.collections.A);
  const fresh = await f.request('POST', {expectedRevision: f.state.slideshowRevision}, url);
  assert.equal(fresh.status, 200);
  assert.equal(f.state.activePhoto.url, 'https://images.example.test/b.jpg');
}));

// A delayed timer must not survive an A→B→A selection change.
test('smart timer rejects a delayed tick after selection ABA', () => withHttp(async f => {
  const observed = {expectedRevision: f.state.slideshowRevision};
  const b = {url: 'https://images.example.test/b.jpg'};
  f.collections.A.push(b);
  f.state.photosList = structuredClone(f.collections.A);
  assert.equal((await f.request('POST', {}, '/api/photos/next')).status, 200);
  assert.equal(f.state.activePhoto.url, b.url);
  assert.equal((await f.request('POST', {}, '/api/photos/prev')).status, 200);
  assert.equal(f.state.activePhoto.url, a.url);
  const result = await f.request('POST', observed, '/api/photos/next-smart');
  assert.equal(result.status, 409);
  assert.equal(f.state.activePhoto.url, a.url);
}));

// No-op ticks consume their revision but publish a replacement for the next interval.
test('smart timer consumes and publishes a revision even when no advance occurs', () => withHttp(async f => {
  const observed = {expectedRevision: f.state.slideshowRevision};
  assert.equal((await f.request('POST', observed, '/api/photos/next-smart')).status, 200);
  assert.notEqual(f.state.slideshowRevision, observed.expectedRevision);
  assert.ok(f.events.some(([event, payload]) => event === 'state-sync' && payload?.slideshowRevision === f.state.slideshowRevision));
  assert.equal((await f.request('POST', observed, '/api/photos/next-smart')).status, 409);
  assert.equal((await f.request('POST', {expectedRevision: f.state.slideshowRevision}, '/api/photos/next-smart')).status, 200);
}));

// Even a same-photo tick must not be applied twice.
test('smart timer rejects overlapping no-op ticks', () => withHttp(async f => {
  const observed = {expectedRevision: f.state.slideshowRevision};
  const responses = await Promise.all([
    f.request('POST', observed, '/api/photos/next-smart'),
    f.request('POST', observed, '/api/photos/next-smart')
  ]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.ok(f.events.some(([event, payload]) => event === 'state-sync' && payload?.slideshowRevision === f.state.slideshowRevision));
}));

// Concurrent ticks from the same revision cannot both change the selection.
test('smart timer rejects overlapping ticks after a selection change', () => withHttp(async f => {
  f.collections.A.push({url: 'https://images.example.test/b.jpg'});
  f.state.photosList = structuredClone(f.collections.A);
  const observed = {expectedRevision: f.state.slideshowRevision};
  const responses = await Promise.all([
    f.request('POST', observed, '/api/photos/next-smart'),
    f.request('POST', observed, '/api/photos/next-smart')
  ]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal(f.state.activePhoto.url, 'https://images.example.test/b.jpg');
}));

// Feed switches must invalidate the timer even when both feeds contain the same URL.
test('smart timer rejects a delayed tick after same-photo feed ABA', () => withHttp(async f => {
  const observed = {expectedRevision: f.state.slideshowRevision};
  await f.dispatcher.dispatchCommand({type: 'select-categories', payload: {categories: ['B']}});
  assert.equal(f.state.currentCategory, 'B');
  assert.equal(f.state.activePhoto.url, a.url);
  await f.dispatcher.dispatchCommand({type: 'select-categories', payload: {categories: ['A']}});
  assert.equal(f.state.currentCategory, 'A');
  assert.equal(f.state.activePhoto.url, a.url);
  assert.equal((await f.request('POST', observed, '/api/photos/next-smart')).status, 409);
}));

// A request delayed beyond a server-observed disconnect must not advance playback.
test('smart timer rejects a disconnected socket generation', () => withHttp(async f => {
  const observed = {expectedRevision: f.state.slideshowRevision};
  f.sockets.delete('timer-socket');
  assert.equal((await f.request('POST', observed, '/api/photos/next-smart')).status, 409);
  assert.equal(f.state.slideshowRevision, observed.expectedRevision);
  assert.equal(f.state.activePhoto.url, a.url);
}));

// Exercise the guard against actual Socket.IO connection lifecycle, not a simulated map.
test('smart timer fences a real server-observed socket disconnect', () => withHttp(async f => {
  const { Server } = require('socket.io');
  const { io: connectClient } = socketClient();
  const transport = http.createServer();
  const io = new Server(transport, { transports: ['websocket'] });
  await new Promise(resolve => transport.listen(0, '127.0.0.1', resolve));
  const client = connectClient(`http://127.0.0.1:${transport.address().port}`, { transports: ['websocket'], reconnection: false });
  try {
    await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
    f.io.sockets.sockets = io.sockets.sockets;
    const socketId = client.id;
    const revision = f.state.slideshowRevision;
    const serverSocket = io.sockets.sockets.get(socketId);
    const disconnected = new Promise(resolve => serverSocket.once('disconnect', resolve));
    client.disconnect();
    await disconnected;
    const stale = await f.request('POST', { expectedRevision: revision, socketId }, '/api/photos/next-smart');
    assert.equal(stale.status, 409);
    assert.equal(f.state.slideshowRevision, revision);
    assert.equal(f.state.activePhoto.url, a.url);
  } finally {
    client.disconnect();
    await new Promise(resolve => io.close(resolve));
  }
}));

// A failed revision broadcast must not silently strand an unchanged timer.
test('smart timer recovers after revision broadcast fails', () => withHttp(async f => {
  const observed = { expectedRevision: f.state.slideshowRevision };
  f.failures.emit = true;
  assert.equal((await f.request('POST', observed, '/api/photos/next-smart')).status, 500);
  f.failures.emit = false;
  assert.equal((await f.request('POST', observed, '/api/photos/next-smart')).status, 200);
}));

// A broadcast may reach a client before failing; its stale revision must resynchronize.
test('smart timer resynchronizes after a partially delivered failed broadcast', () => withHttp(async f => {
  const old = f.state.slideshowRevision;
  const original = f.io.emit;
  f.io.emit = (...args) => { original(...args); throw new Error('Injected partial delivery'); };
  assert.equal((await f.request('POST', {expectedRevision: old}, '/api/photos/next-smart')).status, 500);
  const delivered = f.events.find(([event, payload]) => event === 'state-sync' && payload.slideshowRevision !== old)[1].slideshowRevision;
  f.io.emit = original;
  assert.equal(f.state.slideshowRevision, old);
  assert.equal((await f.request('POST', {expectedRevision: delivered}, '/api/photos/next-smart')).status, 409);
  assert.equal(f.events.at(-1)[1].slideshowRevision, old);
  assert.equal((await f.request('POST', {expectedRevision: old}, '/api/photos/next-smart')).status, 200);
}));


test('current-photo crop refuses a changed or returned selection', () => withHttp(async f => {
  const url = '/api/photos', revision = f.state.slideshowRevision;
  const b = { url: 'https://images.example.test/b.jpg', title: 'Other photo' };
  f.collections.A.push(b);
  f.state.photosList = structuredClone(f.collections.A);
  const initial = fs.readFileSync(f.jsonPath, 'utf8');
  const edit = { url: a.url, cropPercent: 37, expectedSelection: { revision, side: 'primary' } };
  assert.equal(typeof revision, 'string');
  assert.equal((await f.request('POST', {}, '/api/photos/next')).status, 200);
  assert.equal(f.state.activePhoto.url, b.url);
  assert.notEqual(f.state.slideshowRevision, revision);
  let response = await f.request('PATCH', edit, url);
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'PHOTO_SELECTION_CHANGED');
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), initial);
  assert.equal((await f.request('POST', {}, '/api/photos/prev')).status, 200);
  assert.equal(f.state.activePhoto.url, a.url);
  assert.notEqual(f.state.slideshowRevision, revision);
  response = await f.request('PATCH', edit, url);
  assert.equal(response.status, 409, 'A to B to A does not revive the old observation');
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), initial);
  response = await f.request('PATCH', { ...edit, expectedSelection: { side: 'primary' } }, url);
  assert.equal(response.status, 400);
  response = await f.request('PATCH', { ...edit, expectedSelection: { revision: f.state.slideshowRevision, side: 'secondary' } }, url);
  assert.equal(response.status, 409, 'the target must still occupy the observed side');
  const current = { revision: f.state.slideshowRevision, side: 'primary' };
  response = await f.request('PATCH', { ...edit, rating: 3, expectedSelection: current }, url);
  assert.equal(response.status, 400, 'a guarded crop cannot partially execute a multi-command patch');
  assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), initial);
  response = await f.request('PATCH', { ...edit, expectedSelection: current }, url);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath, 'utf8')).feeds.A[0].cropPercent, 37);
  assert.equal((await f.request('PATCH', { url: a.url, cropPercent: 38 }, url)).status, 200, 'off-screen editing remains supported');
  const secondary = f.collections.B[0];
  f.state.activeSecondPhoto = secondary;
  f.state.currentFrame = { ...f.state.currentFrame, layout: 'split' };
  response = await f.request('PATCH', { url: secondary.url, cropPositionY: 61,
    expectedSelection: { revision: f.state.slideshowRevision, side: 'secondary' } }, url);
  assert.equal(response.status, 200, 'the observed secondary can be cropped');
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath, 'utf8')).feeds.B[0].cropPositionY, 61);
}, { persistRatings: true, uniqueInitial: true }));


test('current-photo curation refuses changed and returned selections', () => withHttp(async f => {
  const url = '/api/photos', revision = f.state.slideshowRevision;
  const b = { url: 'https://images.example.test/b.jpg', title: 'Other photo' };
  f.collections.A.push(b); f.state.photosList = structuredClone(f.collections.A);
  const fields = [['rating', 7], ['loved', true], ['preventPairing', true]];
  for (const [field, value] of fields) {
    const response = await f.request('PATCH', { url: a.url, [field]: value,
      expectedSelection: { revision, side: 'primary' } }, url);
    assert.equal(response.status, 200, `current ${field} edit`);
    assert.equal(JSON.parse(fs.readFileSync(f.jsonPath, 'utf8')).feeds.A[0][field], value);
  }
  assert.equal((await f.request('POST', {}, '/api/photos/next')).status, 200);
  assert.equal(f.state.activePhoto.url, b.url);
  const before = fs.readFileSync(f.jsonPath, 'utf8');
  for (const [field, value] of [['rating', 8], ['loved', false], ['preventPairing', false]]) {
    const response = await f.request('PATCH', { url: a.url, [field]: value,
      expectedSelection: { revision, side: 'primary' } }, url);
    assert.equal(response.status, 409, `stale ${field} edit`);
    assert.equal(response.body.code, 'PHOTO_SELECTION_CHANGED');
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), before);
  }
  assert.equal((await f.request('POST', {}, '/api/photos/prev')).status, 200);
  assert.equal(f.state.activePhoto.url, a.url);
  assert.equal((await f.request('PATCH', { url: a.url, rating: 8,
    expectedSelection: { revision, side: 'primary' } }, url)).status, 409, 'A→B→A cannot revive an old observation');
  assert.equal((await f.request('PATCH', { url: b.url, rating: 9 }, url)).status, 200,
    'off-screen curation remains supported');
  for (const [field, value] of [['rating', 6], ['loved', true], ['preventPairing', true]]) {
    const secondary = f.collections.B[0];
    f.state.activeSecondPhoto = secondary;
    f.state.currentFrame = { ...f.state.currentFrame, layout: 'split' };
    const observed = { revision: f.state.slideshowRevision, side: 'secondary' };
    const edit = { url: secondary.url, [field]: value, expectedSelection: observed };
    assert.equal((await f.request('PATCH', edit, url)).status, 200, 'current secondary ' + field);
    assert.equal(JSON.parse(fs.readFileSync(f.jsonPath, 'utf8')).feeds.B[0][field], value);
    const saved = fs.readFileSync(f.jsonPath, 'utf8');
    f.state.activeSecondPhoto = f.collections.A[0];
    f.state.currentFrame = { ...f.state.currentFrame, layout: 'split' };
    assert.equal((await f.request('PATCH', edit, url)).status, 409, 'changed secondary ' + field);
    assert.equal(fs.readFileSync(f.jsonPath, 'utf8'), saved);
  }
}, { persistRatings: true, uniqueInitial: true }));


test('guarded comment HTTP refuses change-and-change-back and rejects legacy writes', () => withHttp(async f => {
  const get=async()=> (await f.request('GET',{url:a.url})).body;
  const send=async(method,body)=>{
    const response=await fetch(f.origin+'/api/admin/photo-comment',{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  };
  const write=(observed,comment)=>send('PUT',{url:a.url,comment,expected:observed.comment,generation:observed.generation});
  let latest=await get();assert.equal((await write(latest,'A')).status,200);
  const stale=await get();latest=await get();assert.equal((await write(latest,'B')).status,200);
  latest=await get();assert.equal((await write(latest,'A')).status,200);
  const before=fs.readFileSync(f.jsonPath);
  const conflict=await write(stale,'Stale draft');assert.equal(conflict.status,409);
  assert.equal(conflict.body.latest.comment,'A');assert.match(conflict.body.latest.generation,/^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  assert.equal((await send('PATCH',{url:a.url,comment:'old client',expected:'A'})).status,409);
  assert.equal((await send('PUT',{url:a.url,comment:'missing guard',expected:'A'})).status,428);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  assert.equal((await write(stale,'A')).status,200,'identical uncertain retry does not write');
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
}));


test('REST refuses a comment save when unrelated managed JSON is unsafe',()=>withHttp(async f=>{
  const original=JSON.stringify({feeds:f.collections,privatePhotoComments:{version:1,entries:{}}});
  const unsafe=original.replace('"title":"Caption"','"title":"Caption","other":1e400');
  assert.notEqual(unsafe,original);
  fs.writeFileSync(f.jsonPath,unsafe);
  const result=await f.request('PUT',{url:a.url,comment:'Synthetic draft'});
  assert.equal(result.status,500);
  assert.ok(!result.body.success);
  assert.ok(!JSON.stringify(result.body).includes('Synthetic draft'));
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),unsafe);
  assert.equal(f.store.read(a).comment,'');
  assert.equal(f.saved.length,1,'the route does not replay the write');
  assert.deepEqual(f.events,[]);
}));


test('ambiguous private note is unavailable over HTTP without exposing values or rewriting', () => withHttp(async f => {
  const observed = (await f.request('GET',{url:a.url})).body;
  const original = JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));
  const url = JSON.stringify('url:' + a.url);
  const raw = '{"feeds":' + JSON.stringify(original.feeds) + ',"privatePhotoComments":{"version":1,"entries":{' +
    url + ':"FIRST_PRIVATE_SENTINEL",' + url + ':"LAST_PRIVATE_SENTINEL"}}}';
  fs.writeFileSync(f.jsonPath,raw);
  const {getMutationGeneration} = require('../config/atomicFile.js');
  const generationBefore = getMutationGeneration();
  const result = await f.request('GET',{url:a.url});
  assert.equal(result.status,500);
  assert.match(result.cache || '',/no-store/);
  assert.doesNotMatch(JSON.stringify(result.body),/FIRST_PRIVATE_SENTINEL|LAST_PRIVATE_SENTINEL/);
  for (const comment of ['LAST_PRIVATE_SENTINEL','Different']) {
    const save = await f.request('PUT',{url:a.url,comment,expected:observed.comment,generation:observed.generation});
    assert.equal(save.status,500);
    assert.match(save.cache || '',/no-store/);
    assert.doesNotMatch(JSON.stringify(save.body),/FIRST_PRIVATE_SENTINEL|LAST_PRIVATE_SENTINEL/);
    assert.equal(fs.readFileSync(f.jsonPath,'utf8'),raw);
    assert.equal(getMutationGeneration(),generationBefore);
    assert.deepEqual(f.events,[]);
  }
}));
