const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { initializeManualFeedStore } = require('./manualFeedStore.js');
const { createManualFeedService } = require('./manualFeedService.js');

const request = () => ({ requestId: '75f2a975-826c-4cb2-8813-f30c94ff7031', name: 'Personal set',
  members: [{ source: 'local', id: 'l1' }, { source: 'google', id: 'g1' }] });
const sourceOwners = () => ({
  local: { status: 'available', collections: { Scenic: [{ localReferenceId: 'l1', url: 'local', comment: 'PRIVATE' }] } },
  google: { status: 'available', items: [{ id: 'g1', url: 'signed-secret' }] }
});
// Existing service journeys use a real preview and retain its token for exact retries.
const reviewedRequests = new WeakMap();
const createReviewed = (service, input) => {
  let revisions = reviewedRequests.get(service);
  if (!revisions) { revisions = new Map(); reviewedRequests.set(service, revisions); }
  if (!revisions.has(input.requestId)) revisions.set(input.requestId, service.preview(input).revision);
  return service.create({ ...input, expected: revisions.get(input.requestId) });
};
const fixture = t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = initializeManualFeedStore(db);
  let owners = sourceOwners(), reads = 0, collectionConfirmed = true;
  const service = createManualFeedService({ store, observeOwners: () => { reads++; return owners; }, confirmLocalReference:()=>true, confirmLocalCollection:()=>collectionConfirmed });
  return { db, store, service, update: value => { owners = value; }, reads: () => reads, confirmCollection: value => { collectionConfirmed=value; } };
};

test('preview and create use source-qualified members, disabled default and no private rows', t => {
  const f = fixture(t), input = request(), before = structuredClone(input);
  const preview = f.service.preview(input);
  assert.equal(preview.canCreate, true);
  assert.deepEqual(preview.members.map(row => row.status), ['resolved', 'resolved']);
  assert(!JSON.stringify(preview).includes('PRIVATE'));
  assert(!JSON.stringify(preview).includes('signed-secret'));
  const created = createReviewed(f.service, input);
  assert.equal(created.playbackEnabled, false);
  assert.deepEqual(f.store.read(created.id).members, input.members);
  assert.deepEqual(input, before);
});

test('a recycled local ID between preview and create is refused without a store change', t => {
  const f = fixture(t), input = request();
  const sentinel = createReviewed(f.service, { ...input, requestId: '1d850243-3496-41ed-872b-33845b0980e2', name: 'Sentinel' });
  const before = f.store.readPlaybackControl(sentinel.id).revision;
  const preview = f.service.preview(input);
  assert.equal(preview.canCreate, true);
  assert.equal(preview.members[0].status, 'resolved');
  const replacement = sourceOwners();
  replacement.local.collections.Scenic[0].url = 'different-row';
  f.update(replacement);
  assert.equal(f.store.readPlaybackControl(sentinel.id).revision, before, 'source replacement is not a store mutation');
  assert.throws(() => f.service.create({...input, expected:preview.revision}), {code:'preview-conflict'});
  assert.equal(replacement.local.collections.Scenic[0].url, 'different-row');
  assert.equal(f.store.list().feeds.length, 1, 'only the original sentinel feed remains');
});

test('local preview observation is opaque, ordered and conservatively detects unrelated source changes', t => {
  const f = fixture(t), input = request(), owners = sourceOwners();
  owners.local.collections.Other = [{localReferenceId:'l2',url:'private-other',comment:'private second'}];
  f.update(owners);
  const expanded = {...input,members:[input.members[0],{source:'local',id:'l2'},input.members[1]]};
  const preview = f.service.preview(expanded);
  assert.equal(preview.canCreate,true); assert(!JSON.stringify(preview).includes('private-other'));
  assert(!JSON.stringify(preview).includes('private second')); assert(!JSON.stringify(preview).includes('signed-secret'));
  const reordered={...expanded,members:[expanded.members[1],expanded.members[0],expanded.members[2]]};
  assert.throws(()=>f.service.create({...reordered,expected:preview.revision}),{code:'preview-conflict'});
  const mixedOrder={...expanded,members:[expanded.members[2],expanded.members[0],expanded.members[1]]};
  assert.throws(()=>f.service.create({...mixedOrder,expected:preview.revision}),{code:'preview-conflict'});
  assert.equal(f.store.list().feeds.length,0,'a token cannot authorize reordered local or mixed membership');
  const changed = structuredClone(owners); changed.local.collections.Other[0].comment = 'changed'; f.update(changed);
  assert.throws(()=>f.service.create({...expanded,expected:preview.revision}),{code:'preview-conflict'});
  assert.equal(f.store.list().feeds.length,0);
  f.update(owners);
  const created=f.service.create({...expanded,expected:preview.revision});
  assert.deepEqual(f.store.read(created.id).members,expanded.members);
  f.update({});
  assert.equal(f.service.create({...expanded,expected:preview.revision}).reconciled,true,'committed retry needs no owner observation');
});

test('a local preview token cannot be forged or reused after store-owner restart for a new request', t => {
  const f=fixture(t),input=request(),preview=f.service.preview(input),pieces=preview.revision.split('.');
  assert.equal(pieces.length,3);assert.match(pieces[1],/^[a-f0-9]{64}$/);assert.match(pieces[2],/^[a-f0-9]{64}$/);
  for (const tampered of [pieces[0]+'.'+('0'.repeat(64))+'.'+pieces[2],pieces[0]+'.'+pieces[1]+'.'+('0'.repeat(64))]) {
    assert.throws(()=>f.service.create({...input,expected:tampered}),{code:'preview-conflict'});
  }
  assert.throws(()=>f.service.create({...input,expected:pieces[0]}),{code:'invalid'});
  const restarted=createManualFeedService({store:initializeManualFeedStore(f.db),observeOwners:sourceOwners});
  assert.throws(()=>restarted.create({...input,expected:preview.revision}),{code:'preview-conflict'});
  assert.equal(f.store.list().feeds.length,0);
});

test('byte-equivalent source ABA remains indistinguishable to the local preview observation', t => {
  const f=fixture(t),input=request(),original=sourceOwners(),preview=f.service.preview(input);
  const changed=structuredClone(original); changed.local.collections.Scenic[0].url='different-row'; f.update(changed);
  assert.throws(()=>f.service.create({...input,expected:preview.revision}),{code:'preview-conflict'});
  f.update(structuredClone(original));
  assert.equal(f.service.create({...input,expected:preview.revision}).reconciled,false,'a returned value cannot prove no intervening change');
});

test('unsafe local owner values fail closed without invoking getters', t => {
  const cases = [
    row => Object.defineProperty(row,'unsafe',{enumerable:true,get(){throw new Error('getter must not run');}}),
    row => {row.unsafe=undefined;}, row => {row.unsafe=NaN;}, row => {row.unsafe=-0;},
    row => {row.unsafe=1n;}, row => {row.unsafe=9007199254740992;}, row => {row.unsafe=row;}, row => {row.unsafe=new Date();},
    row => {row.unsafe=new Array(1000001);}, row => {row.unsafe='x'.repeat(16000001);},
    row => {let item=row;for(let i=0;i<300;i++){item.unsafe={};item=item.unsafe;}},
    row => {const shared={value:1}; row.first=shared;row.second=shared;},
    row => {row.unsafe=new Proxy({value:1},{});}
  ];
  for (const mutate of cases) {
    const f=fixture(t),owners=sourceOwners();mutate(owners.local.collections.Scenic[0]);f.update(owners);
    const preview=f.service.preview(request());
    assert.equal(preview.canCreate,false);assert.equal(preview.reason,'owner-unavailable');
    assert.equal(f.store.list().feeds.length,0);
  }
});

test('local owner envelope getters and revoked proxies fail closed without invocation', t => {
  for (const property of ['local','status','collections']) {
    const f=fixture(t),owners=sourceOwners(),target=property==='local' ? owners : owners.local;
    Object.defineProperty(target,property,{enumerable:true,get(){throw new Error('owner getter must not run');}});
    f.update(owners);
    const preview=f.service.preview(request());
    assert.equal(preview.canCreate,false);assert.equal(preview.reason,'owner-unavailable');
  }
  const f=fixture(t),owners=sourceOwners(), proxy=Proxy.revocable({},{});
  proxy.revoke();owners.local.collections=proxy.proxy;f.update(owners);
  const preview=f.service.preview(request());
  assert.equal(preview.canCreate,false);assert.equal(preview.reason,'owner-unavailable');
});

test('creation re-observes current source after preview and rolls back on missing or ambiguous identity', t => {
  for (const scenario of ['missing', 'ambiguous', 'unavailable']) {
    const f = fixture(t), input = request();
    const preview = f.service.preview(input);
    assert.equal(preview.canCreate, true);
    const owners = sourceOwners();
    if (scenario === 'missing') owners.local.collections.Scenic = [{ localReferenceId: 'different', url: 'local' }];
    if (scenario === 'ambiguous') owners.local.collections.Other = [{ localReferenceId: 'l1' }];
    if (scenario === 'unavailable') owners.google.status = 'unknown';
    f.update(owners);
    assert.throws(() => f.service.create({...input, expected:preview.revision}), { code: 'unresolved-members' });
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
  }
});

test('pool inventory unavailable or colliding names fail closed without modifying membership', t => {
  const f = fixture(t), input = request(), original = f.service.preview(input);
  f.update({ local: { status: 'unknown' }, google: { status: 'available', items: [{ id: 'g1' }] } });
  assert.equal(f.service.preview(input).reason, 'owner-unavailable');
  assert.throws(() => f.service.create({...input,expected:original.revision}), { code: 'owner-unavailable' });
  f.update(sourceOwners());
  for (const name of [' scenic ', 'ＳＣＥＮＩＣ', 'Google Photos']) {
    assert.equal(f.service.preview({ ...input, name }).reason, 'name-conflict');
    assert.throws(() => f.service.create({...input,name,expected:original.revision}), { code: 'name-conflict' });
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});

test('identical committed retry reconciles even after sources become unavailable', t => {
  const f = fixture(t), input = request(), created = createReviewed(f.service, input), reads = f.reads();
  f.update({});
  assert.deepEqual(createReviewed(f.service, input), { ...created, reconciled: true });
  assert.equal(f.reads(), reads, 'committed retry does not ask an unavailable source');
  assert.throws(() => createReviewed(f.service, { ...input, name: 'Changed' }), /conflicts/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 1);
});

test('validator failure and non-synchronous validation roll back the entire new create', t => {
  const f = fixture(t), input = request();
  assert.throws(() => f.store.create(input, () => false), /validation failed/);
  assert.throws(() => f.store.create(input, () => Promise.resolve(true)), /validation failed/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feed_members').get().n, 0);
});

test('rejected asynchronous create validator is contained and inserts nothing', async t => {
  const f = fixture(t);
  assert.throws(() => f.store.create(request(), () => Promise.reject(new Error('private'))), /validation failed/);
  await new Promise(setImmediate);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});

test('lost acknowledgement after actual commit reconciles without re-reading unavailable sources', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const failure = new Error('injected lost response');
  let failCommit = false, owners = sourceOwners(), reads = 0;
  const adapter = {
    prepare: db.prepare.bind(db),
    exec(sql) {
      const result = db.exec(sql);
      if (sql === 'COMMIT' && failCommit) { failCommit = false; throw failure; }
      return result;
    }
  };
  const store = initializeManualFeedStore(adapter);
  const service = createManualFeedService({ store, observeOwners: () => { reads++; return owners; }, confirmLocalCollection:()=>true });
  const reviewed = { ...request(), expected: service.preview(request()).revision };
  failCommit = true;
  assert.throws(() => service.create(reviewed), error => error === failure);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 1);
  owners = {};
  const readCount = reads, recovered = service.create(reviewed);
  assert.equal(recovered.reconciled, true);
  assert.equal(reads, readCount);
  assert.deepEqual(store.read(recovered.id).members, request().members);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 1);
});

