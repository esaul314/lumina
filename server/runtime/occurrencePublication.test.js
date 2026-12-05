const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { observeOccurrence } = require('../domain/occurrenceCuration.js');
const { commitOccurrenceCuration } = require('../config/collectionsCodec.js');
const { publishOccurrenceCuration, readOccurrenceView } = require('./occurrencePublication.js');

function fixture(t, {display = 'first'} = {}) {
  const previous = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-occurrence-publication-'));
  t.after(() => { fs.rmSync(dir,{recursive:true,force:true}); if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const collections = {A:[{url:'same',title:'first',rating:5},{url:'same',title:'second',rating:6},{url:'next',rating:7}]};
  const saved = {feeds:structuredClone(collections),settings:{untouched:true},comments:{private:'fixture'}};
  const jsonPath = path.join(dir,'collections.json');
  fs.writeFileSync(jsonPath,JSON.stringify(saved));
  const row = collections.A[display === 'first' ? 0 : 1];
  const shown = {...row,category:'A'}, next = {...collections.A[2],category:'A'};
  const state = {currentCategory:'A',photosList:[shown,next],activePhoto:shown,splitSeed:4,widgets:{},searchKeywords:{},feedConfigs:{},poolPolicies:{},excludedKeywords:[]};
  const context = {}, events = [];
  const request = {url:'same',pool:'A',index:1,expected:observeOccurrence(collections,{url:'same',pool:'A',index:1}),patch:{rating:1,loved:true}};
  const commit = payload => commitOccurrenceCuration({jsonPath,collections},payload);
  const options = {state,collections,context,request,commit,emit:(...args)=>events.push(args),env:{now:new Date('2026-01-01T12:00:00Z'),rng:()=>0}};
  return {options,state,collections,events,saved,jsonPath};
}

for (const display of ['first','second']) {
  test(`durable occurrence edit publishes only its own row when ${display} duplicate is displayed`, t => {
    const f = fixture(t,{display});
    const {snapshot, failedAnnouncements} = publishOccurrenceCuration(f.options);
    assert.deepEqual(failedAnnouncements,[]);
    const disk = JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));
    assert.equal(disk.feeds.A[0].rating,5); assert.equal(disk.feeds.A[1].rating,1);
    assert.deepEqual(disk.settings,f.saved.settings); assert.deepEqual(disk.comments,f.saved.comments);
    assert.deepEqual(f.collections,disk.feeds,'runtime owner preserves raw saved rows');
    assert.equal(f.state.activePhoto.url,display === 'first' ? 'same' : 'next');
    assert.equal(f.state.activePhoto.rating,display === 'first' ? 5 : 7);
    assert.equal(f.state.splitSeed,display === 'first' ? 4 : 5);
    assert.deepEqual(f.events.map(([name])=>name),display === 'first' ? ['state-sync'] : ['photo-update','state-sync']);
    assert.equal(snapshot.activePhoto.url,f.state.activePhoto.url);
  });
}

test('ambiguous or stale playback refuses before persistence and events', t => {
  const f = fixture(t);
  f.collections.A[1] = {...f.collections.A[0]};
  f.options.request.expected = observeOccurrence(f.collections,f.options.request);
  const before = fs.readFileSync(f.jsonPath,'utf8'); let called = false;
  f.options.commit = () => {called = true;};
  assert.equal(publishOccurrenceCuration(f.options),null);
  assert.equal(called,false); assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before); assert.deepEqual(f.events,[]);
  f.state.photosList[0].title = 'not a saved row';
  assert.equal(publishOccurrenceCuration(f.options),null);
  assert.equal(called,false);
});

test('uncertain rename leaves runtime unchanged and identical retry reconciles before publication', t => {
  const f = fixture(t,{display:'second'}), original = structuredClone(f.state);
  const failAfterRename = {...fs,renameSync(...args){fs.renameSync(...args);throw new Error('lost acknowledgement');}};
  f.options.commit = payload => commitOccurrenceCuration({jsonPath:f.jsonPath,collections:f.collections,fsImpl:failAfterRename},payload);
  assert.throws(()=>publishOccurrenceCuration(f.options),/not confirmed/);
  assert.deepEqual(f.state,original); assert.equal(f.collections.A[1].rating,6); assert.deepEqual(f.events,[]);
  f.options.commit = payload => commitOccurrenceCuration({jsonPath:f.jsonPath,collections:f.collections,fsImpl:{...fs,writeFileSync(){throw new Error('unexpected write');}}},payload);
  publishOccurrenceCuration(f.options);
  assert.equal(f.collections.A[1].rating,1); assert.equal(f.state.activePhoto.url,'next');
});

