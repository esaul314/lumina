// Real loopback HTTP and SQLite; synthetic data only, no app config or user files.
const test = require('node:test'), assert = require('node:assert/strict');
const http = require('node:http'), express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { createAccessBoundary } = require('./accessBoundary.js');
const { createManualFeedRouter } = require('./manualFeedRoutes.js');
const { initializeManualFeedStore } = require('./services/manualFeedStore.js');
const { createManualFeedService } = require('./services/manualFeedService.js');

const input = () => ({ requestId: '75f2a975-826c-4cb2-8813-f30c94ff7031', name: 'Private set',
  members: [{ source: 'google', id: 'g2' }, { source: 'google', id: 'g1' }] });
const sources = () => ({
  local: { status: 'available', collections: { Scenic: [{ localReferenceId: 'l1', url: 'secret-url', comment: 'PRIVATE-COMMENT' }] } },
  google: { status: 'available', items: [{ id: 'g1', url: 'private-google-url' }, { id:'g2', url:'private-google-url-2' }] }
});
const fixture = async (t, { missing = false, loseCommit = false, onPlaybackChange, inspectCachedMedia, previewVisibility, prepareLocalSelection } = {}) => {
  const db = new DatabaseSync(':memory:'); let fault = false, selected = false, owners = sources();
  const adapter = { prepare: db.prepare.bind(db), exec(sql) {
    const result = db.exec(sql);
    if (sql === 'COMMIT' && fault) { fault = false; throw new Error('PRIVATE-INTERNAL-ERROR'); }
    return result;
  } };
  const store = initializeManualFeedStore(adapter);
  const service = createManualFeedService({ store, observeOwners: () => owners, canDeleteFeed: () => !selected, inspectCachedMedia, previewVisibility, confirmLocalReference:()=>true, confirmLocalMissing:()=>true, confirmLocalCollection:()=>true });
  if (prepareLocalSelection) service.prepareLocalSelection = prepareLocalSelection;
  const app = express(), server = http.createServer(app);
  const access = createAccessBoundary({ getPort: () => server.address().port });
  app.use(access.middleware); app.use(express.json());
  app.use('/api/admin/manual-feeds', createManualFeedRouter({ accessMiddleware: access.middleware, onPlaybackChange, ...(missing ? {} : { service }) }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const previewRevisions = new Map();
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); });
  return { db, origin, seed: value => store.create(value, () => true), update: value => { owners = value; }, select: value => { selected = value; }, fault: () => { fault = loseCommit; },
    // Existing fixture setup follows the client contract and retains retry revisions.
    request: async (method, suffix = '', body, source = origin, raw = false) => {
      if (!raw && method === 'POST' && suffix === '' && source === origin && body && !('expected' in body)) {
        try {
          if (!previewRevisions.has(body.requestId)) previewRevisions.set(body.requestId, service.preview(body).revision);
          body = {...body, expected:previewRevisions.get(body.requestId)};
        } catch { /* Invalid fixture bodies still reach the real route. */ }
      }
      const response = await fetch(origin + '/api/admin/manual-feeds' + suffix, {
        method, ...(source === null ? {} : { headers: { Origin: source, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) } }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const text = await response.text();
      const parsed = response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
      if (method === 'POST' && suffix === '/preview' && response.ok && parsed?.revision) previewRevisions.set(body.requestId, parsed.revision);
      return { status: response.status, cache: response.headers.get('cache-control'), raw:text, body:parsed };
    }
  };
};

test('manual-feed router requires the real access boundary', () => {
  assert.throws(() => createManualFeedRouter({}), /access boundary required/);
});

test('missing service fails closed and foreign or absent Origin cannot mutate', async t => {
  const f = await fixture(t, { missing: true });
  const missing = await f.request('GET');
  assert.equal(missing.status, 503); assert.equal(missing.cache, 'no-store');
  assert.equal((await f.request('POST', '', input(), null)).status, 403);
  assert.equal((await f.request('POST', '', input(), 'https://foreign.example')).status, 403);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});


test('explicit local row review crosses the HTTP boundary intact and malformed observations are refused', async t => {
  const calls=[], id=require('node:crypto').randomUUID();
  const f=await fixture(t,{prepareLocalSelection:selection=>{
    calls.push(selection);
    return {reference:{source:'local',id},sourceExpected:'f'.repeat(64)};
  }});
  const occurrence={index:2,expected:'a'.repeat(64),savedExpected:'b'.repeat(64),rawExpected:'c'.repeat(64)};
  const body={scope:'local:Pool',url:'fixture-url',occurrence};
  const response=await f.request('POST','/prepare-local-selection',body);
  assert.equal(response.status,200); assert.deepEqual(calls,[body]);
  assert.equal(response.body.reference.id,id);
  for (const bad of [
    {...occurrence,index:-1},{...occurrence,index:1.5},{...occurrence,expected:'bad'},
    {...occurrence,savedExpected:undefined},{...occurrence,rawExpected:'A'.repeat(64)},
    {...occurrence,extra:true},null,[],{...occurrence,pool:'other'}
  ]) assert.equal((await f.request('POST','/prepare-local-selection',{...body,occurrence:bad})).status,400);
  assert.equal((await f.request('POST','/prepare-local-selection',{...body,existingOnly:true})).status,400);
  assert.equal(calls.length,1,'invalid requests never reach the owner');
  assert.equal((await f.request('POST','/prepare-local-selection',{scope:'local:Pool',url:'fixture-url'})).status,200);
  assert.deepEqual(calls[1],{scope:'local:Pool',url:'fixture-url'},'old clients remain accepted');
});

test('create requires its reviewed preview and cannot replay after deletion', async t => {
  const f = await fixture(t), data = input();
  assert.equal((await f.request('POST', '', data, f.origin, true)).status, 400);
  const preview = await f.request('POST', '/preview', data);
  assert.equal(preview.status, 200);
  const reviewed = {...data, expected:preview.body.revision};
  const created = await f.request('POST', '', reviewed, f.origin, true);
  assert.equal(created.status, 201);
  assert.equal((await f.request('POST', '', reviewed, f.origin, true)).body.reconciled, true);
  const control = await f.request('GET', `/${created.body.id}/playback`);
  assert.equal((await f.request('DELETE', `/${created.body.id}`, {expectedRevision:control.body.revision})).status, 200);
  const stale = await f.request('POST', '', reviewed, f.origin, true);
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'preview-conflict');
  assert.equal((await f.request('GET')).body.feeds.length, 0);
});

test('lost acknowledgement followed by deletion leaves a stale retry unconfirmed', async t => {
  const f = await fixture(t, {loseCommit:true}), data = input();
  const preview = await f.request('POST', '/preview', data);
  const reviewed = {...data, expected:preview.body.revision};
  f.fault();
  const uncertain = await f.request('POST', '', reviewed, f.origin, true);
  assert.equal(uncertain.status, 503); assert.equal(uncertain.body.code, 'unconfirmed');
  const feeds = await f.request('GET'); assert.equal(feeds.body.feeds.length, 1);
  const id = feeds.body.feeds[0].id;
  const control = await f.request('GET', `/${id}/playback`);
  assert.equal((await f.request('DELETE', `/${id}`, {expectedRevision:control.body.revision})).status, 200);
  const retry = await f.request('POST', '', reviewed, f.origin, true);
  assert.equal(retry.status, 409); assert.equal(retry.body.code, 'preview-conflict');
  assert.equal((await f.request('GET')).body.feeds.length, 0);
});