test('a storage adapter that skips validation fails the stale-source oracle', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = initializeManualFeedStore(db);
  let owners = sourceOwners();
  const insecure = { withCreatePreview: store.withCreatePreview, create: input => store.create(input, () => true) };
  const service = createManualFeedService({ store: insecure, observeOwners: () => owners });
  assert.equal(service.preview(request()).canCreate, true);
  owners = { ...owners, local: { status: 'available', collections: { Scenic: [] } } };
  const safeOracle = () => assert.throws(() => createReviewed(service, request()), { code: 'unresolved-members' });
  assert.throws(safeOracle, assert.AssertionError, 'the oracle detects a disabled revalidation seam');
});

test('list exposes bounded summaries and read re-observes missing members without leaking source rows', t => {
  const f = fixture(t), created = createReviewed(f.service, request());
  const summary = f.service.list();
  assert.deepEqual(summary, { feeds: [{ id: created.id, name: created.name, playbackEnabled: false, memberCount: 2 }], complete: true });
  assert(!JSON.stringify(summary).includes('g1'));
  assert(!JSON.stringify(summary).includes('PRIVATE'));
  const owners = sourceOwners();
  owners.local.collections.Renamed = owners.local.collections.Scenic;
  delete owners.local.collections.Scenic;
  owners.google.items = [];
  f.update(owners);
  const result = f.service.read(created.id);
  assert.deepEqual(result.members.map(row => row.status), ['resolved', 'missing']);
  assert.equal(result.members[0].observation.pool, 'Renamed');
  assert(!JSON.stringify(result).includes('PRIVATE'));
  assert(!JSON.stringify(result).includes('signed-secret'));
  f.update({});
  assert.deepEqual(f.service.read(created.id).members.map(row => row.status), ['unavailable', 'unavailable']);
  assert.equal(f.service.read('unknown'), null);
});

test('Google-scope observations resolve only exact current owner rows, preserving order and privacy', t => {
  const f = fixture(t);
  const owners = sourceOwners();
  owners.google.items = [
    { id: 'g1', url: '/api/google-photos/media/g1?w=100', secret: 'PRIVATE' },
    { id: 'g2', url: '/api/google-photos/media/g2?w=200', secret: 'PRIVATE' }
  ];
  f.update(owners);
  const observations = [
    { scope: 'google-cache', url: owners.google.items[1].url },
    { scope: 'google-cache', url: owners.google.items[0].url }
  ];
  const refs = f.service.resolveGoogleSelection({ observations });
  assert.deepEqual(refs, [{ source: 'google', id: 'g2' }, { source: 'google', id: 'g1' }]);
  assert(!JSON.stringify(refs).includes('PRIVATE'));
  assert(!JSON.stringify(refs).includes('/api/'));
  assert.deepEqual(observations.map(item => item.url), owners.google.items.map(item => item.url).reverse());
});

test('Google selection refuses stale, ambiguous, duplicate, mixed and unavailable sources', t => {
  const f = fixture(t);
  const owners = sourceOwners();
  owners.google.items = [{ id: 'g1', url: '/api/google-photos/media/g1?w=100' }];
  f.update(owners);
  const observation = { scope: 'google-cache', url: owners.google.items[0].url };
  for (const value of [null, {}, { observations: [] }, { observations: Array(201).fill(observation) },
    { observations: [{ ...observation, scope: 'local:Scenic' }] },
    { observations: [{ ...observation, extra: true }] }]) {
    assert.throws(() => f.service.resolveGoogleSelection(value), { code: 'invalid' });
  }
  for (const observations of [[observation, observation],
    [{ ...observation, url: '/api/google-photos/media/g1?w=999' }],
    [{ ...observation, url: '/api/google-photos/media/%ZZ' }],
    [{ ...observation, url: 'https://lh3.googleusercontent.com/secret' }]]) {
    assert.throws(() => f.service.resolveGoogleSelection({ observations }), { code: 'unresolved-members' });
  }
  owners.google.items = Array.from({ length: 2000 }, () => ({ id: 'g1', url: observation.url }));
  assert.throws(() => f.service.resolveGoogleSelection({ observations: [observation] }), { code: 'unresolved-members' });
  owners.google.items = [{ id: '', url: observation.url }];
  assert.throws(() => f.service.resolveGoogleSelection({ observations: [observation] }), { code: 'owner-unavailable' });
  f.update({ google: { status: 'unknown', items: [] } });
  assert.throws(() => f.service.resolveGoogleSelection({ observations: [observation] }), { code: 'owner-unavailable' });
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});

test('enabled Google manual feed projects stable membership into the real dispatcher without modifying owners', async t => {
  const {randomUUID}=require('node:crypto');
  const {createDomainDispatcher}=require('../domain/dispatch.js');
  const {publicSnapshot}=require('../domain/snapshot.js');
  const f=fixture(t),beforeOwners=sourceOwners();
  beforeOwners.google.items=[
    {id:'g1',url:'/api/google-photos/media/g1?w=100',title:'First',rating:8,googleBaseUrl:'PRIVATE-PROVIDER'},
    {id:'g2',url:'/api/google-photos/media/g2?w=100',title:'Second',rating:8}
  ];
  f.update(beforeOwners);const untouched=structuredClone(beforeOwners);
  const input={requestId:randomUUID(),name:'Fixture set',members:[{source:'google',id:'g2'},{source:'google',id:'g1'}]};
  const made=createReviewed(f.service, input), disabled=createReviewed(f.service, {...input,requestId:randomUUID(),name:'Another set'});
  f.db.prepare('UPDATE manual_feeds SET playback_enabled=1 WHERE id=?').run(made.id);
  const snapshot=f.service.playbackSnapshot(),category='manual:'+made.id;
  assert.deepEqual(Object.keys(snapshot.collections),[category]);
  assert.equal(snapshot.availability[category],'resolved');
  assert.deepEqual(snapshot.collections[category].map(row=>row.id),['g2','g1']);
  assert.equal(snapshot.collections['manual:'+disabled.id],undefined);
  assert.deepEqual(beforeOwners,untouched);
  const localPhoto={url:'local',title:'Local',rating:8,category:'Scenic'};
  const state={currentCategory:'Scenic',photosList:[localPhoto],activePhoto:localPhoto,widgets:{},poolPolicies:{},searchKeywords:{},feedConfigs:{},excludedKeywords:[]};
  const collections={Scenic:[localPhoto]}, original=structuredClone(collections);
  const dispatcher=createDomainDispatcher({state,collections,io:{emit(){}},persistCollections(){},
    getRuntimeContext:()=>({externalCollections:f.service.playbackSnapshot().collections})});
  await dispatcher.dispatchCommand({type:'select-categories',payload:{categories:[category]}},{rng:()=>0});
  assert.equal(state.currentCategory,category);
  assert(['g1','g2'].some(id=>state.activePhoto.url.startsWith('/api/google-photos/media/'+id)));
  assert.deepEqual(collections,original);
  assert(!JSON.stringify(publicSnapshot(state)).includes('PRIVATE-PROVIDER'));
  beforeOwners.google.items[0].url='/api/google-photos/media/g1?w=200';
  assert.equal(f.service.playbackSnapshot().collections[category][1].url,'/api/google-photos/media/g1?w=200');
});

test('unavailable, missing, ambiguous or malformed members never become a partial manual feed', t => {
  const {randomUUID}=require('node:crypto'), f=fixture(t);
  const owners=sourceOwners();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'},{id:'g2',url:'/api/google-photos/media/g2?w=100'}];
  f.update(owners);
  const input={requestId:randomUUID(),name:'Fixture set',members:[{source:'google',id:'g1'},{source:'google',id:'g2'}]};
  const {id}=createReviewed(f.service, input), category='manual:'+id;
  f.db.prepare('UPDATE manual_feeds SET playback_enabled=1 WHERE id=?').run(id);
  for(const google of [
    {status:'unavailable'},
    {status:'available',items:[owners.google.items[0]]},
    {status:'available',items:[...owners.google.items,owners.google.items[0]]},
    {status:'available',items:[owners.google.items[0],{id:'g2',url:'https://invalid.example/'}]}
  ]) {
    f.update({...owners,google});
    const result=f.service.playbackSnapshot();
    assert.deepEqual(result.collections[category],[]);assert.equal(result.availability[category],'unavailable');
  }
  f.update(owners);
  f.db.prepare("UPDATE manual_feed_members SET source='local',source_id='l1' WHERE feed_id=? AND ordinal=1").run(id);
  assert.deepEqual(f.service.playbackSnapshot().collections[category].map(row=>row.url),['/api/google-photos/media/g1?w=100','local']);
  const withoutLocal=structuredClone(owners); withoutLocal.local.collections.Scenic=[]; f.update(withoutLocal);
  assert.deepEqual(f.service.playbackSnapshot().collections[category],[]);
  owners.local.collections[category]=[];f.update(owners);
  assert.throws(()=>f.service.playbackSnapshot(),/inventory unavailable/);
});

test('incomplete or invalid playback inventory fails closed, and empty inventory never reads sources', () => {
  const unavailable=createManualFeedService({store:{readEnabled:()=>{throw new Error('incomplete');}},observeOwners:()=>assert.fail('must not read')});
  assert.throws(()=>unavailable.playbackSnapshot(),/incomplete/);
  const empty=createManualFeedService({store:{readEnabled:()=>[]},observeOwners:()=>assert.fail('must not read')});
  assert.deepEqual(empty.playbackSnapshot(),{collections:{},availability:{}});
});

test('playback inventory rejects disabled or malformed feeds before resolving sources', () => {
  const id='00000000-0000-4000-8000-000000000001';
  const feed={id,playbackEnabled:false,members:[{source:'google',id:'g1'}]};
  for (const inventory of [[feed], [null], [{...feed,playbackEnabled:undefined}]]) {
    const service=createManualFeedService({store:{readEnabled:()=>inventory},observeOwners:()=>assert.fail('must not read')});
    assert.throws(()=>service.playbackSnapshot(),/inventory unavailable/);
  }
});

test('explicit enable revalidates Google ownership; disable remains available when the source fails', t => {
  const {randomUUID}=require('node:crypto'),f=fixture(t),owners=sourceOwners();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'}];f.update(owners);
  const made=createReviewed(f.service, {requestId:randomUUID(),name:'Fixture set',members:[{source:'google',id:'g1'}]});
  const original=f.service.readPlaybackControl(made.id);assert.equal(original.enabled,false);
  f.update({...owners,google:{status:'unavailable'}});
  assert.throws(()=>f.service.setPlaybackControl(made.id,true,original.revision),{code:'unresolved-members'});
  assert.equal(f.service.readPlaybackControl(made.id).enabled,false);
  f.update(owners);
  const enabled=f.service.setPlaybackControl(made.id,true,original.revision);assert.equal(enabled.enabled,true);
  f.update({...owners,google:{status:'unavailable'}});
  assert.equal(f.service.playbackSnapshot().availability['manual:'+made.id],'unavailable');
  const disabled=f.service.setPlaybackControl(made.id,false,enabled.revision);assert.equal(disabled.enabled,false);
  assert.deepEqual(f.service.playbackSnapshot().collections,{});
});

