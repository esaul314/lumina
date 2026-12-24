// Concrete persistence boundaries: real dispatcher/core, isolated writers only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDomainDispatcher } = require('./dispatch.js');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const policyCommand = () => ({ type: 'set-pool-policy', payload: { name: 'A', policy: { maxPhotos: 500 } } });
const secretCommand = () => ({ type: 'save-env-secret', payload: { envKey: 'USEAPI_TOKEN', runtimeFlag: 'hasUseApiToken', value: 'fixture' } });
function harness(overrides = {}) {
  const photo = { url: 'fixture', title: 'Fixture', category: 'A', rating: 8 };
  const state = { currentCategory: 'A', photosList: [photo], activePhoto: photo, widgets: {}, poolPolicies: {},
    searchKeywords: { A: ['forest'] }, feedConfigs: {}, excludedKeywords: [], hasUseApiToken: false };
  const collections = { A: [photo] }, events = [];
  const dispatcher = createDomainDispatcher({ state, collections, io: { emit: (event, payload) => events.push([event, payload]) },
    persistCollections() {}, persistEnvVars() {}, ...overrides });
  return { state, collections, events, dispatcher };
}

test('private comment effect avoids unrelated runtime state and preserves the exact receipt', async () => {
  const blocked = deferred(), entered = deferred(), received = [];
  const receipt = {key:'url:fixture', comment:'Synthetic note', generation:'a'.repeat(64)};
  const h = harness({
    getRuntimeContext: () => { throw new Error('Unrelated cache unavailable'); },
    savePhotoComment: payload => { received.push(payload); entered.resolve(); return blocked.promise; }
  });
  const beforeState = structuredClone(h.state), beforeCollections = structuredClone(h.collections);
  const payload = {url:'fixture', comment:'Synthetic note', expected:'', generation:'a'.repeat(64)};
  const pending = h.dispatcher.dispatchCommand({type:'set-photo-comment', payload});
  await Promise.race([entered.promise, pending]);
  assert.deepEqual(h.state, beforeState); assert.deepEqual(h.collections, beforeCollections); assert.deepEqual(h.events, []);
  blocked.resolve(receipt);
  const result = await pending;
  assert.equal(received.length, 1); assert.equal(received[0], payload); assert.equal(result.effectResults[0].value, receipt);
  assert.deepEqual(h.state, beforeState); assert.deepEqual(h.collections, beforeCollections); assert.deepEqual(h.events, []);
  const failure = new Error('Private note write failed');
  const rejected = harness({getRuntimeContext: () => { throw new Error('Unrelated cache unavailable'); },
    savePhotoComment: () => { throw failure; }});
  const rejectedState = structuredClone(rejected.state), rejectedCollections = structuredClone(rejected.collections);
  await assert.rejects(rejected.dispatcher.dispatchCommand({type:'set-photo-comment',payload}), error => error === failure);
  assert.deepEqual(rejected.state, rejectedState); assert.deepEqual(rejected.collections, rejectedCollections); assert.deepEqual(rejected.events, []);
});

test('pool creation commits before applying memory and reports later effect failure as uncertain', async () => {
  const order = [], failure = new Error('crawl failed');
  const h = harness({
    commitPoolCreation: (collections, state) => {
      order.push('commit');
      assert.deepEqual(collections.New, []);
      assert.deepEqual(state.searchKeywords.New, ['forest']);
      assert.equal(h.collections.New, undefined);
    },
    runCrawler: () => { order.push('crawl'); throw failure; }
  });
  const command = { type: 'add-pool', payload: { name: 'New', keywords: ['forest'] } };
  await assert.rejects(h.dispatcher.dispatchCommand(command), error => error === failure);
  assert.deepEqual(order, ['commit', 'crawl']);
  assert.deepEqual(h.collections.New, []);
  assert.deepEqual(h.events, []);
  await assert.rejects(h.dispatcher.dispatchCommand(command), /already exists/);
  assert.deepEqual(order, ['commit', 'crawl']);
});

test('pool deletion commits before applying memory and leaves later failures uncertain', async () => {
  const failure = new Error('broadcast failed'), order = [];
  const h = harness({
    commitPoolDeletion: (candidate, _state, previous) => {
      order.push('commit');
      assert.equal(candidate.A, undefined);
      assert.equal(previous, h.collections);
      assert.equal(previous.A.length, 1);
    },
    io: { emit: event => { order.push(event); throw failure; } }
  });
  const command = { type: 'delete-pool', payload: { name: 'A' } };
  await assert.rejects(h.dispatcher.dispatchCommand(command), error => error === failure);
  assert.deepEqual(order, ['commit', 'state-sync', 'photo-update'],
    'both ordered notifications are attempted after the durable commit');
  assert.equal(h.collections.A, undefined);
  assert.deepEqual(h.events, []);
  await assert.rejects(h.dispatcher.dispatchCommand(command), /could not be confirmed/);
});

test('persistence is awaited after state application and before later effects/events; aliases/results stay exact', async () => {
  const blocked = deferred(), entered = deferred(), order = [], received = [];
  const refreshed = Object.freeze({ refreshed: true });
  const h = harness({
    persistCollections: (collections, state) => {
      received.push([collections, state]); order.push('persist'); entered.resolve(); return blocked.promise;
    },
    refreshActiveFeed: payload => { order.push('refresh'); received.push(payload); return refreshed; }
  });
  const pending = h.dispatcher.dispatchCommand(policyCommand()); await entered.promise;
  assert.equal(h.state.poolPolicies.A.maxPhotos, 500);
  assert.equal(received[0][0], h.collections); assert.equal(received[0][1], h.state);
  assert.deepEqual(order, ['persist']); assert.deepEqual(h.events, []);
  blocked.resolve({ ignored: true }); const result = await pending;
  assert.deepEqual(order, ['persist', 'refresh']);
  assert.equal(result.effectResults[0].value, undefined, 'opaque collection-writer result remains ignored');
  assert.equal(result.effectResults[1].value, refreshed);
  assert.equal(result.effectResults[1].effect.payload, received[1]);
  assert.deepEqual(h.events.map(([event]) => event), ['state-sync']);
});

for (const mode of ['throw', 'reject']) {
  test(`collection writer ${mode} propagates without rollback, later effects or events`, async () => {
    const failure = new Error('write failed'), later = [];
    const h = harness({ persistCollections: () => { if (mode === 'throw') throw failure; return Promise.reject(failure); },
      refreshActiveFeed: () => later.push('refresh') });
    await assert.rejects(h.dispatcher.dispatchCommand(policyCommand()), error => error === failure);
    assert.equal(h.state.poolPolicies.A.maxPhotos, 500);
    assert.deepEqual(later, []); assert.deepEqual(h.events, []);
  });
}

test('environment persistence finishes before flags/events and retains input aliases with detached results', async () => {
  const entered = deferred(), blocked = deferred(); let received;
  const h = harness({ persistEnvVars: entries => { received = entries; entered.resolve(); return { then: resolve => blocked.promise.then(resolve) }; } });
  const pending = h.dispatcher.dispatchCommand(secretCommand()); await entered.promise;
  assert.equal(h.state.hasUseApiToken, false); assert.deepEqual(h.events, []);
  blocked.resolve('ignored'); const result = await pending;
  const effect = result.reducerResult.effects.find(({ type }) => type === 'persist-env-vars');
  const completed = result.effectResults.find(({ effect }) => effect.type === 'persist-env-vars');
  assert.equal(received, effect.payload.entries); assert.equal(received.USEAPI_TOKEN, 'fixture');
  assert.equal(h.state.hasUseApiToken, true);
  assert.notEqual(completed.value.entries, received); assert.deepEqual(completed.value.entries, received);
  assert.notEqual(completed.value.runtimeFlags, effect.payload.runtimeFlags);
  assert.deepEqual(h.events.map(([event]) => event), ['state-sync']);
});