test('manual scope resolves current source identity without assigning IDs and rejects equal URL ambiguity', async t => {
  const f=await fixture(t), owners=sources(), localId=require('node:crypto').randomUUID(), googleUrl='/api/google-photos/media/g1?w=200';
  owners.local.collections.Scenic[0].localReferenceId=localId;owners.google.items[0].url=googleUrl;f.update(owners);
  const made=await f.request('POST','',{...input(),members:[{source:'local',id:localId},{source:'google',id:'g1'}]});
  assert.equal(made.status,201);
  const local=await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:'secret-url'});
  assert.equal(local.status,200);assert.equal(local.body.reference.id,localId);assert.match(local.body.sourceExpected,/^[a-f0-9]{64}$/);
  assert.equal(local.body.observation,undefined,'old response shape remains unchanged');
  const observedLocal=await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:'secret-url',includeObservation:true});
  assert.equal(observedLocal.status,200);assert.equal(observedLocal.body.sourceExpected,local.body.sourceExpected);
  assert.deepEqual(observedLocal.body.observation,{pool:'Scenic',position:0});
  const google=await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:googleUrl});
  assert.deepEqual(google.body,{capability:'manual-selection-v1',reference:{source:'google',id:'g1'}});
  const observedGoogle=await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:googleUrl,includeObservation:true});
  assert.equal(observedGoogle.status,200);assert.deepEqual(observedGoogle.body.observation,{position:0});
  assert.equal((await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:googleUrl,includeObservation:false})).status,400);
  owners.local.collections.Scenic[0].url=googleUrl;
  const ambiguous=await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:googleUrl});
  assert.equal(ambiguous.status,409);assert.equal(ambiguous.body.code,'unresolved-members');
  assert.equal((await f.request('POST','/resolve-manual-selection',{id:made.body.id,url:googleUrl},null)).status,403);
});




test('one unique local member remains selectable when another saved member is missing', async t => {
  const {randomUUID}=require('node:crypto'), f=await fixture(t),owners=sources();
  const present=randomUUID(),missing=randomUUID(),other=randomUUID();
  owners.local.collections.Scenic[0].localReferenceId=present;f.update(owners);
  const made=f.seed({requestId:randomUUID(),name:'Synthetic local saved feed',
    members:[{source:'local',id:present},{source:'local',id:missing}]});
  const picked=await f.request('POST','/resolve-manual-selection',{
    id:made.id,url:'secret-url',includeObservation:true
  });
  assert.equal(picked.status,200);
  assert.equal(picked.body.reference.id,present);assert.deepEqual(picked.body.observation,{pool:'Scenic',position:0});
  assert.match(picked.body.sourceExpected,/^[a-f0-9]{64}$/);
  owners.local.collections['manual:'+made.id]=[];f.update(owners);
  assert.equal((await f.request('POST','/resolve-manual-selection',{
    id:made.id,url:'secret-url',includeObservation:true
  })).status,409,'a colliding local category must fail closed for local references too');
  delete owners.local.collections['manual:'+made.id];
  owners.local.collections.Other=[{localReferenceId:other,url:'secret-url'}];f.update(owners);
  const ambiguous=await f.request('POST','/resolve-manual-selection',{
    id:made.id,url:'secret-url',includeObservation:true
  });
  assert.equal(ambiguous.status,409,'a missing member plus duplicate source rows cannot be disambiguated');
});

test('one Google member remains selectable when another saved member is unavailable', async t => {
  const f=await fixture(t),owners=sources();
  owners.google.items=[
    {id:'g1',url:'/api/google-photos/media/g1'},
    {id:'g2',url:'/api/google-photos/media/g2'}
  ];f.update(owners);
  const made=await f.request('POST','',input()),id=made.body.id;
  owners.google.items=[owners.google.items[0]];f.update(owners);
  const picked=await f.request('POST','/resolve-manual-selection',{
    id,url:'/api/google-photos/media/g1',includeObservation:true
  });
  assert.equal(picked.status,200);
  assert.deepEqual(picked.body,{capability:'manual-selection-v1',reference:{source:'google',id:'g1'},observation:{position:0}});
  assert.equal((await f.request('GET','/'+id)).body.members.some(member=>member.status==='missing'),true);
  owners.local.collections['manual:'+id]=[];f.update(owners);
  assert.equal((await f.request('POST','/resolve-manual-selection',{
    id,url:'/api/google-photos/media/g1',includeObservation:true
  })).status,409,'a colliding local category must fail closed');
  delete owners.local.collections['manual:'+id];
  owners.google.items.push({id:'unsaved',url:null});f.update(owners);
  assert.equal((await f.request('POST','/resolve-manual-selection',{
    id,url:'/api/google-photos/media/g1',includeObservation:true
  })).status,200,'an unrelated unsaved malformed URL does not block a valid selected member');
  owners.google.items.pop();
  owners.google.items.push({id:'g2',url:'/api/google-photos/media/g1'});f.update(owners);
  assert.equal((await f.request('POST','/resolve-manual-selection',{
    id,url:'/api/google-photos/media/g1',includeObservation:true
  })).status,409,'another saved member with a mismatched proxy ID is not silently ignored');
  owners.google.items[1].url='/api/google-photos/media/g2';
  owners.google.items.push({...owners.google.items[1]});f.update(owners);
  assert.equal((await f.request('POST','/resolve-manual-selection',{
    id,url:'/api/google-photos/media/g1',includeObservation:true
  })).status,409,'an ambiguous duplicate saved ID is not silently ignored');
});

test('multi-item manual selection can bind its preview to the prior global feed revision', async t => {
  const f=await fixture(t),owners=sources();
  owners.google.items=[
    {id:'g1',url:'/api/google-photos/media/g1'},
    {id:'g2',url:'/api/google-photos/media/g2'}
  ];f.update(owners);
  const made=await f.request('POST','',input()),id=made.body.id;
  const control=await f.request('GET','/'+id+'/playback');
  const selection=await f.request('POST','/resolve-google-selection',{observations:owners.google.items.map(item=>
    ({scope:'manual:'+id,url:item.url}))});
  assert.equal(selection.status,200);
  const removed=await f.request('POST','/'+id+'/members/remove',{
    members:[{source:'google',id:'g1'}],expectedRevision:control.body.revision
  });
  assert.equal(removed.status,200);
  const payload={requestId:require('node:crypto').randomUUID(),name:'Snapshot after change',members:selection.body.members};
  const preview=await f.request('POST','/preview',payload);assert.equal(preview.status,200);
  assert.notEqual(preview.body.revision,control.body.revision,'a saved-feed membership change advances the global revision');
  const stale=await f.request('POST','',{...payload,expected:control.body.revision},f.origin,true);
  assert.equal(stale.status,409);assert.equal(stale.body.code,'preview-conflict');
});

test('mixed preview and create preserve source-qualified order and remain disabled', async t => {
  const f=await fixture(t), members=[{source:'google',id:'g1'},{source:'local',id:'l1'}], data={...input(),members};
  const preview=await f.request('POST','/preview',data);
  assert.equal(preview.status,200);assert.equal(preview.body.canCreate,true);
  const made=await f.request('POST','',{...data,expected:preview.body.revision},f.origin,true);
  assert.equal(made.status,201);assert.equal(made.body.playbackEnabled,false);
  const saved=await f.request('GET',`/${made.body.id}`);
  assert.deepEqual(saved.body.members.map(row=>row.reference),members);
});

test('local pilot refuses mixed create even with a Google preview revision', async t => {
  const f = await fixture(t), google = {...input(),members:[{source:'google',id:'g1'}]};
  const preview = await f.request('POST', '/preview', google);
  assert.equal(preview.status, 200);
  for (const members of [[{source:'local',id:'l1'}, {source:'google',id:'g1'}]]) {
    const result = await f.request('POST', '', {...input(),members,expected:preview.body.revision}, f.origin, true);
    assert.equal(result.status, 409); assert.equal(result.body.code, 'preview-conflict');
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});

test('admin previews, creates, lists and reads without leaking source metadata', async t => {
  const f = await fixture(t), data = input();
  const preview = await f.request('POST', '/preview', data);
  assert.equal(preview.status, 200); assert.equal(preview.cache, 'no-store'); assert.equal(preview.body.capability, 'manual-feeds-v1');
  assert.equal(preview.body.canCreate, true); assert(!preview.raw.includes('PRIVATE-COMMENT')); assert(!preview.raw.includes('secret-url'));
  const created = await f.request('POST', '', data);
  assert.equal(created.status, 201); assert.equal(created.body.playbackEnabled, false);
  const list = await f.request('GET');
  assert.equal(list.status, 200); assert.equal(list.body.feeds.length, 1); assert.equal(list.body.feeds[0].memberCount, 2);
  assert(!list.raw.includes('g1')); assert(!list.raw.includes('l1'));
  const read = await f.request('GET', '/' + created.body.id);
  assert.equal(read.status, 200); assert.equal(read.cache, 'no-store');
  assert.deepEqual(read.body.members.map(member => member.status), ['resolved', 'resolved']);
  assert(!read.raw.includes('PRIVATE-COMMENT')); assert(!read.raw.includes('private-google-url'));
  assert.equal((await f.request('GET', '/unknown')).status, 400);
  assert.equal((await f.request('GET', '/1d850243-3496-41ed-872b-33845b0980e2')).status, 404);
  assert.equal((await f.request('POST', '', { ...data, members: [] })).status, 400);
});

test('stale selection and name conflicts fail closed without inserting', async t => {
  const f = await fixture(t), data = input();
  assert.equal((await f.request('POST', '/preview', data)).body.canCreate, true);
  const changed = sources(); changed.google.items = []; f.update(changed);
  const stale = await f.request('POST', '', data);
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'unresolved-members');
  f.update(sources());
  const collision = await f.request('POST', '', { ...data, name: 'SCENIC' });
  assert.equal(collision.status, 409); assert.equal(collision.body.code, 'name-conflict');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});