test('selected playback loads only requested enabled feed and leaves others explicitly not loaded', t => {
  const {randomUUID}=require('node:crypto'),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db);
  let sourceReads=0, skippedReads=0;
  const google={status:'available',items:[{id:'g1',url:'/api/google-photos/media/g1?w=100'}]};
  const service=createManualFeedService({store,observeOwners:options=>{
    if(options?.skipGoogle){skippedReads++;return {local:{status:'available',collections:{A:[]}},google:{status:'unavailable'}};}
    sourceReads++;return {local:{status:'available',collections:{A:[]}},google};
  }});
  const input={requestId:randomUUID(),name:'First',members:[{source:'google',id:'g1'}]};
  const first=createReviewed(service, input),second=createReviewed(service, {...input,requestId:randomUUID(),name:'Second'});
  db.exec('UPDATE manual_feeds SET playback_enabled=1');sourceReads=0;
  let result=service.playbackSnapshot([second.id]);
  assert.equal(result.availability['manual:'+second.id],'resolved');
  assert.equal(result.availability['manual:'+first.id],'not-loaded');
  assert.deepEqual(result.collections['manual:'+first.id],[]);
  assert.equal(result.collections['manual:'+second.id][0].id,'g1');assert.equal(sourceReads,1);
  result=service.playbackSnapshot([]);
  assert.equal(result.availability['manual:'+first.id],'not-loaded');
  assert.equal(result.availability['manual:'+second.id],'not-loaded');
  assert.equal(sourceReads,1);assert.equal(skippedReads,1);
  result=service.playbackSnapshot([first.id,second.id]);
  assert.equal(result.availability['manual:'+first.id],'resolved');
  assert.equal(result.availability['manual:'+second.id],'resolved');
  assert.equal(sourceReads,2);
  assert.equal(service.playbackSnapshot().availability['manual:'+first.id],'resolved');
});

test('a quiescent source-and-membership backup restores playback without changing later originals', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { backup } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-feed-recovery-'));
  const source = path.join(dir, 'source.json'), sourceBackup = path.join(dir, 'source-backup.json');
  const livePath = path.join(dir, 'live.sqlite'), backupPath = path.join(dir, 'backup.sqlite'), restoredPath = path.join(dir, 'restored.sqlite');
  for (const file of [source, sourceBackup, livePath, backupPath, restoredPath]) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const live = new DatabaseSync(livePath);
  let copy, restored;
  t.after(() => {
    restored?.close(); copy?.close(); live.close();
    fs.rmSync(dir, { recursive:true, force:true });
  });
  live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
  const photo = (id, rating) => ({ id, url:`/api/google-photos/media/${id}?w=100`, rating, loved:true });
  const writeSource = rows => fs.writeFileSync(source, JSON.stringify(rows));
  const observe = file => () => ({
    local:{ status:'available', collections:{Scenic:[]} },
    google:{ status:'available', items:JSON.parse(fs.readFileSync(file, 'utf8')) }
  });
  writeSource([photo('g1', 8)]);
  const owner = createManualFeedService({ store:initializeManualFeedStore(live), observeOwners:observe(source) });
  const input = { ...request(), members:[{source:'google',id:'g1'}] };
  const first = createReviewed(owner, input);
  owner.setPlaybackControl(first.id, true, owner.readPlaybackControl(first.id).revision);
  const key = `manual:${first.id}`;
  assert.equal(owner.playbackSnapshot([first.id]).availability[key], 'resolved');

  // The fixture has no source or DB writer between these two snapshot operations.
  fs.copyFileSync(source, sourceBackup);
  await backup(live, backupPath);
  writeSource([photo('g2', 6)]);
  const later = createReviewed(owner, { ...input, requestId:'1d850243-3496-41ed-872b-33845b0980e2', name:'Later set', members:[{source:'google',id:'g2'}] });

  copy = new DatabaseSync(backupPath);
  await backup(copy, restoredPath);
  restored = new DatabaseSync(restoredPath);
  assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const restoredStore = initializeManualFeedStore(restored);
  const recovered = createManualFeedService({ store:restoredStore, observeOwners:observe(sourceBackup) });
  const playback = recovered.playbackSnapshot([first.id]);
  assert.equal(playback.availability[key], 'resolved');
  assert.equal(playback.collections[key][0].id, 'g1');
  assert.equal(playback.collections[key][0].rating, 8);
  assert.equal(playback.collections[key][0].loved, true);
  assert.equal(recovered.read(later.id), null, 'the earlier backup must not include later writes');
  assert.equal(owner.read(later.id).name, 'Later set', 'restoring elsewhere must not change the original');

  const mismatched = createManualFeedService({ store:restoredStore, observeOwners:observe(source) }).playbackSnapshot([first.id]);
  assert.equal(mismatched.availability[key], 'unavailable');
  assert.deepEqual(mismatched.collections[key], [], 'mismatched sources must not substitute another image');
  for (const file of [source, sourceBackup, livePath, backupPath, restoredPath]) {
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  }
});

test('rename preserves identity, members and playback and creation retry reports the current state', t => {
  const f = fixture(t), input = request(), created = createReviewed(f.service, input);
  const control = f.store.readPlaybackControl(created.id);
  f.store.setPlaybackControl(created.id, true, control.revision, () => true);
  const revision = f.service.readPlaybackControl(created.id).revision;
  const before = f.store.read(created.id);
  const renamed = f.service.rename(created.id, '  Ｎew name  ', revision);
  assert.equal(renamed.name, 'New name');
  assert.notEqual(renamed.revision, revision);
  const after = f.store.read(created.id);
  assert.deepEqual(after, { ...before, name:'New name' });
  assert.deepEqual(createReviewed(f.service, input), { id:created.id, name:'New name', playbackEnabled:true, reconciled:true });
  assert.throws(() => f.service.rename(created.id, 'Stale name', revision), { code:'playback-conflict' });
  assert.deepEqual(f.store.read(created.id), after);
});

test('rename refuses invalid, occupied and uncheckable names without touching membership', t => {
  const f = fixture(t), created = createReviewed(f.service, request());
  const input2 = { ...request(), requestId:'1d850243-3496-41ed-872b-33845b0980e2', name:'Another set' };
  createReviewed(f.service, input2);
  const revision = f.service.readPlaybackControl(created.id).revision;
  const before = f.store.read(created.id);
  for (const value of ['', 'x'.repeat(81), 'line\nbreak']) {
    assert.throws(() => f.service.rename(created.id, value, revision), { code:'invalid' });
  }
  for (const value of [' scenic ', 'Ｇoogle Photos', 'ANOTHER SET']) {
    assert.throws(() => f.service.rename(created.id, value, revision), { code:'name-conflict' });
  }
  f.update({local:{status:'unknown'},google:{status:'unknown'}});
  assert.throws(() => f.service.rename(created.id, 'New label', revision), { code:'owner-unavailable' });
  assert.deepEqual(f.store.read(created.id), before);
});

test('a lost rename acknowledgement leaves the new name and rejects the stale revision', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  let loseCommit = false;
  const adapter = { prepare:db.prepare.bind(db), exec(sql) {
    const value = db.exec(sql);
    if (sql === 'COMMIT' && loseCommit) { loseCommit = false; throw new Error('lost acknowledgement'); }
    return value;
  } };
  const store = initializeManualFeedStore(adapter);
  const service = createManualFeedService({ store, observeOwners:sourceOwners, confirmLocalCollection:()=>true });
  const created = createReviewed(service, request()), revision = service.readPlaybackControl(created.id).revision;
  loseCommit = true;
  assert.throws(() => service.rename(created.id, 'New label', revision), /lost acknowledgement/);
  assert.equal(store.read(created.id).name, 'New label');
  assert.throws(() => service.rename(created.id, 'New label', revision), { code:'playback-conflict' });
  assert.deepEqual(store.read(created.id).members, request().members);
});

test('append rechecks Google identity and preserves source metadata without requiring existing bytes', t => {
  const f=fixture(t), owners=sourceOwners(), made=createReviewed(f.service, request());
  owners.google.items.push({id:'g2',url:'/api/google-photos/media/g2?w=100',rating:9,comment:'PRIVATE'});
  f.update(owners);const before=structuredClone(owners), rev=f.service.readPlaybackControl(made.id).revision;
  const result=f.service.append(made.id,[{source:'google',id:'g2'}],rev);
  assert.equal(result.total,3);assert.deepEqual(owners,before);
  assert.deepEqual(f.store.read(made.id).members,[...request().members,{source:'google',id:'g2'}]);
  const duplicate={id:'g3',url:'/api/google-photos/media/g3?w=100'};
  for(const bad of [
    {...owners,google:{status:'unavailable'}},
    {...owners,google:{status:'available',items:[...owners.google.items,duplicate,duplicate]}},
    {...owners,google:{status:'available',items:[...owners.google.items,{id:'g3',url:'https://example.invalid/g3'}]}}
  ]) {
    f.update(bad);
    assert.throws(()=>f.service.append(made.id,[{source:'google',id:'g3'}],result.revision),{code:'unresolved-members'});
  }
  assert.equal(f.store.read(made.id).members.length,3);
});

test('removing a feed reference does not read or alter unavailable photo sources', t => {
  const f=fixture(t),made=createReviewed(f.service, request()),before=f.store.read(made.id),revision=f.service.readPlaybackControl(made.id).revision,reads=f.reads();
  f.update({local:{status:'unavailable'},google:{status:'unavailable'}});
  const result=f.service.removeMembers(made.id,[{source:'google',id:'g1'}],revision);
  assert.equal(result.removed,1);assert.equal(result.total,1);assert.equal(f.reads(),reads);
  assert.deepEqual(f.store.read(made.id),{...before,members:[{source:'local',id:'l1'}]});
});

test('moving a feed reference requires no provider access and preserves unrelated metadata', t => {
  const f=fixture(t),made=createReviewed(f.service, request()),before=f.store.read(made.id),revision=f.service.readPlaybackControl(made.id).revision,reads=f.reads();
  f.update({local:{status:'unavailable'},google:{status:'unavailable'}});
  const result=f.service.moveMember(made.id,{source:'google',id:'g1'},1,revision);
  assert.equal(result.from,2);assert.equal(result.position,1);assert.equal(f.reads(),reads);
  assert.deepEqual(f.store.read(made.id),{...before,members:[before.members[1],before.members[0]]});
});