test('writer rejection and incorrect confirmation do not publish', t => {
  const f = fixture(t), original = structuredClone(f.state);
  f.options.commit = () => null;
  assert.equal(publishOccurrenceCuration(f.options),null);
  assert.deepEqual(f.state,original); assert.equal(f.collections.A[1].rating,6); assert.deepEqual(f.events,[]);
});

test('visible metadata edit preserves the active URL and countdown seed', t => {
  const f = fixture(t,{display:'second'});
  f.options.request.patch = {rating:9,loved:true};
  publishOccurrenceCuration(f.options);
  assert.equal(f.state.activePhoto.url,'same'); assert.equal(f.state.activePhoto.rating,9);
  assert.equal(f.state.splitSeed,4); assert.deepEqual(f.events.map(([name])=>name),['state-sync']);
  assert.equal(f.collections.A[0].rating,5);
});

test('removing the last visible active occurrence clears playback', t => {
  const f = fixture(t,{display:'second'});
  f.state.photosList = [f.state.activePhoto];
  publishOccurrenceCuration(f.options);
  assert.equal(f.state.activePhoto,null); assert.equal(f.state.playback.activePhotoUrl,null);
  assert.equal(f.state.splitSeed,5); assert.deepEqual(f.events.map(([name])=>name),['state-sync']);
});

test('mixed external ownership blocks the real writer before publication', t => {
  const f = fixture(t,{display:'second'}), before = fs.readFileSync(f.jsonPath,'utf8');
  f.options.context.externalCollections = {B:[{url:'same',rating:8}]};
  f.options.commit = payload => commitOccurrenceCuration({jsonPath:f.jsonPath,collections:f.collections,externalCollections:f.options.context.externalCollections},payload);
  assert.equal(publishOccurrenceCuration(f.options),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before); assert.equal(f.collections.A[1].rating,6); assert.deepEqual(f.events,[]);
});

test('active removal rotates from its pool when another local pool is eligible', t => {
  const f = fixture(t,{display:'second'});
  f.collections.B = [{url:'other-pool',rating:8}];
  const disk = JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));
  disk.feeds.B = structuredClone(f.collections.B);
  fs.writeFileSync(f.jsonPath,JSON.stringify(disk));
  f.state.currentCategory = 'A,B';
  f.state.photosList.push({...f.collections.B[0],category:'B'});
  f.options.request.expected = observeOccurrence(f.collections,f.options.request);
  publishOccurrenceCuration(f.options);
  assert.equal(f.state.activePhoto.url,'other-pool');
  assert.equal(f.state.playback.activePhotoUrl,'other-pool');
  assert.equal(f.state.photosList.some(row=>row.url==='same'),false);
});

test('announcement failure reports committed outcome and still attempts remaining events', t => {
  const f = fixture(t,{display:'second'}), attempts = [];
  f.options.emit = event => { attempts.push(event); if (event === 'photo-update') throw new Error('announcement failed'); };
  const result = publishOccurrenceCuration(f.options);
  assert.deepEqual(result.failedAnnouncements,['photo-update']);
  assert.deepEqual(attempts,['photo-update','state-sync']);
  assert.equal(result.snapshot.activePhoto.url,'next');
  assert.equal(f.collections.A[1].rating,1);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath,'utf8')).feeds.A[1].rating,1);
  assert.equal(publishOccurrenceCuration(f.options),null, 'lost response still requires reconciliation');
});