test('uncertain commit is sanitized; identical retry reconciles without source availability', async t => {
  const f = await fixture(t, { loseCommit: true }), data = input();
  assert.equal((await f.request('POST', '/preview', data)).status, 200);
  f.fault();
  const uncertain = await f.request('POST', '', data);
  assert.equal(uncertain.status, 503); assert.equal(uncertain.body.code, 'unconfirmed');
  assert(!uncertain.raw.includes('PRIVATE-INTERNAL-ERROR'));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 1);
  f.update({});
  const retry = await f.request('POST', '', data);
  assert.equal(retry.status, 200); assert.equal(retry.body.reconciled, true);
  const conflict = await f.request('POST', '', { ...data, name: 'Changed' });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.code, 'request-conflict');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 1);
});


test('invalid or asynchronous service results never become success or leak extra fields', async t => {
  const app = express(), server = http.createServer(app);
  const access = createAccessBoundary({ getPort: () => server.address().port });
  app.use(access.middleware); app.use(express.json());
  const fake = { create: () => Promise.resolve({}), list: () => ({ feeds: [], complete: true, secret: 'PRIVATE-EXTRA' }),
    resolveGoogleSelection: () => [{ source: 'google', id: 'g1' }] };
  app.use('/api/admin/manual-feeds', createManualFeedRouter({ accessMiddleware: access.middleware, service: fake }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const list = await fetch(origin + '/api/admin/manual-feeds');
  assert.equal(list.status, 200);
  assert(!(await list.text()).includes('PRIVATE-EXTRA'));
  const result = await fetch(origin + '/api/admin/manual-feeds', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input(), expected:'fixture-revision' }) });
  assert.equal(result.status, 503);
  assert.equal((await result.json()).code, 'unconfirmed');
  const incomplete = await fetch(origin + '/api/admin/manual-feeds/resolve-google-selection', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ observations: [{ scope: 'google-cache', url: 'a' }, { scope: 'google-cache', url: 'b' }] }) });
  assert.equal(incomplete.status, 503); assert.equal((await incomplete.json()).code, 'unconfirmed');
});


test('a rejected asynchronous adapter is contained and never acknowledged as saved', async t => {
  const app = express(), server = http.createServer(app);
  const access = createAccessBoundary({ getPort: () => server.address().port });
  app.use(access.middleware); app.use(express.json());
  const fake = { create: () => Promise.reject(new Error('PRIVATE-ASYNC-ERROR')) };
  app.use('/api/admin/manual-feeds', createManualFeedRouter({ accessMiddleware: access.middleware, service: fake }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const result = await fetch(origin + '/api/admin/manual-feeds', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input(), expected:'fixture-revision' }) });
  assert.equal(result.status, 503);
  const raw = await result.text();
  assert(!raw.includes('PRIVATE-ASYNC-ERROR'));
  assert.equal(JSON.parse(raw).code, 'unconfirmed');
  await new Promise(setImmediate);
});

test('preview strips unexpected adapter fields and refuses an inconsistent ready claim', async t => {
  const app = express(), server = http.createServer(app);
  const access = createAccessBoundary({ getPort: () => server.address().port });
  let inconsistent = false;
  const fake = { preview: () => ({
    name: 'Private set', canCreate: true, reason: null, revision:'fixture-revision', secret: 'PRIVATE-ROOT',
    members: [
      { reference: { source: 'google', id: 'g2' }, status: inconsistent ? 'missing' : 'resolved',
        observation: { position: 1, secret: 'PRIVATE-ROW' }, secret: 'PRIVATE-MEMBER' },
      { reference: { source: 'google', id: 'g1' }, status: 'resolved', observation: { position: 0, url: 'PRIVATE-URL' } }
    ]
  }) };
  app.use(access.middleware); app.use(express.json());
  app.use('/api/admin/manual-feeds', createManualFeedRouter({ accessMiddleware: access.middleware, service: fake }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const preview = () => fetch(origin + '/api/admin/manual-feeds/preview', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input()) });
  const valid = await preview(), raw = await valid.text();
  assert.equal(valid.status, 200); assert(!raw.includes('PRIVATE-'));
  inconsistent = true;
  const invalid = await preview();
  assert.equal(invalid.status, 503); assert.equal((await invalid.json()).code, 'unconfirmed');
});

test('Google selection bridge validates current cache owner and never exposes source rows', async t => {
  const f = await fixture(t);
  const owners = sources();
  owners.google.items = [{ id: 'g1', url: '/api/google-photos/media/g1?w=100', secret: 'PRIVATE-ROW' }];
  f.update(owners);
  const body = { observations: [{ scope: 'google-cache', url: owners.google.items[0].url }] };
  assert.equal((await f.request('POST', '/resolve-google-selection', body, null)).status, 403);
  const resolved = await f.request('POST', '/resolve-google-selection', body);
  assert.equal(resolved.status, 200); assert.equal(resolved.cache, 'no-store');
  assert.deepEqual(resolved.body, { capability: 'google-selection-v1', members: [{ source: 'google', id: 'g1' }] });
  assert(!resolved.raw.includes('PRIVATE-ROW')); assert(!resolved.raw.includes('/api/'));
  owners.google.items[0].url = '/api/google-photos/media/g1?w=200';
  const stale = await f.request('POST', '/resolve-google-selection', body);
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'unresolved-members');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 0);
});

test('playback control uses origin and fresh revision; uncertain commit requires a fresh read', async t => {
  const f=await fixture(t,{loseCommit:true}), owners=sources();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'}];f.update(owners);
  const payload={...input(),members:[{source:'google',id:'g1'}]};
  const created=await f.request('POST','',payload), id=created.body.id, suffix='/'+id+'/playback';
  assert.equal(created.status,201);
  const control=await f.request('GET',suffix);assert.equal(control.status,200);assert.equal(control.cache,'no-store');
  assert.equal(control.body.enabled,false);
  const set={enabled:true,expectedRevision:control.body.revision};
  assert.equal((await f.request('PATCH',suffix,set,null)).status,403);
  assert.equal((await f.request('PATCH',suffix,{...set,extra:true})).status,400);
  f.fault();const uncertain=await f.request('PATCH',suffix,set);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');
  const after=await f.request('GET',suffix);assert.equal(after.body.enabled,true);
  assert.notEqual(after.body.revision,control.body.revision);
  const stale=await f.request('PATCH',suffix,{enabled:false,expectedRevision:control.body.revision});
  assert.equal(stale.status,409);assert.equal(stale.body.code,'playback-conflict');
  f.update({...owners,google:{status:'unavailable'}});
  const disabled=await f.request('PATCH',suffix,{enabled:false,expectedRevision:after.body.revision});
  assert.equal(disabled.status,200);assert.equal(disabled.body.enabled,false);
  const refused=await f.request('PATCH',suffix,{enabled:true,expectedRevision:disabled.body.revision});
  assert.equal(refused.status,409);assert.equal(refused.body.code,'unresolved-members');
  assert.equal((await f.request('GET','/not-an-id/playback')).status,400);
});


test('post-commit playback refresh failure is unconfirmed, even if it carries a conflict code', async t => {
  let calls=0;
  const f=await fixture(t,{onPlaybackChange:()=>{calls++;throw Object.assign(new Error('private'),{code:'playback-conflict'});}});
  const owners=sources();owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'}];f.update(owners);
  const created=await f.request('POST','',{...input(),members:[{source:'google',id:'g1'}]});
  const suffix='/'+created.body.id+'/playback',before=await f.request('GET',suffix);
  const changed=await f.request('PATCH',suffix,{enabled:true,expectedRevision:before.body.revision});
  assert.equal(changed.status,503);assert.equal(changed.body.code,'unconfirmed');assert(!changed.raw.includes('private'));assert.equal(calls,1);
  const after=await f.request('GET',suffix);assert.equal(after.body.enabled,true);
  assert.notEqual(after.body.revision,before.body.revision);
});