test('saved-feed visibility fails closed on unavailable sources and evaluator failure without changing storage', async t => {
  const {randomUUID}=require('node:crypto'), db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db);
  let owners={local:{status:'available',collections:{}},google:{status:'available',items:[
    {id:'g1',url:'/api/google-photos/media/g1?w=100',rating:1},
    {id:'g2',url:'/api/google-photos/media/g2?w=100',rating:5}]}};
  let observations=0, evaluate=rows=>({count:rows.filter(row=>row.rating!==1).length,reasons:{rating:1}});
  const service=createManualFeedService({store,observeOwners:()=>{observations++;return owners;},previewVisibility:(_id,rows)=>evaluate(rows),confirmLocalCollection:()=>true});
  const made=createReviewed(service, {requestId:randomUUID(),name:'Fixture',members:[{source:'google',id:'g1'},{source:'google',id:'g2'}]});
  const before=structuredClone(store.read(made.id)), observedBefore=observations;
  const observed=service.read(made.id);assert.equal(observed.visibleCount,1);assert.deepEqual(observed.exclusionReasons,{rating:1});assert.equal(observations-observedBefore,1);
  assert.equal(store.read(made.id).playbackEnabled,false);
  evaluate=()=>({count:1,reasons:{rating:1},scheduledCount:0});assert.equal(service.read(made.id).scheduledCount,0);
  evaluate=()=>({count:1,reasons:{rating:1},scheduledCount:2});
  assert.equal(service.read(made.id).scheduledCount,null);assert.equal(service.read(made.id).visibleCount,1);
  evaluate=()=>({count:1,reasons:{rating:1},get scheduledCount(){throw new Error('schedule unavailable');}});
  const noSchedule=service.read(made.id);
  assert.equal(noSchedule.visibleCount,1);assert.deepEqual(noSchedule.exclusionReasons,{rating:1});assert.equal(noSchedule.scheduledCount,null);
  let reasonReads=0;
  evaluate=()=>({count:1,get reasons(){if (++reasonReads === 1) return {rating:1};throw new Error('reasons unavailable');}});
  const partial=service.read(made.id);assert.equal(partial.visibleCount,1);assert.equal(partial.exclusionReasons,null);
  evaluate=()=>{throw new Error('PRIVATE');};assert.equal(service.read(made.id).visibleCount,null);
  evaluate=()=>({count:3,reasons:{}});assert.equal(service.read(made.id).visibleCount,null);
  evaluate=()=>({count:1,reasons:{bogus:1}});assert.equal(service.read(made.id).visibleCount,null);
  evaluate=()=>({count:1,reasons:{rating:2}});assert.equal(service.read(made.id).visibleCount,null);
  evaluate=()=>({count:1,reasons:{rating:'1'}});assert.equal(service.read(made.id).visibleCount,null);
  evaluate=()=>Promise.reject(new Error('PRIVATE-ASYNC'));assert.equal(service.read(made.id).visibleCount,null);
  evaluate=()=>Promise.resolve({count:1,reasons:{rating:1}});assert.equal(service.read(made.id).visibleCount,null);
  await new Promise(setImmediate);assert.deepEqual(store.read(made.id),before);
  evaluate=()=>({count:1,reasons:{rating:1}});owners={...owners,google:{status:'unavailable'}};
  assert.equal(service.read(made.id).visibleCount,null);
  assert.deepEqual(store.read(made.id),before);
  owners.local.collections.Pool=[{localReferenceId:'local-1',url:'local-url'}];
  const localRequest={requestId:randomUUID(),name:'Local',members:[{source:'local',id:'local-1'}]};
  assert.equal(service.preview(localRequest).reason,'owner-unavailable','new local additions cannot assume unavailable Google ownership');
  owners.google={status:'available',items:[]};
  const local=createReviewed(service,localRequest);
  owners.google={status:'unavailable'};
  let localEvaluations=0;evaluate=()=>{localEvaluations++;return {count:0,reasons:{}};};
  assert.equal(service.read(local.id).visibleCount,null);assert.equal(localEvaluations,1);
  assert.equal(store.read(local.id).playbackEnabled,false);
});

test('gallery snapshot resolves a disabled feed in stored order and refuses incomplete source', t => {
  const f = fixture(t), a = '/api/google-photos/media/g1?w=2560', b = '/api/google-photos/media/g2?w=2560';
  const google = [{ id:'g1', url:a, rating:8 }, { id:'g2', url:b, rating:6 }];
  const owners = { local:{status:'available',collections:{}}, google:{status:'available',items:google} };
  f.update(owners);
  const input = { requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031', name:'Saved set',
    members:[{source:'google',id:'g2'},{source:'google',id:'g1'}] };
  const created = createReviewed(f.service, input), scope = 'manual:' + created.id;
  assert.equal(created.playbackEnabled,false);
  const before=structuredClone(owners), snapshot=f.service.gallerySnapshot(scope);
  assert.deepEqual(snapshot.scopes,[{id:scope,label:'Saved set · manual feed',status:'available'}]);
  assert.deepEqual(snapshot.photos.map(photo=>photo.url),[b,a]);
  assert.deepEqual(owners,before);
  f.update({ ...owners, google:{status:'available',items:[...google,google[0]]} });
  const ambiguous=f.service.gallerySnapshot(scope);
  assert.equal(ambiguous.scopes[0].status,'unavailable'); assert.deepEqual(ambiguous.photos,[]);
  f.update({ ...owners, google:{status:'unavailable'} });
  const unavailable=f.service.gallerySnapshot(scope);
  assert.equal(unavailable.scopes[0].status,'unavailable'); assert.deepEqual(unavailable.photos,[]);
  assert.deepEqual(f.service.gallerySnapshot('manual:00000000-0000-4000-8000-000000000000').photos,[]);
});

test('manual Gallery requests source membership fidelity without changing playback observations', () => {
  const id='00000000-0000-4000-8000-000000000001', scope='manual:'+id, requests=[];
  const feed={id,name:'Saved',playbackEnabled:false,members:[{source:'google',id:'g1'}]};
  const store={list:()=>({complete:true,feeds:[feed]}),read:()=>feed,readEnabled:()=>[{...feed,playbackEnabled:true}]};
  const service=createManualFeedService({store,observeOwners:options=>{
    requests.push(options);
    return {local:{status:'available',collections:{}},google:{status:'available',items:[
      {id:'g1',url:'/api/google-photos/media/g1?w=2560',loved:options?.preserveMembership ? undefined : false}
    ]}};
  }});
  assert.equal(service.gallerySnapshot(scope).photos[0].loved,undefined);
  assert.equal(service.playbackSnapshot([id]).collections[scope][0].loved,false);
  assert.deepEqual(requests,[{preserveMembership:true},{skipGoogle:false}]);
});

test('manual-scope selections recheck exact feed membership and Google identity', t => {
  const f = fixture(t);
  const a = {id:'g1',url:'/api/google-photos/media/g1?w=2560'};
  const b = {id:'g2',url:'/api/google-photos/media/g2?w=2560'};
  const owners={local:{status:'available',collections:{}},google:{status:'available',items:[a,b]}};
  f.update(owners);
  const created=createReviewed(f.service, {requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Scoped set',
    members:[{source:'google',id:'g1'}]});
  const scope='manual:'+created.id;
  const observation=(url,source=scope)=>({scope:source,url});
  const before=structuredClone(owners);
  assert.deepEqual(f.service.resolveGoogleSelection({observations:[observation(a.url)]}),[{source:'google',id:'g1'}]);
  assert.deepEqual(f.service.resolveGoogleSelection({observations:[observation(a.url),observation(b.url,'google-cache')]}),
    [{source:'google',id:'g1'},{source:'google',id:'g2'}]);
  assert.throws(()=>f.service.resolveGoogleSelection({observations:[observation(b.url)]}),{code:'unresolved-members'});
  assert.throws(()=>f.service.resolveGoogleSelection({observations:[observation(a.url),observation(a.url,'google-cache')]}),{code:'unresolved-members'});
  assert.throws(()=>f.service.resolveGoogleSelection({observations:[observation(a.url,'manual:not-an-id')]}),{code:'invalid'});
  f.update({...owners,google:{status:'available',items:[a,b,a]}});
  assert.throws(()=>f.service.resolveGoogleSelection({observations:[observation(a.url)]}),{code:'unresolved-members'});
  f.update(owners);
  const revision=f.store.readPlaybackControl(created.id).revision;
  f.store.deleteFeed(created.id,revision,()=>true);
  assert.throws(()=>f.service.resolveGoogleSelection({observations:[observation(a.url)]}),{code:'unresolved-members'});
  assert.deepEqual(owners,before);
});

test('manual-scope resolution reads each source feed once and rejects removed members', t => {
  const f=fixture(t);
  const rows=['g1','g2'].map(id=>({id,url:`/api/google-photos/media/${id}?w=2560`}));
  const owners={local:{status:'available',collections:{}},google:{status:'available',items:rows}};
  f.update(owners);
  const created=createReviewed(f.service, {requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Two photos',
    members:rows.map(row=>({source:'google',id:row.id}))});
  const scope='manual:'+created.id,read=f.store.read;let reads=0;
  f.store.read=id=>{reads++;return read(id);};
  const observations=rows.map(row=>({scope,url:row.url}));
  assert.deepEqual(f.service.resolveGoogleSelection({observations}),rows.map(row=>({source:'google',id:row.id})));
  assert.equal(reads,1);
  const revision=f.store.readPlaybackControl(created.id).revision;
  f.store.removeMembers(created.id,[{source:'google',id:'g1'}],revision);
  assert.throws(()=>f.service.resolveGoogleSelection({observations:[observations[0]]}),{code:'unresolved-members'});
  assert.deepEqual(owners.google.items,rows);
});

test('explicit local cache inspection counts only saved references without owner or storage writes',t=>{
  const f=fixture(t), saved=createReviewed(f.service, request()), observed=[], before=JSON.stringify(f.store.read(saved.id));
  const service=createManualFeedService({store:f.store,observeOwners:()=>assert.fail('No provider or owner lookup'),
    inspectCachedMedia:id=>{observed.push(id);return 'nonempty';}});
  assert.deepEqual(service.inspectCache(saved.id),{id:saved.id,total:2,nonempty:1,missing:0,unavailable:1,localNotChecked:1});
  assert.deepEqual(observed,['g1']);assert.equal(JSON.stringify(f.store.read(saved.id)),before);
  assert.equal(service.inspectCache('1d850243-3496-41ed-872b-33845b0980e2'),null);
});

test('a local-only cache check reports uninspected references without reading a provider',()=>{
  const service=createManualFeedService({
    store:{read:()=>({members:[{source:'local',id:'local-fixture'}]})},
    observeOwners:()=>assert.fail('No owner lookup'),
    inspectCachedMedia:()=>assert.fail('Local references have no Google cache lookup')
  });
  assert.deepEqual(service.inspectCache('fixture'),{
    id:'fixture',total:1,nonempty:0,missing:0,unavailable:1,localNotChecked:1
  });
});

test('cache inspection contains adapter failures and rejects unsafe stored collections',()=>{
  const members=[{source:'google',id:'a'},{source:'google',id:'b'},{source:'google',id:'c'}];
  const service=createManualFeedService({store:{read:()=>({members})},observeOwners:()=>assert.fail('not used'),
    inspectCachedMedia:id=>{if(id==='a')return 'missing';if(id==='b')throw new Error('permission');return 'unexpected';}});
  assert.deepEqual(service.inspectCache('fixture'),{id:'fixture',total:3,nonempty:0,missing:1,unavailable:2,localNotChecked:0});
  const invalid=createManualFeedService({store:{read:()=>({members:Array(201).fill(members[0])})},observeOwners:()=>({})});
  assert.throws(()=>invalid.inspectCache('fixture'));
});