for (const failure of [new Error('env failed'), null]) {
  test(`environment rejection ${failure === null ? 'null' : 'Error'} preserves old flags and suppresses events`, async () => {
    const h = harness({ persistEnvVars: () => Promise.reject(failure) });
    await assert.rejects(h.dispatcher.dispatchCommand(secretCommand()), error => error === failure);
    assert.equal(h.state.hasUseApiToken, false); assert.deepEqual(h.events, []);
  });
}

for (const [writer, command] of [['persistCollections', policyCommand], ['persistEnvVars', secretCommand]]) {
  test(`missing ${writer} fails at the effect, never substitutes hidden I/O or a silent no-op`, async () => {
    const h = harness({ [writer]: undefined });
    await assert.rejects(h.dispatcher.dispatchCommand(command()), TypeError);
    assert.deepEqual(h.events, []);
  });
}

test('importing the dispatcher loads no configuration, persistence, service or entrypoint modules', () => {
  const server = path.resolve(__dirname, '..') + path.sep;
  const applicationModules = Object.keys(require.cache).filter(filename => filename.startsWith(server) && !filename.endsWith('.test.js'));
  assert.ok(applicationModules.length > 0);
  assert.ok(applicationModules.every(filename => filename.startsWith(path.join(server, 'domain') + path.sep)
    || filename.startsWith(path.join(server, 'utils') + path.sep)), applicationModules.join('\n'));
});