test('uncertain disk/runtime divergence stays read-only and does not rewrite', t => {
  const f=fixture(t,{display:'second'}), original=structuredClone(f.state);
  const fsImpl={...fs,renameSync(...args){fs.renameSync(...args);throw new Error('lost acknowledgement');}};
  f.options.commit=payload=>commitOccurrenceCuration({jsonPath:f.jsonPath,collections:f.collections,fsImpl},payload);
  assert.throws(()=>publishOccurrenceCuration(f.options),/not confirmed/);
  const bytes=fs.readFileSync(f.jsonPath,'utf8');
  const view=readOccurrenceView({jsonPath:f.jsonPath,url:'same',collections:f.collections});
  assert.equal(view.editable,false);assert.ok(view.occurrences.every(row=>row.expected===null));
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),bytes);assert.deepEqual(f.state,original);assert.deepEqual(f.events,[]);
});

for (const [name, change] of [
  ['extra runtime row', feeds => feeds.A.push({url:'same',rating:9})],
  ['missing runtime row', feeds => feeds.A.splice(1,1)],
  ['reordered runtime rows', feeds => feeds.A.reverse()],
  ['malformed unrelated runtime pool', feeds => { feeds.B=null; }]
]) test(`divergent ${name} displays saved occurrences without authorizing edits`, t => {
  const f=fixture(t), before=fs.readFileSync(f.jsonPath,'utf8');
  change(f.collections);
  const view=readOccurrenceView({jsonPath:f.jsonPath,url:'same',collections:f.collections});
  assert.equal(view.editable,false);assert.equal(view.count,2);
  assert.deepEqual(view.occurrences.map(({pool,index,savedScore})=>({pool,index,savedScore})),[
    {pool:'A',index:0,savedScore:5},{pool:'A',index:1,savedScore:6}]);
  assert.ok(view.occurrences.every(row=>row.expected===null && row.savedExpected===null));
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);assert.deepEqual(f.events,[]);
});

test('bounded occurrence reads fingerprint the full feed once', () => {
  const {createOccurrenceObserver} = require('../domain/occurrenceCuration.js');
  let serializations=0;
  const feeds={A:[{url:'same'},{url:'same'}], toJSON(){serializations++;return {A:this.A};}};
  const observe=createOccurrenceObserver(feeds);
  const first=observe({url:'same',pool:'A',index:0}), second=observe({url:'same',pool:'A',index:1});
  assert.equal(serializations,1); assert.notEqual(first,second);
});


test('a malformed unrelated stored row does not authorize occurrence edits', t => {
  const f=fixture(t), disk=JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));
  disk.feeds.A.push(null);fs.writeFileSync(f.jsonPath,JSON.stringify(disk));
  const view=readOccurrenceView({jsonPath:f.jsonPath,url:'same',collections:f.collections});
  assert.equal(view.editable,false);assert.ok(view.occurrences.every(row=>row.expected===null));
  assert.equal(publishOccurrenceCuration(f.options),null);
});


test('an ambiguous active secondary photo is refused before writing', t => {
  const f=fixture(t); const before=fs.readFileSync(f.jsonPath,'utf8');
  f.state.activeSecondPhoto={url:'same'};
  assert.equal(publishOccurrenceCuration(f.options),null);
  assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);assert.deepEqual(f.events,[]);
});


test('a raw reorder hidden by normalization invalidates the saved observation', t => {
  const f=fixture(t), disk=JSON.parse(fs.readFileSync(f.jsonPath,'utf8'));
  disk.feeds.A=[{url:'same',rating:5},{url:'same',rating:5,category:'A'}];
  f.collections.A=[{url:'same',rating:5,category:'A'},{url:'same',rating:5,category:'A'}];
  fs.writeFileSync(f.jsonPath,JSON.stringify(disk));
  const target={url:'same',pool:'A',index:0};
  const expected=observeOccurrence(f.collections,target), savedExpected=observeOccurrence(disk.feeds,target);
  disk.feeds.A.reverse();fs.writeFileSync(f.jsonPath,JSON.stringify(disk));
  const before=fs.readFileSync(f.jsonPath,'utf8');
  const result=commitOccurrenceCuration({jsonPath:f.jsonPath,collections:f.collections,savedExpected},
    {...target,expected,patch:{rating:7}});
  assert.equal(result,null);assert.equal(fs.readFileSync(f.jsonPath,'utf8'),before);
});