test('local feed references survive curation, comments, generic save and SQLite reopen without URL reassociation',t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {readPhotoCuration,commitPhotoCuration,saveCollectionsSnapshot}=require('../config/collectionsCodec.js');
  const {createPhotoCommentStore}=require('./photoComments.js');
  const previous=process.env.NODE_ENV;delete process.env.NODE_ENV;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-local-reference-'));
  let db;
  t.after(()=>{if(db)db.close();fs.rmSync(dir,{recursive:true,force:true});
    if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const jsonPath=path.join(dir,'collections.json'),dbPath=path.join(dir,'manual.sqlite3');
  const url='https://fixture.invalid/photo',localReferenceId='local-fixture-1';
  const other={url:'https://fixture.invalid/other',localReferenceId:'local-fixture-2',rating:6,title:'Other fixture'};
  const feeds={Original:[{url,localReferenceId,rating:4,loved:true,title:'PRIVATE-ROW-TITLE'},other]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds}));
  const observeOwners=()=>({local:{status:'available',collections:JSON.parse(fs.readFileSync(jsonPath,'utf8')).feeds},
    google:{status:'available',items:[]}});
  const open=()=>{
    db=new DatabaseSync(dbPath);
    const store=initializeManualFeedStore(db);
    return {store,service:createManualFeedService({store,observeOwners,confirmLocalCollection:()=>true})};
  };
  let {store,service}=open();
  const request={requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Fixture set',
    members:[{source:'local',id:other.localReferenceId},{source:'local',id:localReferenceId}]};
  const made=createReviewed(service, request);assert.equal(made.playbackEnabled,false);
  assert.deepEqual(store.read(made.id).members,request.members);
  const control=service.readPlaybackControl(made.id);
  service.setPlaybackControl(made.id,true,control.revision);
  assert.equal(store.read(made.id).playbackEnabled,true,'resolved local feed can be enabled');

  const context={jsonPath,url,collections:structuredClone(feeds)};
  const observed=readPhotoCuration(context).current;
  commitPhotoCuration(context,{url,capability:observed.capability,expected:observed.expected,patch:{rating:8}});
  const commentStore=createPhotoCommentStore({jsonPath});commentStore.write({url},'PRIVATE-FIXTURE-NOTE','');
  const latest=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.equal(latest.feeds.Original[0].rating,8);assert.equal(latest.feeds.Original[0].localReferenceId,localReferenceId);
  saveCollectionsSnapshot({jsonPath,collections:{Renamed:latest.feeds.Original},state:{}});
  assert.equal(commentStore.read({url}).comment,'PRIVATE-FIXTURE-NOTE');
  const saved=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.equal(saved.feeds.Renamed[0].rating,8);assert.equal(saved.feeds.Renamed[0].loved,true);
  assert.equal(saved.feeds.Renamed[0].title,'PRIVATE-ROW-TITLE');assert.deepEqual(saved.feeds.Renamed[1],{...other,category:'Renamed'});
  db.close();db=null;({store,service}=open());
  const count=db.prepare('SELECT total_changes() AS count').get().count;
  let read=service.read(made.id);
  assert.deepEqual(read.members.map(member=>member.status),['resolved','resolved']);
  assert.deepEqual(read.members.map(member=>member.observation),[{pool:'Renamed',position:1},{pool:'Renamed',position:0}]);
  assert.equal(read.visibleCount,null);assert.deepEqual(store.read(made.id).members,request.members);
  assert(!JSON.stringify(read).includes('PRIVATE-ROW-TITLE'));assert(!JSON.stringify(read).includes('PRIVATE-FIXTURE-NOTE'));
  assert.equal(db.prepare('SELECT total_changes() AS count').get().count,count,'reads do not mutate membership');

  saveCollectionsSnapshot({jsonPath,collections:{Renamed:[{url,rating:5},other]},state:{}});
  read=service.read(made.id);
  assert.deepEqual(read.members.map(member=>member.status),['resolved','missing'],'same URL without its reference must not reassociate');
  assert.deepEqual(store.read(made.id).members,request.members);
  assert.equal(commentStore.read({url}).comment,'PRIVATE-FIXTURE-NOTE','local comments remain URL-keyed even after row replacement');
  assert.equal(db.prepare('SELECT total_changes() AS count').get().count,count);
});

test('missing local recovery rechecks runtime and saved owners and keeps one member', t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {isDeepStrictEqual}=require('node:util'), db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db), first=randomUUID(), missing=randomUUID();
  let collections={A:[{localReferenceId:first,url:'one'},{localReferenceId:missing,url:'two'}]}, saved=structuredClone(collections);
  const observeOwners=()=>({local:{status:'available',collections},google:{status:'available',items:[]}});
  const confirmLocalMissing=ref=>isDeepStrictEqual(saved,collections)
    && resolveManualMembers([ref],{local:{status:'available',collections:saved}})[0].status==='missing';
  const service=createManualFeedService({store,observeOwners,confirmLocalMissing,confirmLocalCollection:()=>isDeepStrictEqual(saved,collections)});
  const made=createReviewed(service,{requestId:randomUUID(),name:'Local missing',members:[{source:'local',id:first},{source:'local',id:missing}]});
  collections={A:[collections.A[0]]};
  let revision=service.readPlaybackControl(made.id).revision;
  assert.throws(()=>service.removeMembers(made.id,[{source:'local',id:missing}],revision,undefined,true),{code:'preview-conflict'},'saved/runtime disagreement refuses removal');
  saved=structuredClone(collections);
  revision=service.readPlaybackControl(made.id).revision;
  const result=service.removeMembers(made.id,[{source:'local',id:missing}],revision,undefined,true);
  assert.equal(result.removed,1);assert.deepEqual(store.read(made.id).members,[{source:'local',id:first}]);
  assert.throws(()=>service.removeMembers(made.id,[{source:'local',id:first}],result.revision,undefined,true),{code:'empty-feed'});
  assert.equal(saved.A[0].localReferenceId,first);
});

test('adding one local reference to a Google feed rechecks the local source and its saved collection', t => {
  const {randomUUID}=require('node:crypto');
  const {resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('../domain/occurrenceCuration.js');
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=initializeManualFeedStore(db), owners=sourceOwners(), id=randomUUID();
  owners.local.collections.Scenic[0].localReferenceId=id;
  owners.google.items[0].url='/api/google-photos/media/g1?w=200';
  let savedMatches=true;
  const service=createManualFeedService({store,observeOwners:()=>owners,confirmLocalCollection:()=>savedMatches,confirmLocalReference:()=>true});
  const made=createReviewed(service,{...request(),name:'Mixed local add',members:[{source:'google',id:'g1'}]});
  const selected=[{source:'local',id}], resolved=resolveManualMembers(selected,owners);
  const token=createLocalOccurrenceSetObserver(owners.local.collections)(resolved);
  savedMatches=false;
  assert.throws(()=>service.append(made.id,selected,service.readPlaybackControl(made.id).revision,token),{code:'preview-conflict'});
  assert.equal(store.read(made.id).members.length,1);
  savedMatches=true;
  service.append(made.id,selected,service.readPlaybackControl(made.id).revision,token);
  assert.deepEqual(store.read(made.id).members.map(member=>member.source),['google','local']);
});

test('adding Google to a local feed requires matching saved collection and retains both sources', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=initializeManualFeedStore(db), owners=sourceOwners();
  owners.google.items[0].url='/api/google-photos/media/g1?w=200';
  let savedMatches=true;
  const service=createManualFeedService({store,observeOwners:()=>owners,confirmLocalCollection:()=>savedMatches});
  const input={...request(),name:'Mixed addition',members:[{source:'local',id:'l1'}]};
  const made=createReviewed(service,input), google=[{source:'google',id:'g1'}];
  savedMatches=false;
  assert.throws(()=>service.append(made.id,google,service.readPlaybackControl(made.id).revision),{code:'preview-conflict'});
  assert.deepEqual(store.read(made.id).members,input.members);
  savedMatches=true;
  service.append(made.id,google,service.readPlaybackControl(made.id).revision);
  assert.deepEqual(store.read(made.id).members,[...input.members,...google]);
  service.setPlaybackControl(made.id,true,service.readPlaybackControl(made.id).revision);
  assert.deepEqual(service.playbackSnapshot([made.id]).collections[`manual:${made.id}`].map(row=>row.url),['local','/api/google-photos/media/g1?w=200']);
});

test('mixed manual playback uses the real dispatcher, visibility and privacy boundaries', async t => {
  const {createDomainDispatcher}=require('../domain/dispatch.js');
  const {publicSnapshot}=require('../domain/snapshot.js');
  const f=fixture(t), owners=sourceOwners();
  owners.local.collections.Scenic[0]={localReferenceId:'l1',url:'local',rating:8,comment:'PRIVATE-COMMENT'};
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=200',rating:8,googleBaseUrl:'PRIVATE-URL'}];
  f.update(owners); const before=structuredClone(owners);
  const made=createReviewed(f.service,{...request(),name:'Mixed playback'}), category=`manual:${made.id}`;
  f.service.setPlaybackControl(made.id,true,f.service.readPlaybackControl(made.id).revision);
  const collections=structuredClone(owners.local.collections), initial=collections.Scenic[0];
  const state={currentCategory:'Scenic',photosList:[initial],activePhoto:initial,widgets:{},poolPolicies:{},searchKeywords:{},feedConfigs:{},excludedKeywords:[]};
  const dispatcher=createDomainDispatcher({state,collections,io:{emit(){}},persistCollections(){},getRuntimeContext:()=>({externalCollections:f.service.playbackSnapshot().collections})});
  await dispatcher.dispatchCommand({type:'select-categories',payload:{categories:[category]}},{rng:()=>0});
  assert.deepEqual(state.photosList.map(row=>row.url),['local','/api/google-photos/media/g1?w=200']);
  assert.deepEqual(owners,before);
  assert(!JSON.stringify(publicSnapshot(state)).includes('PRIVATE-URL'));
  assert(!JSON.stringify(publicSnapshot(state)).includes('PRIVATE-COMMENT'));
  owners.local.collections.Scenic[0].rating=1;
  const {buildBalancedFeed}=require('../domain/selectors.js');
  const visible=buildBalancedFeed({selectedCategories:[category],collections:owners.local.collections,externalCollections:f.service.playbackSnapshot().collections,rng:()=>0});
  assert.deepEqual(visible.map(row=>row.url),['/api/google-photos/media/g1?w=200']);
});

test('mixed references sharing an exact URL stay stored but deduplicate in Gallery and playback', t => {
  const {projectPermanentGallery}=require('../domain/permanentGallery.js');
  const {buildBalancedFeed}=require('../domain/selectors.js');
  const f=fixture(t), owners=sourceOwners(), url='/api/google-photos/media/g1?w=200';
  owners.google.items[0].url=url; f.update(owners);
  const made=createReviewed(f.service,{...request(),name:'Shared URL fixture'}), scope=`manual:${made.id}`;
  owners.local.collections.Scenic[0].url=url; // A later alias cannot invalidate already-stored references.
  assert.equal(f.store.read(made.id).members.length,2);
  const manualGallery=f.service.gallerySnapshot(scope);
  const page=projectPermanentGallery({collections:owners.local.collections,googlePhotos:owners.google.items,manualGallery,scope,page:1,pageSize:24});
  assert.equal(page.photos.length,1);
  f.service.setPlaybackControl(made.id,true,f.service.readPlaybackControl(made.id).revision);
  const feed=buildBalancedFeed({selectedCategories:[scope],collections:owners.local.collections,externalCollections:f.service.playbackSnapshot([made.id]).collections,rng:()=>0});
  assert.equal(feed.length,1);assert.equal(feed[0].url,url);
});



test('Google additions compare decoded proxy IDs without blocking unrelated legacy references', t => {
  const f=fixture(t),owners=sourceOwners(),local=request().members[0];
  owners.local.collections.Scenic[0].url='/api/google-photos/media/legacy-local?w=100';
  owners.google.items=[
    {id:'legacy-local',url:'/api/google-photos/media/legacy-local?w=2560&h=1440',identitySourceUrls:['different-source']},
    {id:'unrelated',url:'/api/google-photos/media/unrelated?w=2560&h=1440',identitySourceUrls:['another-source']}
  ];
  f.update(owners);
  const made=f.store.create({...request(),name:'Legacy local proxy',members:[local]},()=>true);
  const before=f.store.read(made.id),revision=f.service.readPlaybackControl(made.id).revision;
  assert.throws(()=>f.service.append(made.id,[{source:'google',id:'legacy-local'}],revision),{code:'preview-conflict'});
  assert.deepEqual(f.store.read(made.id),before);
  for (const url of ['/api/google-photos/media/legacy-local#preview',
    '/api/google-photos/other/../media/legacy-local#preview',
    '/api/google-photos/media/../media/legacy-local#preview',
    String.fromCharCode(92)+'api/google-photos/media/legacy-local',
    '/API/GOOGLE-PHOTOS/MEDIA/legacy-local/']) {
    owners.local.collections.Scenic[0].url=url;
    assert.throws(()=>f.service.append(made.id,[{source:'google',id:'legacy-local'}],revision),{code:'preview-conflict'});
    assert.deepEqual(f.store.read(made.id),before);
  }
  assert.equal(f.service.append(made.id,[{source:'google',id:'unrelated'}],revision).total,2);
});

test('encoded fragment, slash and ID case remain part of a proxy ID', t => {
  for (const url of ['/api/google-photos/media/legacy-local%23preview',
    '/api/google-photos/media/legacy-local%2F','/API/GOOGLE-PHOTOS/MEDIA/LEGACY-local/']) {
    const f=fixture(t),owners=sourceOwners(),local=request().members[0];
    owners.local.collections.Scenic[0].url=url;
    owners.google.items=[{id:'legacy-local',url:'/api/google-photos/media/legacy-local?w=200',identitySourceUrls:[]}];
    f.update(owners);
    const made=f.store.create({...request(),name:'Distinct proxy ID',members:[local]},()=>true);
    assert.equal(f.service.append(made.id,[{source:'google',id:'legacy-local'}],f.service.readPlaybackControl(made.id).revision).total,2);
  }
});