test('lost playback acknowledgement refreshes the committed state exactly once before returning unconfirmed', async t => {
  let calls=0;
  const f=await fixture(t,{loseCommit:true,onPlaybackChange:()=>{calls++;}});
  const owners=sources();owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'}];f.update(owners);
  const created=await f.request('POST','',{...input(),members:[{source:'google',id:'g1'}]});
  const suffix='/'+created.body.id+'/playback',before=await f.request('GET',suffix);f.fault();
  const changed=await f.request('PATCH',suffix,{enabled:true,expectedRevision:before.body.revision});
  assert.equal(changed.status,503);assert.equal(changed.body.code,'unconfirmed');assert.equal(calls,1);
  const after=await f.request('GET',suffix);assert.equal(after.body.enabled,true);
  const stale=await f.request('PATCH',suffix,{enabled:false,expectedRevision:before.body.revision});
  assert.equal(stale.status,409);assert.equal(calls,1,'definitive conflicts do not refresh');
});

test('rename requires an observed revision and preserves the creation retry result', async t => {
  const f = await fixture(t);
  const created = await f.request('POST', '', input());
  assert.equal(created.status, 201);
  const id = created.body.id, control = await f.request('GET', `/${id}/playback`);
  const changed = await f.request('PATCH', `/${id}`, {name:'  Renamed  ',expectedRevision:control.body.revision});
  assert.equal(changed.status, 200);
  assert.equal(changed.body.name, 'Renamed');
  const stale = await f.request('PATCH', `/${id}`, {name:'Other',expectedRevision:control.body.revision});
  assert.equal(stale.status, 409);
  const retry = await f.request('POST', '', input());
  assert.equal(retry.status, 200);
  assert.equal(retry.body.reconciled, true);
  assert.equal(retry.body.name, 'Renamed');
  const read = await f.request('GET', `/${id}`);
  assert.deepEqual(read.body.members.map(item=>item.reference), input().members);
});

test('HTTP adds Google references to a local feed under the current control revision', async t => {
  const f=await fixture(t,{previewVisibility:(_id,rows)=>({count:rows.length,reasons:{}})}), owners=sources();
  owners.google.items[0].url='/api/google-photos/media/g1?w=200'; f.update(owners);
  const local={...input(),members:[{source:'local',id:'l1'}]};
  const made=await f.request('POST','',local); assert.equal(made.status,201);
  const path=`/${made.body.id}/members`, control=await f.request('GET',`/${made.body.id}/playback`);
  const body={members:[{source:'google',id:'g1'}],expectedRevision:control.body.revision};
  const added=await f.request('POST',path,body); assert.equal(added.status,200);
  const read=await f.request('GET',`/${made.body.id}`);
  assert.equal(read.status,200); assert.equal(read.body.visibleCount,2);
  assert.deepEqual(read.body.members.map(row=>row.reference),[...local.members,...body.members]);
  const stale=await f.request('POST',path,body); assert.equal(stale.status,409);
  assert.equal((await f.request('GET',`/${made.body.id}`)).body.members.length,2);
});

test('append requires current revision and origin, preserves membership and reports a lost commit honestly', async t => {
  let refreshes=0;const f=await fixture(t,{loseCommit:true,onPlaybackChange:()=>{refreshes++;}}),owners=sources();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'},{id:'g2',url:'/api/google-photos/media/g2?w=100',secret:'PRIVATE'}];
  f.update(owners);
  const created=await f.request('POST','',{...input(),members:[{source:'google',id:'g1'}]});
  const id=created.body.id, control=await f.request('GET',`/${id}/playback`);
  const body={members:[{source:'google',id:'g2'}],expectedRevision:control.body.revision}, suffix=`/${id}/members`;
  assert.equal((await f.request('POST',suffix,body,null)).status,403);
  assert.equal((await f.request('POST',suffix,{...body,extra:true})).status,400);
  assert.equal((await f.request('POST',suffix,{...body,members:[{source:'local',id:'l1'}]})).status,400);
  assert.equal((await f.request('POST',suffix,{...body,members:[body.members[0],body.members[0]]})).status,400);
  f.fault();const uncertain=await f.request('POST',suffix,body);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');assert(!uncertain.raw.includes('PRIVATE'));
  assert.equal(refreshes,1);
  const read=await f.request('GET',`/${id}`);
  assert.deepEqual(read.body.members.map(row=>row.reference),[{source:'google',id:'g1'},{source:'google',id:'g2'}]);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');
  assert.equal(refreshes,1,'a definitive conflict must not refresh or retry');
  const now=await f.request('GET',`/${id}/playback`);
  assert.equal((await f.request('POST',suffix,{...body,expectedRevision:now.body.revision})).body.code,'member-conflict');
});

test('append returns unconfirmed if projection refresh fails after a committed write', async t => {
  let calls=0;
  const f=await fixture(t,{onPlaybackChange:()=>{calls++;throw new Error('PRIVATE-REFRESH');}}),owners=sources();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'},{id:'g2',url:'/api/google-photos/media/g2?w=100'}];f.update(owners);
  const created=await f.request('POST','',{...input(),members:[{source:'google',id:'g1'}]});
  const id=created.body.id, control=await f.request('GET',`/${id}/playback`), suffix=`/${id}/members`;
  const body={members:[{source:'google',id:'g2'}],expectedRevision:control.body.revision};
  const result=await f.request('POST',suffix,body);
  assert.equal(result.status,503);assert.equal(result.body.code,'unconfirmed');assert(!result.raw.includes('PRIVATE'));
  assert.equal(calls,1);
  assert.equal((await f.request('GET',`/${id}`)).body.members.length,2);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');
  assert.equal(calls,1);
});

test('removal requires a current revision, never deletes source data, and reports lost commit honestly', async t => {
  let refreshes=0;const f=await fixture(t,{loseCommit:true,onPlaybackChange:()=>{refreshes++;}}),owners=sources();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100',rating:7},{id:'g2',url:'/api/google-photos/media/g2?w=100',comment:'PRIVATE'}];
  f.update(owners);const before=structuredClone(owners);
  const created=await f.request('POST','',{...input(),members:[{source:'google',id:'g1'},{source:'google',id:'g2'}]});
  const id=created.body.id,control=await f.request('GET',`/${id}/playback`),suffix=`/${id}/members/remove`;
  const body={members:[{source:'google',id:'g1'}],expectedRevision:control.body.revision};
  assert.equal((await f.request('POST',suffix,body,null)).status,403);
  assert.equal((await f.request('POST',suffix,{...body,extra:true})).status,400);
  assert.equal((await f.request('POST',suffix,{...body,members:[{source:'local',id:'x'}]})).status,400);
  f.fault();const uncertain=await f.request('POST',suffix,body);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');assert(!uncertain.raw.includes('PRIVATE'));
  assert.equal(refreshes,1);assert.deepEqual(owners,before);
  const current=await f.request('GET',`/${id}`);
  assert.deepEqual(current.body.members.map(row=>row.reference),[{source:'google',id:'g2'}]);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');assert.equal(refreshes,1);
  const now=await f.request('GET',`/${id}/playback`);
  assert.equal((await f.request('POST',suffix,{members:[{source:'google',id:'g2'}],expectedRevision:now.body.revision})).body.code,'empty-feed');
});

test('moving a reference requires origin and fresh revision and reports lost commit without replay', async t => {
  let refreshes=0;const f=await fixture(t,{loseCommit:true,onPlaybackChange:()=>{refreshes++;}});
  const made=await f.request('POST','',input()),id=made.body.id,control=await f.request('GET',`/${id}/playback`),suffix=`/${id}/members/move`;
  const body={member:{source:'google',id:'g1'},position:1,expectedRevision:control.body.revision};
  assert.equal((await f.request('POST',suffix,body,null)).status,403);
  assert.equal((await f.request('POST',suffix,{...body,extra:true})).status,400);
  for(const bad of [0,201,1.5,'1']) assert.equal((await f.request('POST',suffix,{...body,position:bad})).status,400);
  f.fault();const uncertain=await f.request('POST',suffix,body);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');assert.equal(refreshes,1);
  const saved=await f.request('GET',`/${id}`);
  assert.deepEqual(saved.body.members.map(row=>row.reference),[input().members[1],input().members[0]]);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');assert.equal(refreshes,1);
  const now=await f.request('GET',`/${id}/playback`);
  assert.equal((await f.request('POST',suffix,{...body,expectedRevision:now.body.revision})).body.code,'position-unchanged');
});