test('core and client-state runtime imports keep the established pure dependency boundary (not a purity proof)', () => {
  const ts = require('typescript'), root = path.resolve(__dirname, '../..');
  const targets = [
    ...['types.js', 'commands.js', 'reducer.js', 'selectors.js'].map(name => path.join(__dirname, name)),
    ...fs.readdirSync(path.join(root, 'client/src/state')).filter(name => name.endsWith('.js')).map(name => path.join(root, 'client/src/state', name))
  ];
  targets.forEach(filename => {
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = node => {
      const specifier = ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly ? node.moduleSpecifier
        : ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' ? node.arguments[0] : null;
      if (specifier) {
        assert.equal(ts.isStringLiteralLike(specifier), true, filename);
        const value = specifier.text; assert.ok(value.startsWith('.'), `${filename}: ${value}`);
        const resolved = path.resolve(path.dirname(filename), value);
        const allowed = filename.includes('/client/src/state/')
          ? [path.join(root, 'client/src/state') + path.sep]
          : [path.join(root, 'server/domain') + path.sep, path.join(root, 'server/utils') + path.sep];
        assert.ok(allowed.some(prefix => resolved.startsWith(prefix)), `${filename}: ${value}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  });
});


test('curation uses an explicit read-only context and direct announcement, never legacy persistence/context or external effects',async()=>{
  const {projectPhotoCuration}=require('./photoCuration.js');let reads=0, h;
  h=harness({getRuntimeContext(options){assert.deepEqual(options,{readOnly:true},'No repairing legacy context');reads++;return {};},
    persistCollections(){throw new Error('Legacy swallowed writer forbidden');},persistExternalPhotoMetadata(){throw new Error('No external writes');},
    commitPhotoCuration:payload=>projectPhotoCuration({url:payload.url,collections:h.collections,persisted:h.collections})});
  const result=await h.dispatcher.dispatchCommand({type:'set-photo-curation',payload:{url:'fixture',patch:{rating:8},expected:{revision:'r',owners:'o'},capability:'curated-fields-v1'}});
  assert.equal(reads,1);assert.equal(result.curation.url,'fixture');
  await assert.rejects(harness().dispatcher.dispatchCommand({type:'set-photo-curation',payload:{}}),/Curation writer unavailable/);
});

test('curation publishes the URL-wide patch without normalizing unrelated runtime rows', async () => {
  const {projectPhotoCuration, patchCuratedRows} = require('./photoCuration.js');
  let h;
  h = harness({commitPhotoCuration: payload => projectPhotoCuration({url:payload.url,
    collections:patchCuratedRows(h.collections,payload.url,payload.patch),
    persisted:patchCuratedRows(h.collections,payload.url,payload.patch)})});
  h.collections.A.push({url:'fixture',rating:2,extra:{keep:true}}, {url:'other',title:'untouched'});
  h.collections.B = [{url:'fixture',rating:4,category:'original'}, {url:'other-2',category:''}];
  const expected = structuredClone(h.collections);
  expected.A[0].rating=7; expected.A[1].rating=7; expected.B[0].rating=7;
  await h.dispatcher.dispatchCommand({type:'set-photo-curation',payload:{url:'fixture',patch:{rating:7},
    expected:{revision:'r',owners:'o'},capability:'curated-fields-v1'}});
  assert.deepEqual(h.collections,expected);
  assert.equal(h.state.photosList[0].rating,7);
  assert.equal(h.events.at(-1)[0],'state-sync');
});

test('identical keyword persistence reads the command payload only once', async () => {
  let reads = 0, writes = 0;
  const h = harness({ persistPoolPolicy: () => { writes++; } });
  const payload = { name: 'A', get keywords() {
    if (++reads !== 1) throw new Error('keyword payload was read again');
    return ['forest'];
  } };
  const result = await h.dispatcher.dispatchCommand({ type: 'set-pool-keywords', payload });
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.deepEqual(result.reducerResult.events, []);
  assert.deepEqual(result.reducerResult.effects.map(effect => effect.type), ['persist']);
});

test('identical source persistence reads the command payload only once', async () => {
  let reads = 0, writes = 0;
  const h = harness({ persistPoolPolicy: () => { writes++; } });
  h.state.feedConfigs.A = { unsplash: { enabled: true } };
  const payload = { name: 'A', source: 'unsplash', get config() {
    if (++reads !== 1) throw new Error('source config was read again');
    return { enabled: true };
  } };
  const result = await h.dispatcher.dispatchCommand({ type: 'merge-pool-feed-config', payload });
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.deepEqual(result.reducerResult.events, []);
  assert.deepEqual(result.reducerResult.effects.map(effect => effect.type), ['persist']);
});

test('automatic metadata uses its scoped writer and preserves external effects', async () => {
  const order = [], external = { url:'fixture', title:'External' };
  const h = harness({
    getRuntimeContext: () => ({ externalCollections:{Google:[external]} }),
    persistCollections: () => { throw new Error('Unexpected legacy snapshot'); },
    persistPhotoMetadata: () => { order.push('local-refused'); },
    persistExternalPhotoMetadata: ({url, metadata}) => { order.push('external'); assert.equal(url,'fixture'); assert.equal(metadata.width,1024); }
  });
  await h.dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture',orientation:'landscape',width:1024}});
  assert.deepEqual(order,['local-refused','external']);
  assert.equal(h.collections.A[0].width,1024);
  assert.ok(h.events.some(([event]) => event === 'state-sync'));
});

test('external-only metadata does not write local snapshot', async () => {
  const calls = [], external = { url:'external-only', title:'External' };
  const h = harness({getRuntimeContext:()=>({externalCollections:{Google:[external]}}),
    persistPhotoMetadata:()=>calls.push('local'),
    persistExternalPhotoMetadata:({url,metadata})=>calls.push([url,metadata.width])});
  await h.dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'external-only',orientation:'portrait',width:480}});
  assert.deepEqual(calls,[['external-only',480]]);
});


test('broken automatic photo keeps external effect after guarded local save', async () => {
  const calls = [], external = { url:'fixture', title:'External', rating:8 };
  const h = harness({getRuntimeContext:()=>({externalCollections:{Google:[external]}}),
    persistCollections:()=>{ throw new Error('legacy snapshot selected'); },
    persistPhotoMetadata:()=>calls.push('local'),
    persistExternalPhotoMetadata:({metadata})=>{calls.push('external');assert.deepEqual(metadata,{isBroken:true});} });
  await h.dispatcher.dispatchCommand({type:'mark-photo-broken',payload:{url:'fixture'}});
  assert.deepEqual(calls,['local','external']);
  assert.ok(h.events.some(([event]) => event === 'state-sync'));
});


test('opted-in metadata stages the local write before memory and external effects', async () => {
  const order=[], external={url:'fixture',title:'External'};
  const h=harness({commitPhotoMetadataBeforeApply:true, getRuntimeContext:()=>({externalCollections:{Google:[external]}}),
    persistPhotoMetadata:(candidate,_state,previous,report)=>{
      order.push('local'); assert.equal(h.collections.A[0].width,undefined);
      assert.equal(previous.A[0].width,undefined); assert.equal(candidate.A[0].width,1024); assert.equal(report.width,1024);
    },
    persistExternalPhotoMetadata:()=>{order.push('external');assert.equal(h.collections.A[0].width,1024);}});
  await h.dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture',orientation:'landscape',width:1024}});
  assert.deepEqual(order,['local','external']); assert.ok(h.events.length);
});

for (const command of [
  {type:'mark-photo-broken',payload:{url:'fixture'}},
  {type:'report-photo-metadata',payload:{url:'fixture',orientation:'landscape',width:1024}}
]) test(`opted-in ${command.type} refusal leaves memory and external writes untouched`, async () => {
  const failure=new Error('fixture conflict'), external={url:'fixture',title:'External'}, calls=[];
  const h=harness({commitPhotoMetadataBeforeApply:true, getRuntimeContext:()=>({externalCollections:{Google:[external]}}),
    persistPhotoMetadata:()=>{calls.push('local');throw failure;}, persistExternalPhotoMetadata:()=>calls.push('external')});
  for (let attempt=0;attempt<2;attempt++) await assert.rejects(h.dispatcher.dispatchCommand(command),error=>error===failure);
  assert.equal(h.collections.A[0].isBroken,undefined); assert.equal(h.collections.A[0].width,undefined);
  assert.deepEqual(calls,['local','local']); assert.deepEqual(h.events,[]);
});

test('unconfirmed staged metadata preserves the local owner and skips external writes', async () => {
  const calls = [], external = {url:'fixture',title:'External'};
  const h = harness({commitPhotoMetadataBeforeApply:true, getRuntimeContext:()=>({externalCollections:{Google:[external]}}),
    persistPhotoMetadata:()=>{calls.push('local');return false;},
    persistExternalPhotoMetadata:()=>calls.push('external')});
  const result = await h.dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture',orientation:'landscape',width:1024}});
  assert.deepEqual(calls,['local']);
  assert.equal(h.collections.A[0].width,undefined);
  assert.equal(h.state.photosList[0].width,1024, 'playback retains the observed dimensions');
  assert.equal(result.effectResults[0].value,undefined, 'the public effect result stays opaque');
  assert.ok(h.events.some(([event]) => event === 'state-sync'));
});

const scopedPersistenceCases = [
  ['policy', 'persistPoolPolicy', () => policyCommand()],
  ['display', 'persistDisplayPreference', () => ({type:'patch-state',payload:{splitPortrait:true}})],
  ['automatic photo', 'persistPhotoMetadata', () => ({type:'report-photo-metadata',payload:{url:'fixture',orientation:'landscape',width:1024}})]
];
for (const [name, adapter, command] of scopedPersistenceCases) {
  test(`${name} scoped persistence awaits the exact state and collections before events`, async () => {
    const entered=deferred(), blocked=deferred(); let args;
    const h=harness({[adapter]:(...value)=>{args=value;entered.resolve();return blocked.promise;}});
    const pending=h.dispatcher.dispatchCommand(command()); await entered.promise;
    assert.equal(args[0],h.collections);assert.equal(args[1],h.state);assert.deepEqual(h.events,[]);
    blocked.resolve('ignored');const result=await pending;
    assert.equal(result.effectResults[0].value,undefined);assert.ok(h.events.length>0);
  });
  for (const mode of ['throw','reject']) test(`${name} scoped persistence ${mode} suppresses later events`, async () => {
    const failure=new Error('fixture failure');
    const h=harness({[adapter]:()=>{if(mode==='throw') throw failure;return Promise.reject(failure);}});
    await assert.rejects(h.dispatcher.dispatchCommand(command()),error=>error===failure);
    assert.deepEqual(h.events,[]);
  });
}


test('metadata persistence receives the pre-update collection view', async () => {
  let observed;
  const h=harness({persistPhotoMetadata:(current, _state, previous, report) => { observed={current,previous,report}; }});
  const before=structuredClone(h.collections);
  await h.dispatcher.dispatchCommand({type:'report-photo-metadata',payload:{url:'fixture',orientation:'landscape',width:1024,height:768}});
  assert.deepEqual(observed.previous,before);
  assert.notEqual(observed.previous,h.collections);
  assert.equal(observed.current.A[0].width,1024);
  assert.equal(observed.report.url,'fixture'); assert.equal(observed.report.width,1024);
});

test('state and photo broadcasts redact provider refresh fields but preserve internal state', async () => {
  const secret={url:'next-fixture',rating:8,googleBaseUrl:'SYNTHETIC_BASE_SENTINEL',googlePickerSessionId:'SYNTHETIC_SESSION_SENTINEL',googleBaseUrlFetchedAt:123};
  const h=harness();h.collections.A.push(secret);h.state.photosList.push(secret);
  h.dispatcher.broadcastStateSync();
  assert.ok(!JSON.stringify(h.events).includes('SYNTHETIC_BASE_SENTINEL'));
  assert.ok(!JSON.stringify(h.events).includes('SYNTHETIC_SESSION_SENTINEL'));
  assert.equal(h.collections.A[1].googleBaseUrl,'SYNTHETIC_BASE_SENTINEL');
  h.events.length=0;
  await h.dispatcher.dispatchCommand({type:'mark-photo-broken',payload:{url:'fixture'}});
  const update=h.events.find(([name])=>name==='photo-update');
  assert.ok(update,'recovery must announce a replacement');
  assert.equal(update[1].url,'next-fixture');
  assert.ok(!JSON.stringify(h.events).includes('SYNTHETIC_BASE_SENTINEL'));
  assert.equal(h.collections.A[1].googleBaseUrl,'SYNTHETIC_BASE_SENTINEL');
});


test('failed state announcement still attempts the replacement photo hint', async () => {
  const attempts = [], failure = new Error('synthetic state announcement failure');
  const h = harness({ io: { emit: event => {
    attempts.push(event);
    if (event === 'state-sync') throw failure;
  } } });
  const next = { url: 'next-fixture', title: 'Next', category: 'A', rating: 8 };
  h.collections.A.push(next);
  h.state.photosList.push(next);
  await assert.rejects(h.dispatcher.dispatchCommand({type:'mark-photo-broken',payload:{url:'fixture'}}),
    error => error === failure);
  assert.deepEqual(attempts, ['state-sync', 'photo-update']);
  assert.equal(h.state.activePhoto.url, 'next-fixture', 'the already-applied change is not rolled back');
});

test('public projection preserves proxy fields, ordering and unchanged references', () => {
  const {publicPhoto,publicSnapshot}=require('./snapshot.js');
  const plain=Object.freeze({url:'plain',rating:8});
  const privateRow=Object.freeze({url:'/api/google-photos/media/id',id:'id',googleBaseUrl:'secret',googlePickerSessionId:'private',googleBaseUrlFetchedAt:123,rating:8});
  assert.equal(publicPhoto(plain),plain);
  const original=Object.freeze({photosList:Object.freeze([plain,privateRow]),activePhoto:privateRow,currentFrame:Object.freeze({primary:privateRow,secondary:null}),library:Object.freeze({collections:Object.freeze({A:Object.freeze([plain])}),externalCollections:Object.freeze({Google:Object.freeze([privateRow])}),photosList:Object.freeze([privateRow])})});
  const out=publicSnapshot(original);
  assert.deepEqual(out.photosList.map(row=>row.url),['plain','/api/google-photos/media/id']);
  assert.deepEqual(JSON.parse(JSON.stringify(out.photosList[0])),plain);assert.equal(Object.hasOwn(out.photosList[1],'id'),false);assert.equal(out.photosList[1].rating,8);
  assert.ok(!JSON.stringify(out).includes('googleBaseUrl'));assert.ok(!JSON.stringify(out).includes('googlePickerSessionId'));
  assert.equal(privateRow.googleBaseUrl,'secret'); assert.equal(Object.hasOwn(out,'library'),false);
  assert.equal(original.library.collections.A[0],plain);
  assert.equal(Object.hasOwn(out,'activePhoto'),false);
  assert.equal(Object.hasOwn(out.currentFrame.primary,'googleBaseUrl'),false);
  const unchanged=Object.freeze({photosList:Object.freeze([plain])});assert.deepEqual(JSON.parse(JSON.stringify(publicSnapshot(unchanged))),JSON.parse(JSON.stringify(unchanged)));
});


test('Google retained Picker fields are private while local URLs and other metadata survive', () => {
  const {publicPhoto}=require('./snapshot.js');
  const {normalizeCachedMediaItem}=require('../services/googlePhotosCache.js');
  const nested=Object.freeze({baseUrl:'nested-secret',mimeType:'image/jpeg',extra:'kept'});
  const rows=[
    normalizeCachedMediaItem({id:'flat',baseUrl:'flat-secret',custom:'kept'}),
    normalizeCachedMediaItem({id:'nested',mediaFile:nested,custom:'kept'}),
    Object.freeze({source:'google_photos',url:'/local/media/photo.jpg',baseUrl:'local-secret',mediaFile:nested,custom:'kept'})
  ];
  const before=structuredClone(rows);
  for(const row of rows) {
    const visible=publicPhoto(row);
    assert.equal(visible.url,row.url);
    assert.equal(visible.custom,'kept');
    assert.equal(Object.hasOwn(visible,'baseUrl'),false);
    if(row.mediaFile) assert.deepEqual(visible.mediaFile,{mimeType:'image/jpeg',extra:'kept'});
  }
  assert.deepEqual(rows,before);
  const ordinary=Object.freeze({source:'local',url:'/images/photo.jpg',baseUrl:'https://example.test/base',mediaFile:nested});
  assert.equal(publicPhoto(ordinary),ordinary);
  assert.equal(publicPhoto(ordinary).mediaFile.baseUrl,'nested-secret');
  const external = {...ordinary, url:'https://lh3.googleusercontent.com/image'};
  assert.equal(publicPhoto(external),external);
});


test('public photo projection preserves unrelated nested metadata and direct display URLs', () => {
  const { publicPhoto } = require('./snapshot.js');
  const row = {url:'https://lh3.googleusercontent.com/signed-token',baseUrl:'secret',
    mediaFile:[{metadata:{baseUrl:'nested-secret', safe:'kept'}}], caption:'retained'};
  const before = structuredClone(row);
  const result = publicPhoto(row);
  assert.equal(result.url,row.url);
  assert.equal(result.baseUrl,undefined);
  assert.equal(result.mediaFile[0].metadata.baseUrl,'nested-secret');
  assert.equal(result.mediaFile[0].metadata.safe,'kept');
  assert.equal(result.caption,'retained');
  assert.deepEqual(row,before);
  const ordinary={url:'/photo', metadata:{link:'https://lh3.googleusercontent.com/private', dotted:'https://lh3.googleusercontent.com./secret', protocolRelative:'  //lh3.googleusercontent.com/private'}};
  ordinary.metadata.list = ['https://lh3.googleusercontent.com/ordinary', 'other'];
  assert.deepEqual(publicPhoto(ordinary), ordinary);
  assert.deepEqual(JSON.parse(JSON.stringify(publicPhoto(ordinary))).metadata.list, ordinary.metadata.list);
});

test('public snapshot retains legacy direct display URLs without mutating state', () => {
  const { publicSnapshot } = require('./snapshot.js');
  const secret = 'https://lh3.googleusercontent.com/synthetic-signed-url';
  const state = {activePhoto: {url: secret}, currentFrame:{primary:{url:secret},secondary:null}, playback: {activePhotoUrl: secret, splitSeed: 4}};
  const result = publicSnapshot(state);
  assert.equal(result.playback.activePhotoUrl, secret);
  assert.equal(result.playback.splitSeed, 4);
  assert.equal(state.playback.activePhotoUrl, secret);
  assert.equal(result.currentFrame.primary.url, secret);
  assert.equal(Object.hasOwn(result,'activePhoto'),false);
  assert.equal(state.activePhoto.url,secret);
  const safe = {playback: {activePhotoUrl: '/api/google-photos/media/id'}};
  assert.equal(publicSnapshot(safe), safe);
});

test('Vision revisions survive unrelated snapshots and fence changed settings and consent intents', async () => {
  const h = harness({persistDisplayPreference() {}});
  h.state.visionConfig = {model:'first-vl',fallbackModel:'fallback-vl'};
  h.dispatcher.refreshSnapshot();
  const revision = h.state.visionSettingsRevision;
  h.dispatcher.broadcastStateSync();
  assert.equal(h.state.visionSettingsRevision, revision);
  await h.dispatcher.dispatchCommand({type:'patch-state',payload:{visionConfig:{model:'first-vl'}}});
  assert.equal(h.state.visionSettingsRevision, revision);
  await h.dispatcher.dispatchCommand({type:'patch-state',payload:{visionConfig:{model:'second-vl'}}});
  await h.dispatcher.dispatchCommand({type:'patch-state',payload:{visionConfig:{model:'first-vl'}}});
  assert.equal(h.state.visionSettingsRevision, (revision || 0) + 2);
  const consent = h.state.fallbackConsentRevision;
  await h.dispatcher.dispatchCommand({type:'patch-state',payload:{allowOpenAiFallback:false}});
  assert.notEqual(h.state.fallbackConsentRevision, consent);
});

// Explicit edits share an injectable writer; automatic metadata and other commands do not.
for (const command of [
  {type:'rate-photo',payload:{url:'fixture',rating:7}},
  {type:'set-photo-crop',payload:{url:'fixture',cropPercent:20}},
  {type:'set-photo-prevent-pairing',payload:{url:'fixture',preventPairing:true}},
  {type:'set-photo-loved',payload:{url:'fixture',loved:true}}
]) {
  test(`${command.type} uses the edit writer and propagates failure before events`, async () => {
    const failure = new Error('unconfirmed fixture save'), calls = [];
    const h = harness({
      persistCollections: () => { throw new Error('unexpected generic writer'); },
      persistPhotoEdit: (collections, state) => { calls.push([collections,state]); throw failure; }
    });
    await assert.rejects(h.dispatcher.dispatchCommand(command), error => error === failure);
    assert.deepEqual(calls, [[h.collections,h.state]]);
    assert.deepEqual(h.events, []);
  });
}

// A failed edit has already reached memory; an identical retry must still persist.
for (const [type, payload] of [
  ['rate-photo', {url:'fixture',rating:7}],
  ['set-photo-crop', {url:'fixture',cropPercent:20}],
  ['set-photo-prevent-pairing', {url:'fixture',preventPairing:true}],
  ['set-photo-loved', {url:'fixture',loved:true}]
]) {
  test(`${type} retries persistence after an unconfirmed write`, async () => {
    let attempts = 0;
    const h = harness({ persistPhotoEditNoops: true, persistPhotoEdit: () => { if (++attempts === 1) throw new Error('fixture write failure'); } });
    const command = {type, payload};
    await assert.rejects(h.dispatcher.dispatchCommand(command), /fixture write failure/);
    assert.deepEqual(h.events, []);
    await h.dispatcher.dispatchCommand(command);
    assert.equal(attempts, 2);
  });
}

// Existing callers retain no-op behavior until the strict boundary is explicitly enabled.
test('photo edit no-op persistence remains opt-in', async () => {
  let attempts = 0;
  const h = harness({persistPhotoEdit: () => { attempts++; }});
  const command = {type:'rate-photo',payload:{url:'fixture',rating:7}};
  await h.dispatcher.dispatchCommand(command);
  await h.dispatcher.dispatchCommand(command);
  assert.equal(attempts, 1);
});

// A URL shared by durable owners is ambiguous: never partially write either owner.
for (const type of ['rate-photo', 'set-photo-crop', 'set-photo-prevent-pairing', 'set-photo-loved']) {
  test(`${type} refuses a URL shared by local and external owners`, async () => {
    const external = { B: [{ url: 'fixture', rating: 8 }] }, writes = [];
    const h = harness({ persistPhotoEditNoops: true,
      getRuntimeContext: () => ({ externalCollections: external }),
      persistPhotoEdit: () => writes.push('local'),
      persistExternalPhotoEdit: () => writes.push('external'),
      commitLocalPhotoEdit: () => writes.push('local commit'),
      commitExternalPhotoEdit: () => writes.push('external commit') });
    const beforeState = structuredClone(h.state), beforeCollections = structuredClone(h.collections);
    await assert.rejects(h.dispatcher.dispatchCommand({type, payload:{url:'fixture', rating:7, cropPercent:20, preventPairing:true, loved:true}}), /identity is ambiguous/);
    assert.deepEqual(h.state, beforeState);
    assert.deepEqual(h.collections, beforeCollections);
    assert.deepEqual(external, { B: [{ url: 'fixture', rating: 8 }] });
    assert.deepEqual(writes, []);
    assert.deepEqual(h.events, []);
  });
}

 test('legacy exclusion saves fail truthfully and identical retries confirm persistence', async () => {
  let attempts = 0;
  const h = harness({ persistDisplayPreference: () => { if (++attempts === 1) throw new Error('write failed'); } });
  const command = { type: 'update-excluded-keywords', payload: { keywords: ['hidden'] } };
  await assert.rejects(h.dispatcher.dispatchCommand(command), /write failed/);
  assert.deepEqual(h.state.excludedKeywords, ['hidden']);
  assert.deepEqual(h.events, []);
  await h.dispatcher.dispatchCommand(command);
  assert.equal(attempts, 2);
 });

// Runtime-only controls must never rewrite a potentially duplicate-bearing library.
for (const [field, value] of Object.entries({ theme: 'dark', inactivityTimeout: 123, slideshowInterval: 123, alignTimeOfDay: true, alignWeather: true, nightPercentage: 17 })) {
  test(`runtime-only ${field} does not write collections`, async () => {
    const h = harness({ persistCollections: () => { throw new Error('unexpected write'); },
      persistDisplayPreference: () => { throw new Error('unexpected strict write'); } });
    const result = await h.dispatcher.dispatchCommand({ type: 'patch-state', payload: { [field]: value } });
    assert.ok(result);
    assert.equal(result.reducerResult.effects.some(effect => effect.type === 'persist'), false);
  });
}

for (const [label, payload] of [
  ['automatic', {autoLocation:true}],
  ['manual', {manualLocation:{lat:10.5,lon:20.5,city:'Fixture',regionName:'Fixture',country:'Fixture'}}]
]) test(`${label} location retries a failed save before refreshing weather`, async () => {
  let writes=0, weather=0;
  const h=harness({persistCollections:()=>{throw new Error('unexpected legacy writer');},
    persistDisplayPreference:()=>{if (++writes===1) throw new Error('synthetic save failure');},
    triggerWeatherUpdate:()=>{weather++;}});
  const command={type:'patch-state',payload};
  await assert.rejects(h.dispatcher.dispatchCommand(command),/synthetic save failure/);
  assert.equal(weather,0, 'a refused write does not refresh weather');
  await h.dispatcher.dispatchCommand(command);
  assert.equal(writes,2); assert.equal(weather,1, 'an explicit retry resumes the skipped refresh');
});

for (const [label, location] of [
  ['automatic', {autoLocation:true}],
  ['manual', {manualLocation:{lat:10.5,lon:20.5,city:'Fixture',regionName:'Fixture',country:'Fixture'}}]
]) for (const changeTheme of [false,true]) test(`${label} location mixed retry refreshes weather (other change=${changeTheme})`, async () => {
  let writes=0, weather=0;
  const h=harness({persistCollections:()=>{throw new Error('unexpected legacy writer');},
    persistDisplayPreference:()=>{if (++writes===1) throw new Error('synthetic save failure');},
    triggerWeatherUpdate:()=>{weather++;}});
  const request = theme => ({type:'patch-state',payload:{...location,theme}});
  await assert.rejects(h.dispatcher.dispatchCommand(request('dark')),/synthetic save failure/);
  assert.equal(weather,0);
  await h.dispatcher.dispatchCommand(request(changeTheme ? 'light' : 'dark'));
  assert.equal(writes,2); assert.equal(weather,1);
});

test('a mixed runtime and durable patch still uses the strict writer', async () => {
  let writes = 0;
  const h = harness({ persistCollections: () => { throw new Error('unsafe writer'); },
    persistDisplayPreference: () => { writes++; } });
  const result = await h.dispatcher.dispatchCommand({ type: 'patch-state', payload: { theme: 'dark', scaleMode: 'contain' } });
  assert.equal(writes, 1);
  assert.equal(result.reducerResult.effects.some(effect => effect.type === 'persist'), true);
});

// Ambiguous URL-only edits must not alter either occurrence or emit events.
for (const type of ['rate-photo', 'set-photo-crop', 'set-photo-prevent-pairing', 'set-photo-loved']) {
  test(`${type} refuses duplicate occurrences before memory or persistence`, async () => {
    let writes = 0;
    const h = harness({persistPhotoEditNoops:true, persistPhotoEdit:() => { writes++; }});
    h.collections.B = [{url:'fixture', rating:3}];
    const before = JSON.stringify(h.collections);
    const payload = {url:'fixture', rating:7, cropPercent:20, preventPairing:true, loved:true};
    await assert.rejects(h.dispatcher.dispatchCommand({type,payload}), /identity is ambiguous/);
    assert.equal(JSON.stringify(h.collections), before);
    assert.equal(h.state.activePhoto.rating, 8);
    assert.equal(writes, 0);
    assert.deepEqual(h.events, []);
  });
}

for (const type of ['rate-photo', 'set-photo-crop', 'set-photo-prevent-pairing', 'set-photo-loved']) {
  test(`${type} refuses duplicate external occurrences before memory or persistence`, async () => {
    const external = { Google: [{url:'fixture', rating:3}, {url:'fixture', rating:4}] };
    let writes = 0;
    const h = harness({persistPhotoEditNoops:true, getRuntimeContext:() => ({externalCollections:external}),
      persistPhotoEdit:() => { writes++; }, persistExternalPhotoEdit:() => { writes++; }});
    const before = JSON.stringify({collections:h.collections, state:h.state, external});
    await assert.rejects(h.dispatcher.dispatchCommand({type,payload:{url:'fixture', rating:7, cropPercent:20, preventPairing:true, loved:true}}), /identity is ambiguous/);
    assert.equal(JSON.stringify({collections:h.collections, state:h.state, external}), before);
    assert.equal(writes, 0);
    assert.deepEqual(h.events, []);
  });
}

// A stale display photo without a durable owner must not be changed before rejection.
for (const type of ['rate-photo', 'set-photo-crop', 'set-photo-prevent-pairing', 'set-photo-loved']) {
  test(`${type} refuses a missing durable owner before changing memory`, async () => {
    let writes = 0;
    const h = harness({persistPhotoEditNoops:true, persistPhotoEdit:() => { writes++; }});
    h.collections.A = [];
    const before = JSON.stringify(h.state);
    const payload = {url:'fixture', rating:7, cropPercent:20, preventPairing:true, loved:true};
    await assert.rejects(h.dispatcher.dispatchCommand({type,payload}), /could not be confirmed/);
    assert.equal(JSON.stringify(h.state), before);
    assert.equal(writes, 0);
    assert.deepEqual(h.events, []);
  });
}

// The strict local-only writer commits a detached candidate before publishing memory.
for (const [type, payload] of [
  ['rate-photo', {url:'fixture',rating:7}],
  ['set-photo-crop', {url:'fixture',cropPercent:20}],
  ['set-photo-prevent-pairing', {url:'fixture',preventPairing:true}],
  ['set-photo-loved', {url:'fixture',loved:true}]
]) {
  test(`${type} commits a local candidate before memory and retries after failure`, async () => {
    let attempts = 0;
    const h = harness({persistPhotoEditNoops:true, commitLocalPhotoEdit:(candidate, _state, previous) => {
      attempts++; assert.equal(previous, h.collections); assert.notEqual(candidate, h.collections);
      assert.equal(h.collections.A[0].rating, 8);
      if (attempts === 1) throw new Error('fixture failure');
    }});
    const before = structuredClone(h.collections);
    await assert.rejects(h.dispatcher.dispatchCommand({type,payload}), /fixture failure/);
    assert.deepEqual(h.collections, before); assert.equal(h.state.activePhoto.rating, 8); assert.deepEqual(h.events, []);
    await h.dispatcher.dispatchCommand({type,payload});
    assert.equal(attempts, 2); assert.notDeepEqual(h.collections, before);
  });
}

// External-only strict edits commit before publishing the dispatcher snapshot.
for (const [type, payload] of [
  ['rate-photo', {url:'fixture',rating:7}],
  ['set-photo-crop', {url:'fixture',cropPercent:20}],
  ['set-photo-prevent-pairing', {url:'fixture',preventPairing:true}],
  ['set-photo-loved', {url:'fixture',loved:true}]
]) {
  test(`${type} commits external edit before memory and retries after failure`, async () => {
    let attempts = 0;
    const external = { B: [{url:'fixture', rating:8}] };
    const h = harness({persistPhotoEditNoops:true, getRuntimeContext:()=>({externalCollections:external}),
      commitExternalPhotoEdit: ({url}) => {
        attempts++; assert.equal(url, 'fixture'); assert.equal(h.state.activePhoto.rating, 8);
        if (attempts === 1) throw new Error('fixture external failure');
      }});
    h.collections.A = [];
    const before = structuredClone(h.state);
    await assert.rejects(h.dispatcher.dispatchCommand({type,payload}), /fixture external failure/);
    assert.deepEqual(h.state, before); assert.deepEqual(h.events, []);
    await h.dispatcher.dispatchCommand({type,payload});
    assert.equal(attempts, 2); assert.notDeepEqual(h.state, before);
  });
}

test('identical external-only strict edit still confirms persistence', async () => {
  const calls = [], external = { B: [{url:'fixture', rating:8}] };
  const h = harness({persistPhotoEditNoops:true, getRuntimeContext:()=>({externalCollections:external}),
    commitExternalPhotoEdit: payload => calls.push(payload)});
  h.collections.A = [];
  await h.dispatcher.dispatchCommand({type:'rate-photo',payload:{url:'fixture',rating:8}});
  assert.deepEqual(calls, [{url:'fixture',metadata:{rating:8}}]);
});

test('external feed selection survives real dispatcher and snapshot without becoming a local pool', async () => {
  const category = 'manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const external = { [category]: [{url:'/api/google-photos/media/fixture',title:'Fixture external',rating:8}] };
  const h = harness({ getRuntimeContext: () => ({ externalCollections: external }) });
  const before = structuredClone(h.collections);
  await h.dispatcher.dispatchCommand({type:'select-categories',payload:{categories:[category]}},{rng:()=>0});
  assert.equal(h.state.currentCategory,category);
  assert.equal(h.state.activePhoto.url,external[category][0].url);
  assert.deepEqual(h.collections,before,'external members must never be persisted into local pools');
  h.dispatcher.refreshSnapshot();
  assert.equal(h.state.currentCategory,category,'a later snapshot must retain the selected external pool');
  assert.deepEqual(h.state.playback.selectedCategories,[category]);
});


test('unregistered external feed selections are not accepted', async () => {
  const h = harness({ getRuntimeContext: () => ({externalCollections:{}}) });
  await h.dispatcher.dispatchCommand({type:'select-categories',payload:{categories:['manual:unknown']}},{rng:()=>0});
  assert.equal(h.state.currentCategory,'A');
  assert.deepEqual(Object.keys(h.collections),['A']);
});

test('an explicitly registered empty external feed does not borrow a local image in the domain dispatcher', async () => {
  const category = 'manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const h = harness({ getRuntimeContext: () => ({ externalCollections: { [category]: [] } }) });
  await h.dispatcher.dispatchCommand({type:'select-categories',payload:{categories:[category]}},{rng:()=>0});
  assert.equal(h.state.currentCategory,category);
  assert.deepEqual(h.state.photosList,[]);
  assert.equal(h.state.activePhoto,null);
});

test('active-feed refresh preserves a registered empty external category instead of borrowing a local image', () => {
  const {createActiveFeedRuntime}=require('../runtime/activeFeed.js');
  const category='manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const local={url:'local-fixture',title:'Local',rating:8};
  const state={currentCategory:category,photosList:[local],excludedKeywords:[]};
  const runtime=createActiveFeedRuntime({state,collections:{'Scenic Nature':[local]},
    getExternalCollections:()=>({[category]:[]})});
  assert.deepEqual(runtime.refreshActiveFeed(),[]);
  assert.deepEqual(state.photosList,[]);
});

test('active-feed refresh retains the legacy empty Google fallback', () => {
  const {createActiveFeedRuntime}=require('../runtime/activeFeed.js');
  const local={url:'local-fixture',title:'Local',rating:8};
  const state={currentCategory:'Google Photos',photosList:[],excludedKeywords:[]};
  const runtime=createActiveFeedRuntime({state,collections:{'Scenic Nature':[local]},
    getExternalCollections:()=>({'Google Photos':[]})});
  assert.equal(runtime.refreshActiveFeed()[0].url,'local-fixture');
});

test('startup category preservation is explicit and retains only recognized unavailable IDs', () => {
  const {normalizeActiveCategories}=require('../config/activeCategories.js');
  const {isManualFeedId}=require('../services/manualFeedStore.js');
  const category='manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const saved={categories:[category,'manual:invalid','removed']};
  assert.deepEqual(normalizeActiveCategories(saved,['A'],'A'),['A']);
  assert.deepEqual(normalizeActiveCategories(saved,['A'],'A',
    value=>value.startsWith('manual:') && isManualFeedId(value.slice(7))),[category]);
});

test('the actual startup loader preserves only opted-in valid unavailable manual IDs', () => {
  const {loadActiveCategories}=require('../config/activeCategories.js');
  const {isManualFeedId}=require('../services/manualFeedStore.js');
  const category='manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const fsImpl={existsSync:()=>true,readFileSync:()=>JSON.stringify({categories:[category,'manual:invalid']})};
  const options={path:'/synthetic/active.json',availableCategories:['A'],fallbackCategory:'A',fsImpl};
  assert.deepEqual(loadActiveCategories(options),['A']);
  assert.deepEqual(loadActiveCategories({...options,retainUnavailable:value=>value.startsWith('manual:') && isManualFeedId(value.slice(7))}),[category]);
});

test('active-feed runtime requests members for explicitly supplied external categories', () => {
  const {createActiveFeedRuntime}=require('../runtime/activeFeed.js');
  const category='manual:75f2a975-826c-4cb2-8813-f30c94ff7031',photo={url:'external-fixture',rating:8};
  const state={currentCategory:'Scenic Nature',photosList:[],excludedKeywords:[]};
  const runtime=createActiveFeedRuntime({state,collections:{'Scenic Nature':[{url:'local-fixture',rating:8}]},
    getExternalCollections:options=>({[category]:options?.requestedCategories?.includes(category)?[photo]:[]})});
  assert.equal(runtime.buildActiveFeed([category])[0].url,'external-fixture');
  assert.equal(runtime.refreshActiveFeed([category])[0].url,'external-fixture');
});

test('remote persistence keeps its own selection when the scheduler interleaves', async () => {
  const { createActiveCategoryDispatcher } = require('../config/activeCategories.js');
  const h = harness(), saved = [];
  for (const name of ['B', 'C']) {
    h.collections[name] = [{ url: `fixture-${name}`, title: name, category: name, rating: 8 }];
    h.state.searchKeywords[name] = [];
  }
  const remote = createActiveCategoryDispatcher({
    dispatchCommand: h.dispatcher.dispatchCommand,
    save: categories => saved.push(categories)
  });
  const select = category => ({ type: 'select-categories', payload: { categories: [category] } });
  const admin = remote(select('B'));
  const scheduler = h.dispatcher.dispatchCommand(select('C'));
  await Promise.all([admin, scheduler]);
  assert.equal(h.state.currentCategory, 'C');
  assert.deepEqual(saved, [['B']], 'scheduler must not replace the explicit restart selection');
});

test('missing or malformed selection receipts never persist an unrelated current selection', async () => {
  const { createActiveCategoryDispatcher } = require('../config/activeCategories.js');
  const saved = [];
  for (const result of [null, {}, { snapshot: { playback: { selectedCategories: ['B', 1] } } }]) {
    const remote = createActiveCategoryDispatcher({
      dispatchCommand: async () => result,
      getCategories: () => ['intervening scheduler selection'],
      save: categories => saved.push(categories)
    });
    await assert.rejects(remote({ type: 'select-categories', payload: { categories: ['B'] } }), /not confirmed/);
  }
  assert.deepEqual(saved, []);
});

test('an unconfirmed newer receipt prevents an older completion from persisting', async () => {
  const { createActiveCategoryDispatcher } = require('../config/activeCategories.js');
  const first = deferred(), saved = [];
  const remote = createActiveCategoryDispatcher({
    dispatchCommand: async command => {
      if (command.payload.categories[0] === 'A') {
        await first.promise;
        return { snapshot: { playback: { selectedCategories: ['A'] } } };
      }
      return {};
    },
    getCategories: () => ['unrelated'],
    save: categories => saved.push(categories)
  });
  const select = category => ({ type: 'select-categories', payload: { categories: [category] } });
  const older = remote(select('A'));
  await assert.rejects(remote(select('B')), /not confirmed/);
  first.resolve();
  await older;
  assert.deepEqual(saved, []);
});

test('late older remote completion cannot overwrite a newer persisted selection', async () => {
  const { createActiveCategoryDispatcher } = require('../config/activeCategories.js');
  const first = deferred(), saved = [];
  const remote = createActiveCategoryDispatcher({
    dispatchCommand: async command => {
      const selection = command.payload.categories;
      if (selection[0] === 'A') await first.promise;
      return { snapshot: { playback: { selectedCategories: selection } } };
    },
    save: categories => saved.push([...categories])
  });
  const select = category => ({ type: 'select-categories', payload: { categories: [category] } });
  const older = remote(select('A'));
  await remote(select('B'));
  first.resolve();
  await older;
  assert.deepEqual(saved, [['B']]);
});

test('the explicit selection, not an intervening schedule, survives an ordinary restart', async t => {
  const os = require('node:os');
  const { createActiveCategoryDispatcher, loadActiveCategories, saveActiveCategories } = require('../config/activeCategories.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-category-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'active.json'), h = harness();
  for (const name of ['B', 'C']) {
    h.collections[name] = [{ url: `fixture-${name}`, category: name, rating: 8 }];
    h.state.searchKeywords[name] = [];
  }
  const remote = createActiveCategoryDispatcher({
    dispatchCommand: h.dispatcher.dispatchCommand,
    save: categories => saveActiveCategories({ path: file, categories })
  });
  const select = category => ({ type: 'select-categories', payload: { categories: [category] } });
  await Promise.all([remote(select('B')), h.dispatcher.dispatchCommand(select('C'))]);
  assert.equal(h.state.currentCategory, 'C');
  assert.deepEqual(loadActiveCategories({ path: file, availableCategories: ['A','B','C'], fallbackCategory: 'A' }), ['B']);
});

test('overlapping selection writes have independent stages and leave an unrelated legacy stage alone', t => {
  const os = require('node:os');
  const { loadActiveCategories, saveActiveCategories } = require('../config/activeCategories.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-category-overlap-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir,'active.json'), legacy = file + '.tmp';
  fs.writeFileSync(legacy, 'another owner');
  let nested = false;
  const interleaved = {...fs, writeFileSync(stage, contents, options) {
    fs.writeFileSync(stage, contents, options);
    if (!nested) {
      nested = true;
      saveActiveCategories({path:file, categories:['B']});
    }
  }};
  saveActiveCategories({path:file, categories:['A'], fsImpl:interleaved});
  assert.deepEqual(loadActiveCategories({path:file,availableCategories:['A','B'],fallbackCategory:'A'}), ['A']);
  assert.equal(fs.readFileSync(legacy,'utf8'), 'another owner');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['active.json','active.json.tmp']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o666 & ~process.umask());
});

test('partial selection stage failure preserves the previous snapshot and cleans its own stage', t => {
  const os = require('node:os');
  const { saveActiveCategories } = require('../config/activeCategories.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-category-partial-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file=path.join(dir,'active.json');
  saveActiveCategories({path:file,categories:['A']});
  const before=fs.readFileSync(file);
  const failing={...fs,writeFileSync(stage,_contents,options) {
    fs.writeFileSync(stage,'partial',options); throw new Error('partial stage');
  }};
  assert.throws(()=>saveActiveCategories({path:file,categories:['B'],fsImpl:failing}),/partial stage/);
  assert.deepEqual(fs.readFileSync(file),before);
  assert.deepEqual(fs.readdirSync(dir),['active.json']);
});

test('rename failures remain uncertain: restart can observe either complete version', t => {
  const os = require('node:os');
  const { loadActiveCategories, saveActiveCategories } = require('../config/activeCategories.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-category-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'active.json');
  const load = () => loadActiveCategories({ path: file, availableCategories: ['A','B'], fallbackCategory: 'A' });
  saveActiveCategories({ path: file, categories: ['A'] });
  const before = { ...fs, renameSync() { throw new Error('before rename'); } };
  assert.throws(() => saveActiveCategories({ path: file, categories: ['B'], fsImpl: before }), /before rename/);
  assert.deepEqual(load(), ['A']);
  assert.deepEqual(fs.readdirSync(dir), ['active.json']);
  const after = { ...fs, renameSync(from, to) { fs.renameSync(from, to); throw new Error('after rename'); } };
  assert.throws(() => saveActiveCategories({ path: file, categories: ['B'], fsImpl: after }), /after rename/);
  assert.deepEqual(load(), ['B']);
  assert.deepEqual(fs.readdirSync(dir), ['active.json']);
});

test('failed newer dispatch does not suppress a successful older explicit selection', async () => {
  const { createActiveCategoryDispatcher } = require('../config/activeCategories.js');
  const first = deferred(), saved = [];
  const remote = createActiveCategoryDispatcher({
    dispatchCommand: async command => {
      if (command.payload.categories[0] === 'B') throw new Error('not dispatched');
      await first.promise;
      return { snapshot: { playback: { selectedCategories: ['A'] } } };
    },
    save: categories => saved.push([...categories])
  });
  const select = category => ({ type: 'select-categories', payload: { categories: [category] } });
  const older = remote(select('A'));
  await assert.rejects(remote(select('B')), /not dispatched/);
  first.resolve();
  await older;
  assert.deepEqual(saved, [['A']]);
});

test('active-list snapshots omit discovery bookkeeping without changing frame or source', () => {
  const {publicSnapshot}=require('./snapshot.js');
  const row=Object.freeze({url:'sample',title:'Sample',author:'Artist',category:'A',source:'test',
    rating:8,loved:true,orientation:'portrait',width:100,height:200,cropPercent:40,cropPositionY:60,
    preventPairing:true,createTime:'2026-01-02T00:00:00Z',id:'internal-id',queryKeyword:'forest',
    unknownExtension:'not sent',addedAt:'2026-01-01',mimeType:'image/jpeg',isRain:false,isCloudy:false,isSnowy:false,isNight:false,isSunny:true});
  const state=Object.freeze({photosList:Object.freeze([row]),activePhoto:row,currentFrame:Object.freeze({primary:row})});
  const result=publicSnapshot(state),list=result.photosList[0];
  for(const key of ['id','queryKeyword','addedAt','mimeType','isRain','isCloudy','isSnowy','isNight','isSunny'])
    assert.equal(Object.hasOwn(list,key),false,key);
  for(const key of ['url','title','author','category','source','rating','loved','orientation','width','height','cropPercent','cropPositionY','preventPairing','createTime'])
    assert.deepEqual(list[key],row[key],key);
  assert.equal(Object.hasOwn(result,'activePhoto'),false);assert.equal(result.currentFrame.primary,row);
  assert.equal(state.photosList[0],row);assert.equal(row.id,'internal-id');
  assert.equal(Object.hasOwn(list,'unknownExtension'),false);
});

test('created local pool names remain distinct through the dispatcher', async () => {
  const h = harness({ commitPoolCreation() {}, runCrawler() {} });
  h.collections['Liminal Spaces'] = [{ url: 'synthetic:plural', rating: 8 }];
  await h.dispatcher.dispatchCommand({ type: 'add-pool', payload: { name: 'Liminal Space', keywords: ['synthetic'] } });
  assert.ok(Object.hasOwn(h.collections, 'Liminal Space'));
  h.collections['Liminal Space'].push({ url: 'synthetic:singular', rating: 8 });
  for (const category of ['Liminal Space', 'Liminal Spaces']) {
    const result = await h.dispatcher.dispatchCommand({ type: 'select-categories', payload: { categories: [category] } });
    assert.equal(h.state.currentCategory, category);
    assert.deepEqual(result.snapshot.playback.selectedCategories, [category]);
  }
});


test('public current-frame snapshots omit duplicate flat photo aliases', () => {
  const {publicSnapshot}=require('./snapshot.js');
  const row=Object.freeze({url:'/api/google-photos/media/synthetic',googleBaseUrl:'fixture-secret',rating:8});
  const original=Object.freeze({activePhoto:row,activeSecondPhoto:row,
    currentFrame:Object.freeze({primary:row,secondary:row}),photosList:Object.freeze([row])});
  const out=publicSnapshot(original);
  assert.equal(Object.hasOwn(out,'activePhoto'),false);
  assert.equal(Object.hasOwn(out,'activeSecondPhoto'),false);
  assert.equal(out.currentFrame.primary.url,row.url);
  assert.equal(out.currentFrame.secondary.rating,8);
  assert.equal(Object.hasOwn(out.currentFrame.primary,'googleBaseUrl'),false);
  assert.equal(Object.hasOwn(out.currentFrame.secondary,'googleBaseUrl'),false);
  assert.equal(original.activePhoto,row);
  assert.equal(row.googleBaseUrl,'fixture-secret');
});