test('an unrelated absolute or protocol-relative host is not presumed to be Lumina', t => {
  for (const url of ['https://other.invalid/api/google-photos/media/legacy-local',
    '//other.invalid/api/google-photos/media/legacy-local',
    '/\\lumina.invalid/api/google-photos/media/legacy-local',
    '/\t/lumina.invalid/api/google-photos/media/legacy-local']) {
    const f=fixture(t),owners=sourceOwners(),local=request().members[0];
    owners.local.collections.Scenic[0].url=url;
    owners.google.items=[{id:'legacy-local',url:'/api/google-photos/media/legacy-local?w=200',identitySourceUrls:[]}];
    f.update(owners);
    const made=f.store.create({...request(),name:'Other origin',members:[local]},()=>true);
    assert.equal(f.service.append(made.id,[{source:'google',id:'legacy-local'}],f.service.readPlaybackControl(made.id).revision).total,2);
  }
});


test('nested proxy-like paths do not conflate encoded-slash Google IDs', t => {
  const {getRootRelativeGoogleProxyId}=require('../domain/googlePhotoProxy.js');
  const nested='/API/GOOGLE-PHOTOS/MEDIA/a/b',encoded='/api/google-photos/media/a%2Fb';
  assert.equal(getRootRelativeGoogleProxyId(nested),'');
  assert.equal(getRootRelativeGoogleProxyId(encoded),'a/b');
  const f=fixture(t),owners=sourceOwners(),local=request().members[0];
  owners.local.collections.Scenic[0].url=nested;
  owners.google.items=[{id:'a/b',url:encoded+'?w=200',identitySourceUrls:[]}];
  f.update(owners);
  const made=f.store.create({...request(),name:'Nested path',members:[local]},()=>true);
  assert.equal(f.service.append(made.id,[{source:'google',id:'a/b'}],f.service.readPlaybackControl(made.id).revision).total,2);
});

test('Google append refuses a known selected-source alias of an existing local reference', t => {
  const f=fixture(t),owners=sourceOwners(),local=request().members[0],google=request().members[1];
  owners.google.items[0].url='/api/google-photos/media/g1?w=100';
  owners.google.items[0].identitySourceUrls=['not-local'];
  f.update(owners);
  const made=createReviewed(f.service,{...request(),name:'Local then Google',members:[local]});
  const before=f.store.read(made.id),revision=f.service.readPlaybackControl(made.id).revision;
  owners.google.items[0].identitySourceUrls=['local'];
  assert.throws(()=>f.service.append(made.id,[google],revision),{code:'preview-conflict'});
  assert.deepEqual(f.store.read(made.id),before);
  owners.google.items[0].identitySourceUrls=['not-local'];
  owners.google.items.push({id:'g2',url:'/api/google-photos/media/g2?w=100',identitySourceUrls:['local']});
  const result=f.service.append(made.id,[google],revision);
  assert.equal(result.total,2,'an unrelated cached Google alias does not block this selected source');
});

test('Google restore refuses a known selected-source alias of an existing local reference', t => {
  const f=fixture(t),owners=sourceOwners(),google=request().members[1];
  owners.google.items[0].url='/api/google-photos/media/g1?w=100';
  owners.google.items[0].identitySourceUrls=['not-local'];
  f.update(owners);
  const made=createReviewed(f.service,{...request(),name:'Restore Google'});
  const control=f.service.readPlaybackControl(made.id);
  const removed=f.service.removeMembers(made.id,[google],control.revision);
  const before=f.store.read(made.id),entries=[{member:google,position:2}];
  owners.google.items[0].identitySourceUrls=['local'];
  assert.throws(()=>f.service.restoreMembers(made.id,entries,removed.revision),{code:'preview-conflict'});
  assert.deepEqual(f.store.read(made.id),before);
  owners.google.items[0].identitySourceUrls=['not-local'];
  assert.equal(f.service.restoreMembers(made.id,entries,removed.revision).total,2);
});

test('Google replacement refuses a known selected-source alias of an existing local reference', t => {
  const f=fixture(t),owners=sourceOwners(),old=request().members[1],replacement={source:'google',id:'g2'};
  owners.google.items[0].url='/api/google-photos/media/g1?w=100';
  owners.google.items[0].identitySourceUrls=['not-local'];
  f.update(owners);
  const made=createReviewed(f.service,{...request(),name:'Replace Google'});
  const before=f.store.read(made.id),revision=f.service.readPlaybackControl(made.id).revision;
  const row={id:'g2',url:'/api/google-photos/media/g2?w=100',identitySourceUrls:['local']};
  owners.google.items=[row];
  const observation={scope:'google-cache',url:row.url};
  assert.throws(()=>f.service.replaceMissing(made.id,old,replacement,revision,undefined,observation),{code:'preview-conflict'});
  assert.deepEqual(f.store.read(made.id),before);
  row.identitySourceUrls=['not-local'];
  f.confirmCollection(false);
  assert.throws(()=>f.service.replaceMissing(made.id,old,replacement,revision,undefined,observation),{code:'preview-conflict'},'stale saved local collection cannot authorize replacement');
  assert.deepEqual(f.store.read(made.id),before);
  f.confirmCollection(true);
  assert.equal(f.service.replaceMissing(made.id,old,replacement,revision,undefined,observation).total,2);
});

test('a mixed-scope observation cannot edit another feed after the source is deleted', t => {
  const f=fixture(t), owners=sourceOwners(), localId=require('node:crypto').randomUUID();
  owners.local.collections.Scenic[0].localReferenceId=localId;
  owners.google.items[0].url='/api/google-photos/media/g1?w=200'; f.update(owners);
  const source=createReviewed(f.service,{...request(),name:'Mixed source',members:[{source:'local',id:localId},{source:'google',id:'g1'}]});
  const target=createReviewed(f.service,{...request(),requestId:require('node:crypto').randomUUID(),name:'Other feed',members:[{source:'google',id:'g1'}]});
  const revision=f.service.readPlaybackControl(target.id).revision;
  const selected=f.service.resolveManualSelection({id:source.id,url:'local'});
  f.store.deleteFeed(source.id,revision,()=>true);
  assert.throws(()=>f.service.append(target.id,[selected.reference],revision,selected.sourceExpected),{code:'playback-conflict'});
  assert.deepEqual(f.store.read(target.id).members,[{source:'google',id:'g1'}]);
});

test('mixed-scope selection resolves only an unambiguous current feed member without source writes', t => {
  const f=fixture(t), owners=sourceOwners(), googleUrl='/api/google-photos/media/g1?w=200', localId=require('node:crypto').randomUUID();
  owners.local.collections.Scenic[0].localReferenceId=localId;
  owners.google.items[0].url=googleUrl; f.update(owners);
  const made=createReviewed(f.service,{...request(),name:'Mixed selection',members:[{source:'local',id:localId},{source:'google',id:'g1'}]}), before=structuredClone(owners);
  const local=f.service.resolveManualSelection({id:made.id,url:'local'});
  assert.deepEqual(local.reference,{source:'local',id:localId}); assert.match(local.sourceExpected,/^[a-f0-9]{64}$/);
  assert.deepEqual(f.service.resolveManualSelection({id:made.id,url:googleUrl}),{reference:{source:'google',id:'g1'}});
  assert.throws(()=>f.service.resolveManualSelection({id:made.id,url:'missing'}),{code:'unresolved-members'});
  assert.deepEqual(owners,before);
  owners.local.collections.Scenic[0].url=googleUrl;
  assert.throws(()=>f.service.resolveManualSelection({id:made.id,url:googleUrl}),{code:'unresolved-members'});
});

test('mixed references project in saved order and fail closed when either source disappears', t => {
  const f=fixture(t), owners=sourceOwners();
  owners.google.items[0].url='/api/google-photos/media/g1?w=200';
  f.update(owners);
  const made=createReviewed(f.service,{...request(),name:'Mixed fixture'}), scope=`manual:${made.id}`;
  const gallery=f.service.gallerySnapshot(scope);
  assert.deepEqual(gallery.photos.map(row=>row.url),['local','/api/google-photos/media/g1?w=200']);
  assert.deepEqual(gallery.entries.map(row=>row.pool),['Scenic','Google Photos']);
  f.service.setPlaybackControl(made.id,true,f.service.readPlaybackControl(made.id).revision);
  assert.deepEqual(f.service.playbackSnapshot([made.id]).collections[scope].map(row=>row.url),gallery.photos.map(row=>row.url));
  const missing=structuredClone(owners); missing.google.items=[]; f.update(missing);
  assert.deepEqual(f.service.playbackSnapshot([made.id]).collections[scope],[]);
  assert.equal(f.service.gallerySnapshot(scope).scopes.find(row=>row.id===scope).status,'unavailable');
});

test('one local manual feed resolves for Gallery and playback without guessing by URL', t => {
  const f = fixture(t), input = {requestId: require('node:crypto').randomUUID(), name:'Local fixture',
    members:[{source:'local', id:'l1'}]};
  const made = createReviewed(f.service, input), scope = `manual:${made.id}`;
  assert.equal(made.playbackEnabled, false);
  const gallery = f.service.gallerySnapshot(scope);
  assert.equal(gallery.pool, 'Scenic');
  assert.equal(gallery.photos[0].url, 'local');
  f.service.setPlaybackControl(made.id, true, f.service.readPlaybackControl(made.id).revision);
  assert.equal(f.service.playbackSnapshot([made.id]).collections[scope][0].url, 'local');
  const replacement = sourceOwners();
  replacement.local.collections.Scenic[0] = {url:'local'};
  f.update(replacement);
  assert.deepEqual(f.service.playbackSnapshot([made.id]).collections[scope], []);
  assert.equal(f.service.gallerySnapshot(scope).scopes.find(row => row.id === scope).status, 'unavailable');
  const ambiguous = sourceOwners();
  ambiguous.local.collections.Other = [{url:'other', localReferenceId:'l1'}];
  f.update(ambiguous);
  assert.deepEqual(f.service.playbackSnapshot([made.id]).collections[scope], []);
});