test('saved-feed preview refuses inconsistent reason counts and never exposes source rows', async t => {
  const app=express(),server=http.createServer(app),access=createAccessBoundary({getPort:()=>server.address().port});
  const id='1d850243-3496-41ed-872b-33845b0980e2';
  const result={id,name:'Fixture',playbackEnabled:false,visibleCount:0,exclusionReasons:{rating:1},
    members:[{reference:{source:'google',id:'g1'},status:'resolved',observation:{position:0,private:'PRIVATE-ROW'}}]};
  app.use(access.middleware);app.use(express.json());
  app.use('/api/admin/manual-feeds',createManualFeedRouter({accessMiddleware:access.middleware,service:{read:()=>result}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const url='http://127.0.0.1:'+server.address().port+'/api/admin/manual-feeds/'+id;
  let response=await fetch(url),raw=await response.text();
  assert.equal(response.status,200);assert(!raw.includes('PRIVATE-ROW'));
  assert.deepEqual(JSON.parse(raw).exclusionReasons,{rating:1});
  for(const reasons of [{rating:2},{bogus:1},{rating:-1},null]){
    result.exclusionReasons=reasons;response=await fetch(url);assert.equal(response.status,503);
  }
  result.visibleCount=null;result.exclusionReasons=null;response=await fetch(url);assert.equal(response.status,200);
  result.visibleCount=0;result.exclusionReasons={rating:1};result.members[0].status='missing';
  response=await fetch(url);assert.equal(response.status,503);
});


test('creation at the feed limit returns a clear conflict', async t => {
  const { randomUUID } = require('node:crypto'), f = await fixture(t);
  const insert = f.db.prepare('INSERT INTO manual_feeds (id,name,name_key,request_id,request_hash) VALUES (?,?,?,?,?)');
  for (let i = 0; i < 200; i++) insert.run(randomUUID(), `Set ${i}`, `set ${i}`, randomUUID(), 'fixture');
  const response = await f.request('POST', '', input());
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'feed-limit');
  assert.match(response.body.error, /200/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n, 200);
});

test('feed deletion is origin-checked and refuses selected, enabled or stale feeds', async t => {
  const f=await fixture(t), owners=sources();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=100'}]; f.update(owners);
  const payload={...input(),members:[{source:'google',id:'g1'}]};
  const created=await f.request('POST','',payload), id=created.body.id;
  const other=await f.request('POST','',{...payload,requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Other'});
  const control=await f.request('GET',`/${id}/playback`), body={expectedRevision:control.body.revision};
  assert.equal((await f.request('DELETE',`/${id}`,body,'https://foreign.example')).status,403);
  f.select(true);
  const selected=await f.request('DELETE',`/${id}`,body);
  assert.equal(selected.status,409); assert.equal(selected.body.code,'feed-in-use');
  f.select(false);
  const enabled=await f.request('PATCH',`/${id}/playback`,{enabled:true,expectedRevision:body.expectedRevision});
  assert.equal(enabled.status,200);
  assert.equal((await f.request('DELETE',`/${id}`,body)).body.code,'playback-conflict');
  assert.equal((await f.request('DELETE',`/${id}`,{expectedRevision:enabled.body.revision})).body.code,'feed-in-use');
  const disabled=await f.request('PATCH',`/${id}/playback`,{enabled:false,expectedRevision:enabled.body.revision});
  const removed=await f.request('DELETE',`/${id}`,{expectedRevision:disabled.body.revision});
  assert.equal(removed.status,200); assert.deepEqual(removed.body,{capability:'manual-feed-delete-v1',id});
  assert.equal((await f.request('GET',`/${id}`)).status,404);
  assert.equal((await f.request('GET',`/${other.body.id}`)).status,200);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feed_members').get().n,1);
});

test('a lost deletion acknowledgement leaves the committed absence visible', async t => {
  const f=await fixture(t,{loseCommit:true}), made=await f.request('POST','',input()), id=made.body.id;
  const control=await f.request('GET',`/${id}/playback`);
  f.fault();
  const uncertain=await f.request('DELETE',`/${id}`,{expectedRevision:control.body.revision});
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');
  assert.equal((await f.request('GET',`/${id}`)).status,404);
  assert.equal((await f.request('GET')).body.feeds.length,0);
});

test('explicit local cache check returns bounded aggregate without private identifiers',async t=>{
  const f=await fixture(t,{inspectCachedMedia:()=> 'nonempty'});
  // Seed a synthetic mixed feed directly to exercise both source types.
  const created=f.seed({...input(),members:[{source:'local',id:'l1'},{source:'google',id:'g1'}]});
  const result=await f.request('GET','/'+created.id+'/cache');
  assert.equal(result.status,200);assert.equal(result.cache,'no-store');
  assert.deepEqual(result.body,{capability:'manual-feed-cache-v1',id:created.id,total:2,nonempty:1,missing:0,unavailable:1,localNotChecked:1});
  assert(!result.raw.includes('g1'));assert(!result.raw.includes('PRIVATE'));assert(!result.raw.includes('secret-url'));
  assert.equal((await f.request('GET','/'+created.id+'/cache',undefined,'https://evil.example')).status,403);
  assert.equal((await f.request('GET','/unknown/cache')).status,400);
  assert.equal((await f.request('GET','/1d850243-3496-41ed-872b-33845b0980e2/cache')).status,404);
});

test('identity journey keeps source-qualified references distinct across projections and refreshed observations',async t=>{
  const {normalizePersistedSnapshot}=require('./config/collectionsCodec.js');
  const {galleryPageRequest,projectPermanentGallery}=require('./domain/permanentGallery.js');
  const {projectPhotoCuration}=require('./domain/photoCuration.js');
  const {photoCommentKey,readPhotoComments}=require('./domain/photoComments.js');
  const f=await fixture(t), oldUrl='/api/google-photos/media/g1?w=100', freshUrl='/api/google-photos/media/g1?w=200';
  const shared='https://images.example.test/shared.jpg', other='https://images.example.test/other.jpg';
  const raw={feeds:{A:[{url:shared,title:'Same title',rating:3,loved:true,localReferenceId:'row-a',comment:'PRIVATE-ROW-COMMENT',extra:{preserve:'fixture'}}],
    B:[{url:shared,title:'Same title',rating:8,loved:true,localReferenceId:'row-b'},
      {url:other,title:'Same title',rating:6,loved:true,localReferenceId:'row-c'}]},
    privatePhotoComments:{version:1,entries:{'google:g1':'PRIVATE-COMMENT'}},custom:{preserve:true}};
  const rawBefore=structuredClone(raw);
  const normalized=normalizePersistedSnapshot(raw,{defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
  assert.equal(normalized.duplicatesDetected,true);
  const normalizedBefore=structuredClone(normalized.collections);
  assert.deepEqual(normalized.collections.A[0].extra,{preserve:'fixture'});
  assert.deepEqual(normalized.collections.A.map(row=>row.localReferenceId),['row-a']);
  assert.deepEqual(normalized.collections.B.map(row=>row.localReferenceId),['row-b','row-c']);
  const current=projectPhotoCuration({url:shared,collections:normalized.collections,persisted:normalized.collections});
  assert.equal(current.count,2);assert.deepEqual(current.occurrences.map(row=>row.savedScore),[3,8]);
  const gallery=projectPermanentGallery({collections:normalized.collections,...galleryPageRequest({scope:'permanent'})});
  assert.equal(gallery.matching,2,'exact URL duplicates collapse for browsing, same title alone does not');
  assert.deepEqual(new Set(gallery.photos.map(row=>row.url)),new Set([shared,other]));
  const key=photoCommentKey({url:oldUrl});assert.equal(key,photoCommentKey({url:freshUrl}));
  assert.equal(readPhotoComments(raw.privatePhotoComments).entries[key],'PRIVATE-COMMENT');
  assert.deepEqual(raw,rawBefore,'raw snapshot remains unchanged');
  assert.deepEqual(normalized.collections,normalizedBefore,'identity projections do not mutate normalized rows');

  const owners={local:{status:'available',collections:structuredClone(normalized.collections)},
    google:{status:'available',items:[{id:'g1',url:oldUrl,secret:'PRIVATE-GOOGLE'}]}};
  f.update(owners);
  const payload={requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Integrated fixture',
    members:[{source:'local',id:'row-a'},{source:'local',id:'row-b'},{source:'google',id:'g1'}]};
  const beforeSelection={observations:[{scope:'google-cache',url:oldUrl}]};
  const resolved=await f.request('POST','/resolve-google-selection',beforeSelection);
  assert.equal(resolved.status,200);
  const created=f.seed(payload);
  const id=created.id;
  const stored=JSON.stringify(f.db.prepare('SELECT source,source_id,ordinal FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(id));
  const changes=f.db.prepare('SELECT total_changes() AS count').get().count;
  owners.google.items[0].url=freshUrl;
  const stale=await f.request('POST','/resolve-google-selection',beforeSelection);
  assert.equal(stale.status,409,'new selections revalidate the exact observed URL');
  let read=await f.request('GET','/'+id);
  assert.equal(read.status,200);assert.deepEqual(read.body.members.map(row=>row.status),['resolved','resolved','resolved']);
  assert(!read.raw.includes('PRIVATE-ROW-COMMENT')&&!read.raw.includes('PRIVATE-GOOGLE'));
  owners.google.items.push({id:'g1',url:freshUrl});
  read=await f.request('GET','/'+id);
  assert.deepEqual(read.body.members.map(row=>row.status),['resolved','resolved','ambiguous']);
  owners.google.items.pop();
  owners.local.collections.A[0]={...owners.local.collections.A[0],localReferenceId:undefined};
  read=await f.request('GET','/'+id);
  assert.deepEqual(read.body.members.map(row=>row.status),['missing','resolved','resolved'],
    'matching URL without the expired reference cannot silently re-associate');
  assert.equal(JSON.stringify(f.db.prepare('SELECT source,source_id,ordinal FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(id)),stored,
    'observation never rewrites saved feed membership');
  assert.equal(f.db.prepare('SELECT total_changes() AS count').get().count,changes,'subsequent observations issue no SQLite row writes');
  assert.deepEqual(raw,rawBefore);
});

test('one local reference can be previewed, saved disabled and explicitly enabled', async t => {
  const f=await fixture(t), local={...input(),members:[{source:'local',id:'l1'}]};
  const preview=await f.request('POST','/preview',local);
  assert.equal(preview.status,200);assert.equal(preview.body.canCreate,true);
  const made=await f.request('POST','',{...local,expected:preview.body.revision},f.origin,true);
  assert.equal(made.status,201);assert.equal(made.body.playbackEnabled,false);
  const control=await f.request('GET',`/${made.body.id}/playback`);
  const enabled=await f.request('PATCH',`/${made.body.id}/playback`,{enabled:true,expectedRevision:control.body.revision});
  assert.equal(enabled.status,200);assert.equal(enabled.body.enabled,true);
  const read=await f.request('GET',`/${made.body.id}`);
  assert.equal(read.status,200);assert.equal(read.body.members[0].reference.source,'local');
  const add=await f.request('POST',`/${made.body.id}/members`,
    {members:[{source:'google',id:'g1'}],expectedRevision:enabled.body.revision});
  assert.equal(add.status,409);
  assert.equal((await f.request('GET',`/${made.body.id}`)).body.members.length,1);
});

test('local addition binds source and store observations through the real HTTP route', async t => {
  const {randomUUID}=require('node:crypto');
  const {resolveManualMembers}=require('./domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('./domain/occurrenceCuration.js');
  const f=await fixture(t), owners=sources(), id=randomUUID();
  owners.local.collections.Scenic.push({localReferenceId:id,url:'fixture-local-second'});
  f.update(owners);
  const data={...input(),members:[{source:'local',id:'l1'}]};
  const made=await f.request('POST','',data), added=[{source:'local',id}];
  assert.equal(made.status,201);
  const token=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers(added,owners));
  let revision=(await f.request('GET',`/${made.body.id}/playback`)).body.revision;
  assert.equal((await f.request('POST',`/${made.body.id}/members`,{members:added,expectedRevision:revision})).status,400);
  const changed=structuredClone(owners);changed.local.collections.Scenic[1].url='replacement';
  f.update(changed);
  const stale=await f.request('POST',`/${made.body.id}/members`,{members:added,expectedRevision:revision,sourceExpected:token});
  assert.equal(stale.status,409);assert.equal(stale.body.code,'preview-conflict');
  f.update(owners);revision=(await f.request('GET',`/${made.body.id}/playback`)).body.revision;
  const result=await f.request('POST',`/${made.body.id}/members`,{members:added,expectedRevision:revision,sourceExpected:token});
  assert.equal(result.status,200);assert.equal(result.body.total,2);
  const read=await f.request('GET',`/${made.body.id}`);
  assert.deepEqual(read.body.members.map(member=>member.reference.id),['l1',id]);
  revision=(await f.request('GET',`/${made.body.id}/playback`)).body.revision;
  assert.equal((await f.request('POST',`/${made.body.id}/members/move`,{member:added[0],position:1,expectedRevision:revision})).status,400);
  f.update(changed);
  const staleMove=await f.request('POST',`/${made.body.id}/members/move`,{member:added[0],position:1,expectedRevision:revision,sourceExpected:token});
  assert.equal(staleMove.status,409);assert.equal(staleMove.body.code,'preview-conflict');
  f.update(owners);revision=(await f.request('GET',`/${made.body.id}/playback`)).body.revision;
  const moved=await f.request('POST',`/${made.body.id}/members/move`,{member:added[0],position:1,expectedRevision:revision,sourceExpected:token});
  assert.equal(moved.status,200);assert.equal(moved.body.from,2);assert.equal(moved.body.position,1);
  revision=(await f.request('GET',`/${made.body.id}/playback`)).body.revision;
  assert.equal((await f.request('POST',`/${made.body.id}/members/remove`,{members:added,expectedRevision:revision})).status,400);
  f.update(changed);
  const staleRemoval=await f.request('POST',`/${made.body.id}/members/remove`,{members:added,expectedRevision:revision,sourceExpected:token});
  assert.equal(staleRemoval.status,409);assert.equal(staleRemoval.body.code,'preview-conflict');
  f.update(owners);revision=(await f.request('GET',`/${made.body.id}/playback`)).body.revision;
  const removed=await f.request('POST',`/${made.body.id}/members/remove`,{members:added,expectedRevision:revision,sourceExpected:token});
  assert.equal(removed.status,200);assert.equal(removed.body.total,1);
  assert.equal(owners.local.collections.Scenic[1].localReferenceId,id);
});

test('ordinary Google removal cannot know an earlier missing review after the source returns', async t => {
  const f = await fixture(t), owners = sources();
  owners.google.items = owners.google.items.filter(row => row.id !== 'g2');
  f.update(owners);
  const made = f.seed(input()), path = '/' + made.id;
  const reviewed = await f.request('GET', path);
  assert.equal(reviewed.body.members.find(row => row.reference.id === 'g2').status, 'missing');
  const revision = (await f.request('GET', path + '/playback')).body.revision;
  f.update(sources());
  const result = await f.request('POST', path + '/members/remove', {
    members:[{source:'google',id:'g2'}], expectedRevision:revision
  });
  assert.equal(result.status, 200, 'ordinary removal intentionally does not mean missing-only');
  assert.deepEqual((await f.request('GET', path)).body.members.map(row => row.reference.id), ['g1']);
});

test('missing-only Google cleanup revalidates actual source at SQLite removal', async t => {
  const f = await fixture(t), owners = sources();
  owners.google.items = owners.google.items.filter(row => row.id !== 'g2');
  f.update(owners);
  const made = f.seed(input()), path = '/' + made.id;
  const revision = (await f.request('GET', path + '/playback')).body.revision;
  const body = { members:[{source:'google',id:'g2'}], expectedRevision:revision, missingOnly:true };
  assert.equal((await f.request('GET', path)).body.members[0].status, 'missing');
  const returned = sources();
  f.update(returned);
  let result = await f.request('POST', path + '/members/remove', body);
  assert.equal(result.status, 409, 'a returned photo is no longer missing');
  assert.equal(result.body.code, 'preview-conflict');
  assert.deepEqual((await f.request('GET', path)).body.members.map(row => row.reference.id), ['g2','g1']);
  const duplicated = sources();
  duplicated.google.items.push({id:'g2',url:'another-synthetic-url'});
  f.update(duplicated);
  result = await f.request('POST', path + '/members/remove', body);
  assert.equal(result.status, 409, 'ambiguous owner is not missing');
  f.update({ ...owners, google:{status:'unavailable'} });
  result = await f.request('POST', path + '/members/remove', body);
  assert.equal(result.status, 409, 'unavailable owner is not missing');
  f.update(owners);
  result = await f.request('POST', path + '/members/remove', body);
  assert.equal(result.status, 200);
  assert.equal(result.body.removed, 1);
  assert.deepEqual((await f.request('GET', path)).body.members.map(row => row.reference.id), ['g1']);
  assert.equal((await f.request('POST', path + '/members/remove', body)).status, 409, 'old revision is stale');
});

test('missing local recovery through HTTP refuses resolved and stale members', async t => {
  const {randomUUID}=require('node:crypto'),f=await fixture(t),owners=sources(),id=randomUUID();
  owners.local.collections.Scenic.push({localReferenceId:id,url:'local-second'});f.update(owners);
  const made=f.seed({...input(),name:'Local missing',members:[{source:'local',id:'l1'},{source:'local',id}]});
  const path=`/${made.id}/members/remove`,member=[{source:'local',id}];
  let revision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
  assert.equal((await f.request('POST',path,{members:member,expectedRevision:revision,missingOnly:true})).status,409,'resolved is not missing');
  const absent=structuredClone(owners);absent.local.collections.Scenic.pop();f.update(absent);
  revision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
  const removed=await f.request('POST',path,{members:member,expectedRevision:revision,missingOnly:true});
  assert.equal(removed.status,200);assert.equal(removed.body.total,1);
  assert.equal((await f.request('GET',`/${made.id}`)).body.members.length,1);
  assert.equal((await f.request('POST',path,{members:[{source:'google',id:'g1'}],expectedRevision:revision,missingOnly:false})).status,400);
});


test('replace one missing local member through guarded HTTP and refuse stale retries', async t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('./domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('./domain/occurrenceCuration.js');
  const f=await fixture(t), missing={source:'local',id:randomUUID()}, replacement={source:'local',id:randomUUID()};
  const owners={local:{status:'available',collections:{A:[{url:'fixture',localReferenceId:replacement.id}]}},google:{status:'available',items:[]}};
  f.update(owners);
  const made=f.seed({requestId:randomUUID(),name:'Fixture',members:[missing]});
  const control=await f.request('GET',`/${made.id}/playback`);
  const token=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers([replacement],owners));
  const body={missing,replacement,expectedRevision:control.body.revision,sourceExpected:token};
  assert.equal((await f.request('POST',`/${made.id}/members/replace-missing`,body,null)).status,403);
  assert.equal((await f.request('POST',`/${made.id}/members/replace-missing`,{...body,unexpected:true})).status,400);
  const response=await f.request('POST',`/${made.id}/members/replace-missing`,body);
  assert.equal(response.status,200);assert.equal(response.body.position,1);assert.equal(response.body.total,1);
  assert.equal(response.body.capability,'manual-feed-replace-v1');assert.equal(response.cache,'no-store');
  assert.deepEqual(f.db.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id=?').all(made.id).map(row=>({...row})),[{source:'local',source_id:replacement.id}]);
  assert.equal((await f.request('POST',`/${made.id}/members/replace-missing`,body)).status,409);
});

test('lost replacement acknowledgement is unconfirmed and does not auto-replay', async t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('./domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('./domain/occurrenceCuration.js');
  const f=await fixture(t,{loseCommit:true}),missing={source:'local',id:randomUUID()},replacement={source:'local',id:randomUUID()};
  const owners={local:{status:'available',collections:{A:[{url:'fixture',localReferenceId:replacement.id}]}},google:{status:'available',items:[]}};
  f.update(owners);
  const made=f.seed({requestId:randomUUID(),name:'Fixture',members:[missing]});
  const revision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
  const sourceExpected=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers([replacement],owners));
  f.fault();
  const response=await f.request('POST',`/${made.id}/members/replace-missing`,{missing,replacement,expectedRevision:revision,sourceExpected});
  assert.equal(response.status,503);assert.equal(response.body.code,'unconfirmed');
  assert.equal(f.db.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(made.id).source_id,replacement.id);
});


test('replacement whose playback refresh fails reports an unconfirmed committed result', async t => {
  const {randomUUID}=require('node:crypto'),{resolveManualMembers}=require('./domain/manualFeedIdentity.js');
  const {createLocalOccurrenceSetObserver}=require('./domain/occurrenceCuration.js');
  let refreshes=0;
  const f=await fixture(t,{onPlaybackChange:()=>{refreshes++;throw new Error('fixture refresh');}});
  const missing={source:'local',id:randomUUID()},replacement={source:'local',id:randomUUID()};
  const owners={local:{status:'available',collections:{A:[{url:'fixture',localReferenceId:replacement.id}]}},google:{status:'available',items:[]}};
  f.update(owners);
  const made=f.seed({requestId:randomUUID(),name:'Fixture',members:[missing]});
  const expectedRevision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
  const sourceExpected=createLocalOccurrenceSetObserver(owners.local.collections)(resolveManualMembers([replacement],owners));
  const response=await f.request('POST',`/${made.id}/members/replace-missing`,{missing,replacement,expectedRevision,sourceExpected});
  assert.equal(response.status,503);assert.equal(response.body.code,'unconfirmed');assert.equal(refreshes,1);
  assert.equal(f.db.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(made.id).source_id,replacement.id);
});

test('Google missing-reference replacement is guarded and preserves order over HTTP', async t => {
  const {randomUUID}=require('node:crypto'),f=await fixture(t);
  const missing={source:'google',id:'old-google'},replacement={source:'google',id:'new-google'},other={source:'google',id:'other-google'};
  const row={id:replacement.id,url:'/api/google-photos/media/new-google?w=2560'};
  const owners={local:{status:'available',collections:{}},google:{status:'available',items:[row,{id:other.id,url:'/api/google-photos/media/other-google?w=2560'}]}};
  f.update(owners);
  const made=f.seed({requestId:randomUUID(),name:'Google replace',members:[other,missing]});
  const revision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
  const body={missing,replacement,expectedRevision:revision,observation:{scope:'google-cache',url:row.url}};
  const path=`/${made.id}/members/replace-missing`;
  assert.equal((await f.request('POST',path,body,null)).status,403);
  assert.equal((await f.request('POST',path,{...body,sourceExpected:'0'.repeat(64)})).status,400);
  assert.equal((await f.request('POST',path,{...body,observation:{...body.observation,extra:true}})).status,400);
  assert.equal((await f.request('POST',path,{...body,replacement:{source:'local',id:randomUUID()}})).status,400);
  const changed=structuredClone(owners);changed.google.items.push({id:missing.id,url:'/api/google-photos/media/old-google?w=2560'});f.update(changed);
  assert.equal((await f.request('POST',path,body)).status,409);f.update(owners);
  const result=await f.request('POST',path,body);
  assert.equal(result.status,200);assert.equal(result.body.capability,'manual-feed-replace-v1');assert.equal(result.body.position,2);assert.equal(result.body.total,2);
  assert.equal(result.cache,'no-store');
  assert.deepEqual(f.db.prepare('SELECT source,source_id FROM manual_feed_members WHERE feed_id=? ORDER BY ordinal').all(made.id).map(row=>({...row})),[
    {source:'google',source_id:other.id},{source:'google',source_id:replacement.id}]);
  assert.equal((await f.request('POST',path,body)).status,409);
});

test('lost Google replacement acknowledgement remains unconfirmed without automatic replay', async t => {
  const {randomUUID}=require('node:crypto'),f=await fixture(t,{loseCommit:true});
  const missing={source:'google',id:'old-google'},replacement={source:'google',id:'new-google'};
  const url='/api/google-photos/media/new-google?w=2560';
  f.update({local:{status:'available',collections:{}},google:{status:'available',items:[{id:replacement.id,url}]}});
  const made=f.seed({requestId:randomUUID(),name:'Google uncertain',members:[missing]});
  const revision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
  f.fault();
  const response=await f.request('POST',`/${made.id}/members/replace-missing`,{missing,replacement,expectedRevision:revision,observation:{scope:'google-cache',url}});
  assert.equal(response.status,503);assert.equal(response.body.code,'unconfirmed');
  assert.equal(f.db.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(made.id).source_id,replacement.id);
});

test('HTTP replacement refuses a source feed that becomes ambiguous or unavailable', async t => {
  const {randomUUID}=require('node:crypto'),f=await fixture(t),localId=randomUUID();
  const url='/api/google-photos/media/shared-google?w=200',old={source:'google',id:'missing-google'},chosen={source:'google',id:'shared-google'},local={source:'local',id:localId};
  const owners={local:{status:'available',collections:{A:[{localReferenceId:localId,url}]}},google:{status:'available',items:[{id:chosen.id,url}]}};f.update(owners);
  const sources=[f.seed({requestId:randomUUID(),name:'Local first',members:[local,chosen]}),
    f.seed({requestId:randomUUID(),name:'Google first',members:[chosen,local]})];
  const target=f.seed({requestId:randomUUID(),name:'Target',members:[old]});
  const revision=(await f.request('GET',`/${target.id}/playback`)).body.revision;
  const path=`/${target.id}/members/replace-missing`,body=source=>({missing:old,replacement:chosen,expectedRevision:revision,observation:{scope:'manual:'+source.id,url}});
  for(const source of sources) assert.equal((await f.request('POST',path,body(source))).status,400);
  const distinct=structuredClone(owners);distinct.local.collections.A[0].url='other-local';f.update(distinct);
  assert.equal((await f.request('POST','/resolve-manual-selection',{id:sources[0].id,url})).status,200);
  const unavailable=structuredClone(distinct);unavailable.local.collections.A=[];f.update(unavailable);
  assert.equal((await f.request('POST',path,body(sources[0]))).status,400);
  assert.equal(f.db.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(target.id).source_id,old.id);
  f.update(distinct);assert.equal((await f.request('POST',path,body(sources[0]))).status,400);
  const accepted=await f.request('POST',path,{...body(sources[0]),observation:{scope:'google-cache',url}});assert.equal(accepted.status,200);
  assert.equal(f.db.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(target.id).source_id,chosen.id);
});

test('Google replacement refreshes an enabled feed and reports failed refresh as unconfirmed', async t => {
  const {randomUUID}=require('node:crypto');
  for (const fail of [false,true]) {
    let refreshes=0;
    const f=await fixture(t,{onPlaybackChange:()=>{refreshes++;if(fail)throw new Error('fixture refresh');}});
    const missing={source:'google',id:'old-google'},replacement={source:'google',id:'new-google'},url='/api/google-photos/media/new-google?w=2560';
    f.update({local:{status:'available',collections:{}},google:{status:'available',items:[{id:replacement.id,url}]}});
    const made=f.seed({requestId:randomUUID(),name:'Enabled Google',members:[missing]});
    f.db.prepare('UPDATE manual_feeds SET playback_enabled=1 WHERE id=?').run(made.id);
    const revision=(await f.request('GET',`/${made.id}/playback`)).body.revision;
    const result=await f.request('POST',`/${made.id}/members/replace-missing`,{missing,replacement,expectedRevision:revision,observation:{scope:'google-cache',url}});
    assert.equal(result.status,fail?503:200);if(fail)assert.equal(result.body.code,'unconfirmed');
    assert.equal(refreshes,1);assert.equal(f.db.prepare('SELECT playback_enabled FROM manual_feeds WHERE id=?').get(made.id).playback_enabled,1);
    assert.equal(f.db.prepare('SELECT source_id FROM manual_feed_members WHERE feed_id=?').get(made.id).source_id,replacement.id);
  }
});

test('HTTP restore of removed references preserves order and rejects stale, invalid or foreign requests', async t => {
  let refreshes=0;const f=await fixture(t,{onPlaybackChange:()=>{refreshes++;}}),owners=sources();
  owners.google.items=['g1','g2','g3'].map(id=>({id,url:`/api/google-photos/media/${id}?w=100`,comment:'PRIVATE'}));f.update(owners);
  const members=owners.google.items.map(({id})=>({source:'google',id}));
  const made=f.seed({...input(),members}),id=made.id,control=await f.request('GET',`/${id}/playback`);
  const removed=await f.request('POST',`/${id}/members/remove`,{members:[members[0],members[2]],expectedRevision:control.body.revision});
  assert.equal(removed.status,200);const entries=[{member:members[0],position:1},{member:members[2],position:3}];
  const body={entries,expectedRevision:removed.body.revision},suffix=`/${id}/members/restore`;
  assert.equal((await f.request('POST',suffix,body,null)).status,403);
  assert.equal((await f.request('POST',suffix,{...body,extra:true})).status,400);
  assert.equal((await f.request('POST',suffix,{...body,entries:[entries[0],entries[0]]})).status,400);
  const restored=await f.request('POST',suffix,body);
  assert.equal(restored.status,200);assert.equal(restored.cache,'no-store');assert.equal(restored.body.capability,'manual-feed-restore-v1');
  assert.equal(restored.body.restored,2);assert.equal(restored.body.total,3);assert(!restored.raw.includes('PRIVATE'));
  const read=await f.request('GET',`/${id}`);assert.deepEqual(read.body.members.map(item=>item.reference),members);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');assert.equal(refreshes,2);
});

test('HTTP restore reports a lost acknowledgement without replaying a committed undo', async t => {
  let refreshes=0;const f=await fixture(t,{loseCommit:true,onPlaybackChange:()=>{refreshes++;}}),owners=sources();
  owners.google.items=['g1','g2'].map(id=>({id,url:`/api/google-photos/media/${id}?w=100`}));f.update(owners);
  const members=owners.google.items.map(({id})=>({source:'google',id}));
  const made=f.seed({...input(),members}),id=made.id,control=await f.request('GET',`/${id}/playback`);
  const removed=await f.request('POST',`/${id}/members/remove`,{members:[members[0]],expectedRevision:control.body.revision});
  const body={entries:[{member:members[0],position:1}],expectedRevision:removed.body.revision},suffix=`/${id}/members/restore`;
  f.fault();const uncertain=await f.request('POST',suffix,body);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');assert(!uncertain.raw.includes('PRIVATE'));
  assert.deepEqual((await f.request('GET',`/${id}`)).body.members.map(item=>item.reference),members);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');assert.equal(refreshes,2);
});

test('HTTP restore reports committed membership as unconfirmed if playback refresh fails', async t => {
  let calls=0,fail=false;const f=await fixture(t,{onPlaybackChange:()=>{calls++;if(fail)throw new Error('PRIVATE-REFRESH');}}),owners=sources();
  owners.google.items=['g1','g2'].map(id=>({id,url:`/api/google-photos/media/${id}?w=100`}));f.update(owners);
  const members=owners.google.items.map(({id})=>({source:'google',id}));
  const made=f.seed({...input(),members}),id=made.id,control=await f.request('GET',`/${id}/playback`);
  const removed=await f.request('POST',`/${id}/members/remove`,{members:[members[0]],expectedRevision:control.body.revision});
  const body={entries:[{member:members[0],position:1}],expectedRevision:removed.body.revision},suffix=`/${id}/members/restore`;
  fail=true;const uncertain=await f.request('POST',suffix,body);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');assert(!uncertain.raw.includes('PRIVATE'));
  assert.deepEqual((await f.request('GET',`/${id}`)).body.members.map(item=>item.reference),members);
  assert.equal((await f.request('POST',suffix,body)).body.code,'playback-conflict');assert.equal(calls,2);
});

test('Google source change after preview refuses a new feed over HTTP', async t => {
  const f=await fixture(t),owners=sources();
  owners.google.items=[{id:'g1',url:'/api/google-photos/media/g1?w=2560&h=1440',
    googlePickerSessionId:'synthetic-session-a',googleBaseUrl:'https://example.invalid/a'}];
  f.update(owners);
  const data={...input(),members:[{source:'google',id:'g1'}]};
  const preview=await f.request('POST','/preview',data);
  assert.equal(preview.status,200);
  owners.google.items[0].googlePickerSessionId='synthetic-session-b';
  const result=await f.request('POST','',{...data,expected:preview.body.revision});
  assert.equal(result.status,409);assert.equal(result.body.code,'preview-conflict');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,0);
  assert(!preview.raw.includes('synthetic-session'));
});