test('append one prepared local photo, reject stale observation and keep ordered playback', t => {
  const {randomUUID}=require('node:crypto');
  const {resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('../domain/occurrenceCuration.js');
  const f=fixture(t), owners=sourceOwners(), added=randomUUID();
  owners.local.collections.Other=[{localReferenceId:added,url:'other',rating:8}];
  f.update(owners);
  const first=createReviewed(f.service,{requestId:randomUUID(),name:'Local set',members:[{source:'local',id:'l1'}]});
  const selected=[{source:'local',id:added}], resolved=resolveManualMembers(selected,owners);
  const token=createLocalOccurrenceSetObserver(owners.local.collections)(resolved);
  const revision=f.service.readPlaybackControl(first.id).revision;
  const changed=structuredClone(owners);changed.local.collections.Other[0].url='replacement';f.update(changed);
  assert.throws(()=>f.service.append(first.id,selected,revision,token),{code:'preview-conflict'});
  assert.equal(f.service.read(first.id).members.length,1);
  f.update(owners);
  // SQLite total_changes may conservatively invalidate a failed transaction.
  const refreshed=f.service.readPlaybackControl(first.id).revision;
  f.service.append(first.id,selected,refreshed,token);
  assert.deepEqual(f.service.gallerySnapshot('manual:'+first.id).photos.map(row=>row.url),['local','other']);
  const gallery=f.service.gallerySnapshot('manual:'+first.id);
  assert.equal(gallery.pool,'Manual feed');
  const {projectPermanentGallery}=require('../domain/permanentGallery.js');
  const projected=projectPermanentGallery({collections:owners.local.collections,googlePhotos:[],manualGallery:gallery,
    scope:'manual:'+first.id,page:1,pageSize:24});
  assert.deepEqual(projected.photos.map(row=>row.pool),['Scenic','Other']);
  f.service.setPlaybackControl(first.id,true,f.service.readPlaybackControl(first.id).revision);
  assert.deepEqual(f.service.playbackSnapshot([first.id]).collections['manual:'+first.id].map(row=>row.url),['local','other']);
  assert.throws(()=>f.service.append(first.id,selected,f.service.readPlaybackControl(first.id).revision,token),{code:'member-conflict'});
  assert.throws(()=>f.service.append(first.id,[{source:'google',id:'g1'}],f.service.readPlaybackControl(first.id).revision),{code:'unresolved-members'});
});

test('one local member can be removed with fresh observations without changing photo owners', t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('../domain/occurrenceCuration.js');
  const f=fixture(t),owners=sourceOwners(),first=randomUUID(),second=randomUUID();
  owners.local.collections.Scenic=[{localReferenceId:first,url:'one'},{localReferenceId:second,url:'two'}];
  f.update(owners);
  const input={requestId:randomUUID(),name:'Local removal',members:[{source:'local',id:first},{source:'local',id:second}]};
  const made=createReviewed(f.service,input),selected=[{source:'local',id:second}];
  const token=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers(selected,owners));
  const oldRevision=f.service.readPlaybackControl(made.id).revision;
  const changed=structuredClone(owners);changed.local.collections.Scenic[1].url='changed';f.update(changed);
  assert.throws(()=>f.service.removeMembers(made.id,selected,oldRevision,token),{code:'preview-conflict'});
  f.update(owners);const before=structuredClone(owners);
  const revision=f.service.readPlaybackControl(made.id).revision;
  const result=f.service.removeMembers(made.id,selected,revision,token);
  assert.equal(result.removed,1);assert.equal(result.total,1);
  assert.deepEqual(f.store.read(made.id).members,[{source:'local',id:first}]);assert.deepEqual(owners,before);
  assert.throws(()=>f.service.removeMembers(made.id,[{source:'local',id:first}],result.revision,token),{code:'empty-feed'});
});

test('one local member can be reordered under fresh source and store observations', t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('../domain/occurrenceCuration.js');
  const f=fixture(t),owners=sourceOwners(),first=randomUUID(),second=randomUUID();
  owners.local.collections.Scenic=[{localReferenceId:first,url:'one'},{localReferenceId:second,url:'two'}];
  f.update(owners);
  const input={requestId:randomUUID(),name:'Local order',members:[{source:'local',id:first},{source:'local',id:second}]};
  const made=createReviewed(f.service,input),selected=[{source:'local',id:second}];
  const token=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers(selected,owners));
  let revision=f.service.readPlaybackControl(made.id).revision;
  const changed=structuredClone(owners);changed.local.collections.Scenic[1].url='changed';f.update(changed);
  assert.throws(()=>f.service.moveMember(made.id,selected[0],1,revision,token),{code:'preview-conflict'});
  f.update(owners);const before=structuredClone(owners);
  revision=f.service.readPlaybackControl(made.id).revision;
  const result=f.service.moveMember(made.id,selected[0],1,revision,token);
  assert.equal(result.from,2);assert.equal(result.position,1);
  assert.deepEqual(f.store.read(made.id).members,[selected[0],{source:'local',id:first}]);assert.deepEqual(owners,before);
  assert.throws(()=>f.service.moveMember(made.id,selected[0],1,result.revision,token),{code:'position-unchanged'});
  assert.throws(()=>f.service.moveMember(made.id,selected[0],2,revision,token),{code:'playback-conflict'});
});


test('mixed create confirms the saved local collection regardless of member order', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=initializeManualFeedStore(db), owners=sourceOwners(); let matches=false, checks=0;
  const service=createManualFeedService({store,observeOwners:()=>owners,confirmLocalCollection:()=>{checks++;return matches;}});
  const input={...request(),members:[{source:'google',id:'g1'},{source:'local',id:'l1'}]};
  const preview=service.preview(input); assert.equal(preview.canCreate,true);
  assert.throws(()=>service.create({...input,expected:preview.revision}),{code:'preview-conflict'});
  assert.equal(checks,1); assert.equal(store.list().feeds.length,0);
  matches=true;
  const made=service.create({...input,expected:preview.revision});
  assert.equal(made.playbackEnabled,false);assert.deepEqual(store.read(made.id).members,input.members);
  matches=false; assert.equal(service.create({...input,expected:preview.revision}).reconciled,true);
  assert.equal(checks,2,'committed identical retry must not reread owners');
});

test('multi-local create checks saved collection once and preserves ordered members', t => {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db), owners=sourceOwners();
  owners.local.collections.Scenic.push({localReferenceId:'l2',url:'other'});
  let matches=false, checks=0;
  const service=createManualFeedService({store,observeOwners:()=>owners,confirmLocalCollection:()=>{checks++;return matches;}});
  const input={...request(),members:[{source:'local',id:'l2'},{source:'local',id:'l1'}]};
  const preview=service.preview(input);assert.equal(preview.canCreate,true);
  assert.throws(()=>service.create({...input,expected:preview.revision}),{code:'preview-conflict'});
  assert.equal(checks,1);assert.equal(store.list().feeds.length,0);
  matches=true;
  const created=service.create({...input,expected:preview.revision});
  assert.equal(checks,2);assert.equal(created.playbackEnabled,false);
  assert.deepEqual(store.read(created.id).members,input.members);
  assert.equal(service.create({...input,expected:preview.revision}).reconciled,true);
  assert.equal(checks,2,'identical committed retry does not re-read the collection');
});


test('single-local create refuses a changed saved collection and accepts a matching retry', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = initializeManualFeedStore(db), owners = sourceOwners();
  let matches = false, checks = 0;
  const service = createManualFeedService({store, observeOwners: () => owners,
    confirmLocalCollection: () => { checks++; return matches; }});
  const input = {...request(), members: [{source:'local', id:'l1'}]};
  const preview = service.preview(input);
  assert.equal(preview.canCreate, true);
  assert.throws(() => service.create({...input, expected:preview.revision}), {code:'preview-conflict'});
  assert.equal(store.list().feeds.length, 0);
  matches = true;
  const created = service.create({...input, expected:preview.revision});
  assert.equal(created.playbackEnabled, false);
  assert.equal(service.create({...input, expected:preview.revision}).reconciled, true);
  assert.equal(checks, 2, 'a reconciled retry does not reread the collection');
});


test('replace missing local member rechecks missing and selected owners without changing photos', t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('../domain/occurrenceCuration.js');
  const {isDeepStrictEqual}=require('node:util'),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db), old={source:'local',id:randomUUID()}, replacement={source:'local',id:randomUUID()};
  let collections={A:[{localReferenceId:old.id,url:'old'},{localReferenceId:replacement.id,url:'new'}]};
  let saved=structuredClone(collections);
  let google={status:'available',items:[]};
  const observeOwners=()=>({local:{status:'available',collections},google});
  const equal=()=>isDeepStrictEqual(saved,collections);
  const service=createManualFeedService({store,observeOwners,confirmLocalCollection:equal,
    confirmLocalMissing:reference=>equal() && resolveManualMembers([reference],{local:{status:'available',collections:saved}})[0].status==='missing',
    confirmLocalReference:(reference,observation)=>equal() && saved[observation.pool][observation.position].localReferenceId===reference.id});
  const made=createReviewed(service,{requestId:randomUUID(),name:'Replace',members:[old]});
  collections={A:[collections.A[1]]}; saved=structuredClone(collections);
  const resolved=resolveManualMembers([replacement],observeOwners()), token=createLocalOccurrenceSetObserver(collections)(resolved);
  const revision=service.readPlaybackControl(made.id).revision, before=structuredClone(collections);
  assert.throws(()=>service.replaceMissing(made.id,old,replacement,revision,'0'.repeat(64)),{code:'preview-conflict'});
  saved={A:[]};assert.throws(()=>service.replaceMissing(made.id,old,replacement,revision,token),{code:'preview-conflict'});
  saved=structuredClone(collections);
  collections={A:[...collections.A,{localReferenceId:old.id,url:'old'}]};saved=structuredClone(collections);
  assert.throws(()=>service.replaceMissing(made.id,old,replacement,revision,token),{code:'preview-conflict'});
  collections=structuredClone(before);saved=structuredClone(before);
  google={status:'available',items:[{id:'synthetic-google',url:'/api/google-photos/media/synthetic-google',identitySourceUrls:['new']}]};
  assert.throws(()=>service.replaceMissing(made.id,old,replacement,revision,token),{code:'preview-conflict'});
  assert.deepEqual(store.read(made.id).members,[old]);
  google={status:'unavailable'};
  assert.throws(()=>service.replaceMissing(made.id,old,replacement,revision,token),{code:'preview-conflict'});
  assert.deepEqual(store.read(made.id).members,[old]);
  google={status:'available',items:[]};
  const result=service.replaceMissing(made.id,old,replacement,revision,token);
  assert.equal(result.position,1);assert.equal(result.total,1);
  assert.deepEqual(store.read(made.id).members,[replacement]);
  assert.equal(store.read(made.id).playbackEnabled,false);
  assert.deepEqual(collections,before);assert.deepEqual(saved,before);
});

test('Google missing-reference replacement rechecks both sources and the selected observation', t => {
  const {randomUUID}=require('node:crypto'),f=fixture(t);
  const old={source:'google',id:'old-google'}, chosen={source:'google',id:'new-google'}, other={source:'google',id:'other-google'};
  const row={id:chosen.id,url:'/api/google-photos/media/new-google?w=2560'};
  const owners={local:{status:'available',collections:{}},google:{status:'available',items:[row,{id:other.id,url:'/api/google-photos/media/other-google?w=2560'}]}};
  f.update(owners);
  const made=f.store.create({requestId:randomUUID(),name:'Google missing',members:[other,old]},()=>true);
  const revision=f.store.readPlaybackControl(made.id).revision, before=f.store.read(made.id);
  const observation={scope:'google-cache',url:row.url};
  const attempt=()=>f.service.replaceMissing(made.id,old,chosen,revision,undefined,observation);
  for (const google of [
    {status:'unavailable'},
    {status:'available',items:[row,row]},
    {status:'available',items:[row,{id:old.id,url:'/api/google-photos/media/old-google?w=2560'}]},
    {status:'available',items:[{...row,url:'/api/google-photos/media/new-google?w=100'}]}
  ]) {
    f.update({...owners,google}); assert.throws(attempt); assert.deepEqual(f.store.read(made.id),before);
  }
  f.update(owners);
  assert.throws(()=>f.service.replaceMissing(made.id,old,chosen,revision,undefined,{...observation,scope:'manual:'+made.id}));
  assert.deepEqual(f.store.read(made.id),before);
  const result=attempt();
  assert.equal(result.position,2); assert.equal(result.total,2);
  assert.deepEqual(f.store.read(made.id).members,[other,chosen]);
  assert.throws(attempt,{code:'playback-conflict'});
  assert.deepEqual(owners.google.items,[row,{id:other.id,url:'/api/google-photos/media/other-google?w=2560'}]);
});

test('Google replacement refuses ambiguous and unavailable manual source scopes in either order', t => {
  const {randomUUID}=require('node:crypto'),f=fixture(t),localId=randomUUID();
  const url='/api/google-photos/media/shared-google?w=200';
  const old={source:'google',id:'missing-google'},chosen={source:'google',id:'shared-google'},local={source:'local',id:localId};
  const owners={local:{status:'available',collections:{A:[{localReferenceId:localId,url}]}},google:{status:'available',items:[{id:chosen.id,url}]}};
  f.update(owners);
  const first=f.store.create({requestId:randomUUID(),name:'Local first',members:[local,chosen]},()=>true);
  const second=f.store.create({requestId:randomUUID(),name:'Google first',members:[chosen,local]},()=>true);
  const target=f.store.create({requestId:randomUUID(),name:'Target',members:[old]},()=>true);
  const revision=f.store.readPlaybackControl(target.id).revision,before=f.store.read(target.id);
  for (const source of [first,second]) {
    assert.throws(()=>f.service.replaceMissing(target.id,old,chosen,revision,undefined,{scope:'manual:'+source.id,url}),{code:'preview-conflict'});
    assert.deepEqual(f.store.read(target.id),before);
  }
  const distinct=structuredClone(owners);distinct.local.collections.A[0].url='different-local';f.update(distinct);
  assert.deepEqual(f.service.resolveManualSelection({id:first.id,url}).reference,chosen);
  const unavailable=structuredClone(distinct);unavailable.local.collections.A=[];f.update(unavailable);
  assert.equal(f.service.gallerySnapshot('manual:'+first.id).scopes.find(scope=>scope.id==='manual:'+first.id).status,'unavailable');
  assert.throws(()=>f.service.replaceMissing(target.id,old,chosen,revision,undefined,{scope:'manual:'+first.id,url}),{code:'preview-conflict'});
  assert.deepEqual(f.store.read(target.id),before);
  const ambiguousOld=structuredClone(distinct);ambiguousOld.google.items.push({id:old.id,url:'/api/google-photos/media/missing-google?w=200'}, {id:old.id,url:'/api/google-photos/media/missing-google?w=200'});f.update(ambiguousOld);
  assert.throws(()=>f.service.replaceMissing(target.id,old,chosen,revision,undefined,{scope:'google-cache',url}),{code:'preview-conflict'});
  f.update(distinct);
  assert.throws(()=>f.service.replaceMissing(target.id,old,chosen,revision,undefined,{scope:'manual:'+first.id,url}),{code:'preview-conflict'});
  assert.equal(f.service.replaceMissing(target.id,old,chosen,revision,undefined,{scope:'google-cache',url}).position,1);
  assert.deepEqual(f.store.read(target.id).members,[chosen]);
});

test('restore removed Google references requires a current unambiguous owner and preserves source data', t => {
  const f=fixture(t),owners=sourceOwners();
  owners.google.items[0].url='/api/google-photos/media/g1?w=100';f.update(owners);
  const made=createReviewed(f.service,request()),before=f.store.read(made.id);
  const revision=f.service.readPlaybackControl(made.id).revision;
  const removed=f.service.removeMembers(made.id,[{source:'google',id:'g1'}],revision);
  const entries=[{member:{source:'google',id:'g1'},position:2}],saved=f.store.read(made.id);
  for (const google of [{status:'unavailable'},{status:'available',items:[]},
    {status:'available',items:[owners.google.items[0],owners.google.items[0]]}]) {
    f.update({...owners,google});
    assert.throws(()=>f.service.restoreMembers(made.id,entries,removed.revision),{code:'unresolved-members'});
    assert.deepEqual(f.store.read(made.id),saved);
  }
  f.update(owners);const sourceBefore=structuredClone(owners);
  const restored=f.service.restoreMembers(made.id,entries,removed.revision);
  assert.equal(restored.restored,1);assert.deepEqual(f.store.read(made.id),before);
  assert.deepEqual(owners,sourceBefore);
});

test('restore removed local reference rechecks its saved source observation', t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('../domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('../domain/occurrenceCuration.js');
  const f=fixture(t),owners=sourceOwners(),first=randomUUID(),second=randomUUID();
  owners.local.collections.Scenic=[{localReferenceId:first,url:'one'},{localReferenceId:second,url:'two',rating:7}];f.update(owners);
  const members=[{source:'local',id:first},{source:'local',id:second}];
  const made=createReviewed(f.service,{requestId:randomUUID(),name:'Undo local',members});
  const selected=[members[1]], token=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers(selected,owners));
  const removed=f.service.removeMembers(made.id,selected,f.service.readPlaybackControl(made.id).revision,token);
  const entries=[{member:members[1],position:2}],changed=structuredClone(owners);
  changed.local.collections.Scenic[1].url='new-owner';f.update(changed);
  assert.throws(()=>f.service.restoreMembers(made.id,entries,removed.revision,token),{code:'preview-conflict'});
  assert.deepEqual(f.store.read(made.id).members,[members[0]]);
  f.update(owners);const sourceBefore=structuredClone(owners);
  const restored=f.service.restoreMembers(made.id,entries,removed.revision,token);
  assert.equal(restored.restored,1);assert.deepEqual(f.store.read(made.id).members,members);
  assert.deepEqual(owners,sourceBefore);
});

test('restoring Google into a mixed feed refuses a changed saved local owner', t => {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const store=initializeManualFeedStore(db);
  const owners=sourceOwners();owners.google.items[0].url='/api/google-photos/media/g1?w=100';
  let currentLocal=true;
  const service=createManualFeedService({store,observeOwners:()=>owners,confirmLocalReference:()=>true,confirmLocalCollection:()=>currentLocal});
  const made=store.create(request(),()=>true),before=store.read(made.id);
  const removed=service.removeMembers(made.id,[{source:'google',id:'g1'}],store.readPlaybackControl(made.id).revision);
  const entries=[{member:{source:'google',id:'g1'},position:2}];currentLocal=false;
  assert.throws(()=>service.restoreMembers(made.id,entries,removed.revision),{code:'preview-conflict'});
  assert.deepEqual(store.read(made.id).members,[before.members[0]]);
  currentLocal=true;service.restoreMembers(made.id,entries,removed.revision);
  assert.deepEqual(store.read(made.id),before);
});


test('possible Google proxy IDs are conflict hints, not absolute-origin identity',()=>{
  const {getRootRelativeGoogleProxyId,getPossibleGoogleProxyId}=require('../domain/googlePhotoProxy.js');
  const path='/api/google-photos/media/A%5fB?w=64';
  assert.equal(getPossibleGoogleProxyId(path),'A_B');
  assert.equal(getPossibleGoogleProxyId('https://other.invalid'+path),'A_B');
  assert.equal(getPossibleGoogleProxyId('//other.invalid'+path),'A_B');
  assert.equal(getRootRelativeGoogleProxyId('https://other.invalid'+path),'');
  assert.equal(getPossibleGoogleProxyId('https://other.invalid/unrelated'),'');
  assert.equal(getPossibleGoogleProxyId('ftp://other.invalid'+path),'');
  assert.throws(()=>getPossibleGoogleProxyId('https://other.invalid/api/google-photos/media/%ZZ'));
});

test('Google preview refuses a changed source even when its ID and proxy URL stay the same', t => {
  const input={...request(),members:[{source:'google',id:'g1'}]};
  for (const changed of [
    {googlePickerSessionId:'synthetic-session-b'},
    {googleBaseUrl:'https://example.invalid/b'},
    {googleBaseUrlFetchedAt:200},
    {baseUrl:'https://example.invalid/legacy-b'},
    {mediaFile:{baseUrl:'https://example.invalid/nested-b'}}
  ]) {
    const f=fixture(t),owners=sourceOwners();
    owners.google.items[0]={id:'g1',url:'/api/google-photos/media/g1?w=2560&h=1440',
      googlePickerSessionId:'synthetic-session-a',googleBaseUrl:'https://example.invalid/a',
      googleBaseUrlFetchedAt:100,baseUrl:'https://example.invalid/legacy-a',mediaFile:{baseUrl:'https://example.invalid/nested-a'}};
    f.update(owners);const preview=f.service.preview(input);
    assert.equal(preview.canCreate,true);
    assert(!JSON.stringify(preview).includes('synthetic-session'));
    f.update({...owners,google:{...owners.google,items:[{...owners.google.items[0],...changed}]}});
    assert.throws(()=>f.service.create({...input,expected:preview.revision}),{code:'preview-conflict'});
    assert.equal(f.store.list().feeds.length,0);
  }
});

test('mixed preview observes Google source and permits unrelated curation changes', t => {
  const f=fixture(t),owners=sourceOwners();
  owners.google.items[0]={...owners.google.items[0],googlePickerSessionId:'synthetic-a',rating:3};
  f.update(owners);const first=f.service.preview(request());
  const changed=structuredClone(owners);changed.google.items[0].googlePickerSessionId='synthetic-b';f.update(changed);
  assert.throws(()=>f.service.create({...request(),expected:first.revision}),{code:'preview-conflict'});
  const sameSource=structuredClone(owners);sameSource.google.items[0].rating=8;sameSource.google.items.unshift({id:'other',url:'other-url'});f.update(sameSource);
  const result=f.service.create({...request(),expected:first.revision});
  assert.equal(result.reconciled,false);assert.equal(f.store.list().feeds.length,1);
});

test('missing Google observation is refused while a current committed retry reconciles', t => {
  const f=fixture(t),input={...request(),members:[{source:'google',id:'g1'}]},preview=f.service.preview(input);
  const missingObservation=preview.revision.split('.')[0];
  assert.throws(()=>f.service.create({...input,expected:missingObservation}),{code:'preview-conflict'});
  assert.equal(f.store.list().feeds.length,0);
  const fresh=f.service.preview(input);const made=f.service.create({...input,expected:fresh.revision});
  f.update({});const retry=f.service.create({...input,expected:fresh.revision});
  assert.equal(retry.reconciled,true);assert.equal(retry.id,made.id);assert.equal(f.store.list().feeds.length,1);
  assert.throws(()=>f.service.create({...input,expected:missingObservation}),{code:'preview-conflict'});
});


test('manual Gallery retains reference owners for pending source decisions', t => {
  const { GOOGLE_SOURCE_UNDO } = require('../domain/googleSourceReview.js');
  const { projectPermanentGallery } = require('../domain/permanentGallery.js');
  const f = fixture(t), owners = sourceOwners(), url = '/api/google-photos/media/g1?w=200';
  owners.google.items[0].url = url; f.update(owners);
  const mixed = createReviewed(f.service, {...request(),name:'Mixed owners'});
  const onlyGoogle = createReviewed(f.service, {...request(),requestId:'1d850243-3496-41ed-872b-33845b0980e2',
    name:'Google owner',members:[{source:'google',id:'g1'}]});
  const row = owners.local.collections.Scenic[0];
  row.url = url; row.loved = true; row[GOOGLE_SOURCE_UNDO] = {synthetic:true};
  owners.local.collections = {'Google Photos':[row]};
  owners.google.items[0][GOOGLE_SOURCE_UNDO] = {synthetic:true};
  f.update(owners);
  const scope = `manual:${mixed.id}`, snapshot = f.service.gallerySnapshot(scope);
  assert.deepEqual(snapshot.entries.map(entry => entry.source),['local','google']);
  const project = (selected, manualGallery) => projectPermanentGallery({collections:owners.local.collections,
    googlePhotos:owners.google.items,manualGallery,scope:selected,page:1,pageSize:24});
  const mixedPage = project(scope,snapshot);
  assert.equal(mixedPage.photos.length,1,'same URLs still project once');
  assert.equal(mixedPage.photos[0].sourceReviewPending,undefined,'the retained local owner has no Google decision');
  const googleScope = `manual:${onlyGoogle.id}`, googleSnapshot = f.service.gallerySnapshot(googleScope);
  assert.deepEqual(googleSnapshot.entries.map(entry => entry.source),['google']);
  assert.equal(project(googleScope,googleSnapshot).photos[0].sourceReviewPending,true);
  assert.deepEqual(f.store.read(mixed.id).members,request().members,'the read does not change membership');
});
