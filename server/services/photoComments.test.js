const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { photoCommentKey, normalizePhotoComment, readPhotoComments, withPhotoComment } = require('../domain/photoComments.js');
const { createPhotoCommentStore } = require('./photoComments.js');
const { saveCollectionsSnapshot, loadCollectionsSnapshot } = require('../config/collectionsCodec.js');
const { mergeSyncedMediaItems } = require('./googlePhotosCache.js');

const write = (store, photo, comment) => store.write(photo, comment, store.read(photo).comment);

const photo = { url: 'https://images.example.test/a.jpg', rating: 7, title: 'Caption' };
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-comments-'));
  const jsonPath = path.join(dir, 'collections.json');
  const original = { feeds: { A: [photo], B: [{ ...photo }] }, lastFeedUpdated: 123, custom: { keep: true } };
  fs.writeFileSync(jsonPath, JSON.stringify(original));
  try { return run({ jsonPath, original, store: createPhotoCommentStore({ jsonPath }) }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('comment identity is pool-independent and Google render-option independent', () => {
  assert.equal(photoCommentKey(photo), photoCommentKey({ ...photo, category: 'Other' }));
  assert.notEqual(photoCommentKey(photo), photoCommentKey({ url: photo.url + '?v=2' }));
  assert.equal(photoCommentKey({ url: '/api/google-photos/media/a%2Fb?w=20' }), 'google:a/b');
  assert.equal(photoCommentKey({ url: '/api/google-photos/media/a%2Fb?h=80&c=1' }), 'google:a/b');
  assert.equal(photoCommentKey({ url: '/api/google-photos/media/%xx' }), null);
  [null, {}, { url: 1 }, { url: '' }].forEach(row => assert.equal(photoCommentKey(row), null));
});

test('Google proxy identity decoder has one domain owner shared by the cache', () => {
  const codec = require('../domain/googlePhotoProxy.js');
  const cache = require('./googlePhotosCache.js');
  assert.strictEqual(cache.getGooglePhotoMediaItemId, codec.getGooglePhotoMediaItemId);
  assert.equal(codec.getGooglePhotoMediaItemId(' /api/google-photos/media/a%2Fb?w=20 '), 'a/b');
  assert.equal(codec.getGooglePhotoMediaItemId('https://example.invalid/api/google-photos/media/id'), '');
  assert.throws(() => codec.getGooglePhotoMediaItemId('/api/google-photos/media/%xx'), URIError);
});

test('plain text normalization and immutable comment update/clear', () => {
  [undefined, null, 1, {}, [], 'x'.repeat(2001)].forEach(value => assert.equal(normalizePhotoComment(value), null));
  assert.equal(normalizePhotoComment('  <b>Human</b>\n note  '), '<b>Human</b>\n note');
  assert.equal(normalizePhotoComment(' '.repeat(2000)), '');
  const empty = Object.freeze({ version: 1, entries: Object.freeze({}) });
  const added = withPhotoComment('url:a', 'Note', empty);
  assert.deepEqual(withPhotoComment('url:a', '', added), empty);
  assert.deepEqual(withPhotoComment('url:a', 'Note', added), added);
  assert.deepEqual(empty.entries, {});
});

test('legacy private metadata defaults empty; malformed versions/text fail closed', () => {
  assert.deepEqual(readPhotoComments(undefined), { version: 1, entries: {} });
  [null, [], {}, { version: 2, entries: {} }, { version: 1, entries: [] },
    { version: 1, entries: { 'url:a': null } }, { version: 1, entries: { nope: 'text' } },
    { version: 1, entries: { 'url:a': ' untrimmed ' } }]
    .forEach(value => assert.throws(() => readPhotoComments(value), /Private photo comments/));
});

test('durable create/read/edit/clear survives reconstruction without changing photo metadata', () => fixture(({ jsonPath, store, original }) => {
  assert.equal(store.read(photo).comment, '');
  write(store, photo, '  My note  ');
  assert.equal(createPhotoCommentStore({ jsonPath }).read(photo).comment, 'My note');
  assert.equal(store.entries().get(photoCommentKey(photo)), 'My note');
  store.entries().clear(); assert.equal(store.read(photo).comment, 'My note');
  write(store, { ...photo, category: 'B' }, 'Edited');
  assert.equal(store.read(photo).comment, 'Edited');
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).feeds, original.feeds);
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).custom, original.custom);
  assert.equal(fs.statSync(jsonPath).mode & 0o777, 0o600);
  write(store, photo, '');
  assert.equal(store.read(photo).comment, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments.entries, {});
  assert.ok(!fs.existsSync(jsonPath + '.tmp'));
}));

test('private review keys use the bounded strict comment owner',()=>fixture(({jsonPath,store})=>{
  assert.deepEqual([...store.reviewKeys()],[]);
  write(store,{url:'/api/google-photos/media/SYNTHETIC'},'Private note');
  assert.deepEqual([...store.reviewKeys()],['google:SYNTHETIC']);
  const before=fs.readFileSync(jsonPath);assert.doesNotMatch(JSON.stringify([...store.reviewKeys()]),/Private note/);
  const corrupted=JSON.parse(before);corrupted.privatePhotoComments.version=2;fs.writeFileSync(jsonPath,JSON.stringify(corrupted));
  assert.throws(()=>store.reviewKeys(),/Private photo comments/);
}));

test('duplicate refusal and subsequent unique saves retain private dictionary', () => fixture(({ jsonPath, store }) => {
  write(store, photo, 'Retained');
  const before = fs.readFileSync(jsonPath);
  assert.throws(() => saveCollectionsSnapshot({ jsonPath, collections: { A: [photo], B: [photo] }, state: {} }), { code: 'DUPLICATE_COLLECTION_URLS' });
  assert.deepEqual(fs.readFileSync(jsonPath), before);
  assert.equal(store.read(photo).comment, 'Retained');
  // Synthetic repair only: retain private metadata while removing one duplicate.
  const repaired = JSON.parse(before);
  repaired.feeds.B = [];
  fs.writeFileSync(jsonPath, JSON.stringify(repaired));
  saveCollectionsSnapshot({ jsonPath, collections: { A: [photo], B: [] }, state: {}, lastFeedUpdated: 456 });
  const snapshot = loadCollectionsSnapshot({ jsonPath, defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) });
  assert.ok(!JSON.stringify(snapshot).includes('Retained'));
  saveCollectionsSnapshot({ jsonPath, collections: { A: [] }, state: {} });
  assert.equal(createPhotoCommentStore({ jsonPath }).read(photo).comment, 'Retained');
  assert.equal(JSON.parse(fs.readFileSync(jsonPath)).lastFeedUpdated, 456);
}));

test('Google sync and changed signed URLs keep stable private annotation without cache injection', () => fixture(({ store }) => {
  const a = { id: 'id', url: '/api/google-photos/media/id?w=20', googleBaseUrl: 'old', rating: 9 };
  write(store, a, 'Private');
  const [refreshed] = mergeSyncedMediaItems([{ ...a, url: '/api/google-photos/media/id?w=200', googleBaseUrl: 'fresh' }], [a]);
  assert.equal(store.read(refreshed).comment, 'Private');
  assert.equal(refreshed.rating, 9);
  assert.ok(!JSON.stringify(refreshed).includes('Private'));
}));

test('corrupt collection/private data and read failures never overwrite the original', () => fixture(({ jsonPath, store }) => {
  for (const content of ['{', '[]', '{"privatePhotoComments":{"version":2,"entries":{}}}']) {
    fs.writeFileSync(jsonPath, content);
    assert.throws(() => write(store, photo, 'Must not save'));
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), content);
  }
  fs.unlinkSync(jsonPath);
  assert.throws(() => write(store, photo, 'Must not recreate'));
  assert.ok(!fs.existsSync(jsonPath));
}));

test('failed write or rename preserves original and cleans only the task temporary file', () => fixture(({ jsonPath }) => {
  const before = fs.readFileSync(jsonPath);
  for (const operation of ['writeFileSync', 'renameSync']) {
    const fsImpl = { ...fs, [operation]() { throw new Error('Injected ' + operation); } };
    assert.throws(() => write(createPhotoCommentStore({ jsonPath, fsImpl }), photo, 'Private'), /Injected/);
    assert.deepEqual(fs.readFileSync(jsonPath), before);
    assert.ok(!fs.existsSync(jsonPath + '.tmp'));
  }
}));

test('equal write/empty clear needs no filesystem mutation', () => fixture(({ jsonPath, store }) => {
  write(store, photo, 'Note');
  const fsImpl = { ...fs, writeFileSync() { throw new Error('Unexpected write'); } };
  const unchanged = createPhotoCommentStore({ jsonPath, fsImpl });
  assert.equal(write(unchanged, photo, 'Note').comment, 'Note');
  assert.equal(write(unchanged, { url: 'https://images.example.test/missing' }, '').comment, '');
}));


test('generated identity keys round-trip for encoded line breaks and reserved names', () => fixture(({ store }) => {
  ['\n', '\r', '\u2028', '__proto__', 'constructor', 'a/b', '#?%'].forEach(id => {
    const row = { url: `/api/google-photos/media/${encodeURIComponent(id)}?w=20` };
    write(store, row, 'Retained');
    assert.equal(store.read(row).comment, 'Retained');
  });
}));

test('normal-save and startup-dedup partial-write/rename failures preserve original', () => fixture(({ jsonPath, store }) => {
  write(store, photo, 'Private');
  // This fault-injection test needs an unambiguous file to reach the write path.
  const unique = JSON.parse(fs.readFileSync(jsonPath));
  unique.feeds.B = [];
  fs.writeFileSync(jsonPath, JSON.stringify(unique));
  const before = fs.readFileSync(jsonPath);
  // Isolate the codec filesystem dependency; never patch global fs.
  const { compileFunction } = require('node:vm');
  const { createRequire } = require('node:module');
  const filename = require.resolve('../config/collectionsCodec.js');
  const localRequire = createRequire(filename);
  ['writeFileSync', 'renameSync'].forEach(operation => {
    const injected = { ...fs, [operation](target) {
      if (operation === 'writeFileSync') fs.writeFileSync(target, before.subarray(0, 48));
      throw new Error('Injected ' + operation);
    } };
    const module = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'exports'], { filename })(
      name => name === 'fs' ? injected : localRequire(name), module, module.exports
    );
    assert.throws(() => module.exports.saveCollectionsSnapshot({ jsonPath, collections: {}, state: {} }), /Injected/);
    assert.deepEqual(fs.readFileSync(jsonPath), before);
    module.exports.loadCollectionsSnapshot({ jsonPath, defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) });
    assert.deepEqual(fs.readFileSync(jsonPath), before);
    assert.ok(!fs.existsSync(jsonPath + '.tmp'));
  });
}));

test('pure exact compare and actual two stores preserve concurrent data, required conditions and idempotent retry', () => fixture(({jsonPath,store,original}) => {
  const {comparePhotoComment}=require('../domain/photoComments.js');
  assert.equal(comparePhotoComment('old','new','new'),'unchanged');assert.equal(comparePhotoComment('old','new','other'),'conflict');assert.equal(comparePhotoComment('old','new','old'),'write');
  for(const expected of [undefined,null,0,' untrimmed '])assert.throws(()=>store.write(photo,'',expected),/precondition/);
  const other=createPhotoCommentStore({jsonPath});const observed=other.read(photo);
  store.write(photo,'Newer','');const bytes=fs.readFileSync(jsonPath);
  assert.deepEqual(other.write(photo,'Stale',observed.comment),{key:observed.key,comment:'Newer',precondition:'exact-comment-v1',conflict:true});assert.deepEqual(fs.readFileSync(jsonPath),bytes);
  const noWrites=createPhotoCommentStore({jsonPath,fsImpl:{...fs,writeFileSync(){throw new Error('No rewrite permitted');}}});
  assert.equal(noWrites.write(photo,'Newer','').comment,'Newer');assert.deepEqual(fs.readFileSync(jsonPath),bytes);
  assert.deepEqual(JSON.parse(bytes).feeds,original.feeds);assert.deepEqual(JSON.parse(bytes).custom,original.custom);
}));

test('pure bounded comment drafts retain navigation, isolate stale completions and never evict protected entries', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/photoComments.js'),'utf8');
  const {updateCommentEntries:reduce,findCommentEntry:find,canRetainComment,readCommentConflict,readCommentResult,COMMENT_DRAFT_LIMIT}=await import('data:text/javascript,'+encodeURIComponent(source));
  const token=Symbol(),generation='a'.repeat(64),result={key:'url:a',comment:'',generation};
  assert.throws(()=>readCommentResult(result),/support safe saves/);
  assert.throws(()=>readCommentResult({key:'url:a',comment:'',precondition:'exact-comment-v1'}),/support safe saves/);
  assert.deepEqual(readCommentResult({...result,precondition:'exact-comment-v1'}),result);
  const latest={...result,comment:'Remote',precondition:'exact-comment-v1'};
  assert.deepEqual(readCommentConflict({status:409,payload:{latest}},'url:a'),{key:'url:a',comment:'Remote',generation});
  assert.equal(readCommentConflict({status:409,payload:{latest}},'url:other'),null);
  assert.equal(readCommentConflict({status:409,payload:{latest:{...latest,precondition:'invalid'}}},'url:a'),null);
  assert.equal(readCommentConflict({status:500,payload:{latest}},'url:a'),null);
  const initial=Object.freeze([]),read=reduce(initial,{type:'read',url:'a',request:token});
  let state=reduce(read,{type:'loaded',url:'a',request:token,result});state=reduce(state,{type:'edit',url:'a',draft:'My draft'});
  const original=state.map(row=>({...row}));const frozen=Object.freeze(state.map(row=>Object.freeze(row)));
  assert.equal(reduce(frozen,{type:'loaded',url:'a',request:Symbol(),result:{...result,comment:'Late'}}),frozen);
  assert.equal(reduce(frozen,{type:'toString',url:'a'}),frozen,'unknown action names are ignored');
  let refreshed=reduce(frozen,{type:'read',url:'a',request:token});refreshed=reduce(refreshed,{type:'loaded',url:'a',request:token,result:{...result,comment:'Other client'}});
  assert.equal(find(refreshed,'a').draft,'My draft');assert.equal(find(refreshed,'a').latest,'Other client');
  refreshed=reduce(refreshed,{type:'reconcile',url:'a',draft:'keep'});assert.equal(find(refreshed,'a').saved,'Other client');assert.equal(find(refreshed,'a').draft,'My draft');
  let pending=reduce(refreshed,{type:'saving',url:'a',request:token});
  assert.equal(reduce(pending,{type:'conflict',url:'a',request:Symbol(),result:{...result,comment:'Late'}}),pending);
  assert.equal(reduce(pending,{type:'conflict',url:'a',request:token,result:{key:'url:other',comment:'Wrong'}}),pending);
  const conflict=reduce(pending,{type:'conflict',url:'a',request:token,result:{...result,comment:'Remote'}});
  assert.equal(find(conflict,'a').latest,'Remote');assert.equal(find(conflict,'a').draft,'My draft');
  // A newer draft may have been retained by another mounted view; late ack preserves it.
  pending=pending.map(row=>({...row,draft:'Even newer draft'}));pending=reduce(pending,{type:'saved',url:'a',request:token,result:{...result,comment:'My draft'},draft:'My draft'});
  assert.equal(find(pending,'a').draft,'Even newer draft');assert.equal(find(pending,'a').saved,'My draft');
  const uncertain=reduce(reduce(refreshed,{type:'saving',url:'a',request:token}),{type:'save-error',url:'a',request:token,error:'Acknowledgement unavailable'});
  const edited=reduce(uncertain,{type:'edit',url:'a',draft:'Other client'});assert.equal(find(edited,'a').error,'Acknowledgement unavailable');
  const cancelled=reduce(edited,{type:'cancel',url:'a'});assert.equal(find(cancelled,'a').status,'loading');assert.equal(find(cancelled,'a').error,'');
  assert.deepEqual(frozen,original);assert.deepEqual(initial,[]);
  const full=Object.freeze(Array.from({length:COMMENT_DRAFT_LIMIT},(_,i)=>Object.freeze({url:String(i),key:'url:'+i,saved:'',draft:'private',status:'ready',error:'',expanded:false})));
  assert.equal(canRetainComment(full,'new'),false);assert.equal(reduce(full,{type:'read',url:'new',request:token}),full);
  const clean=reduce(full,{type:'cancel',url:'0'});assert(canRetainComment(clean,'new'));assert.equal(reduce(clean,{type:'read',url:'new',request:token}).length,COMMENT_DRAFT_LIMIT);
});


test('presence keys validate one private snapshot and never mutate it', () => fixture(({jsonPath,store})=>{
  assert.deepEqual([...store.keys()],[]);write(store,photo,'private sentinel');
  const before=fs.readFileSync(jsonPath,'utf8');assert.deepEqual([...store.keys()],['url:'+photo.url]);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),before);
  const doc=JSON.parse(before);doc.privatePhotoComments={version:2,entries:{}};fs.writeFileSync(jsonPath,JSON.stringify(doc));
  assert.throws(()=>store.keys(),/Private photo comments/);
}));


test('comment writes preserve opaque top-level extensions and reject invalid UTF-8',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-comment-opaque-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'),url='synthetic';
  const first='"extension":{"integer":9007199254740993,"nested":{"k":1,"k":2}}';
  const second='"extension":{"overflow":1e400}';
  const feeds={A:[{url,rating:3}]};
  fs.writeFileSync(jsonPath,`{${first},"feeds":${JSON.stringify(feeds)},${second}}`);
  const store=createPhotoCommentStore({jsonPath});store.write({url},'fixture note','');
  const after=fs.readFileSync(jsonPath,'utf8');
  assert(after.includes(first),'first opaque member lost');assert(after.includes(second),'second opaque member lost');
  assert.equal(store.read({url}).comment,'fixture note');assert.equal(JSON.parse(after).feeds.A[0].rating,3);
  const invalid=Buffer.concat([Buffer.from('{"extension":"'),Buffer.from([0xff]),Buffer.from(`","feeds":${JSON.stringify(feeds)}}`)]);
  fs.writeFileSync(jsonPath,invalid);assert.throws(()=>store.write({url},'fixture note',''));
  assert.deepEqual(fs.readFileSync(jsonPath),invalid,'invalid UTF-8 was replaced');
});


test('comment writes do not replace invalid UTF-8 in known sections',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-comment-known-invalid-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json'),url='synthetic';
  const raw=Buffer.concat([Buffer.from('{"feeds":{"A":[{"url":"synthetic","title":"'),Buffer.from([0xff]),Buffer.from('"}]}}')]);
  fs.writeFileSync(jsonPath,raw);const store=createPhotoCommentStore({jsonPath});
  assert.throws(()=>store.write({url},'fixture note',''));
  assert.deepEqual(fs.readFileSync(jsonPath),raw);
});

test('private review observes only the selected comment without changing the owner', () => fixture(({jsonPath,store}) => {
  const selected={url:'/api/google-photos/media/selected'}, other={url:'/api/google-photos/media/other'};
  write(store,selected,'Selected note');write(store,other,'Other note');
  const before=fs.readFileSync(jsonPath), result=store.readForReview(selected);
  assert.deepEqual(result,{key:'google:selected',comment:'Selected note',precondition:'exact-comment-v1'});
  assert.equal(store.readForReview({url:'/api/google-photos/media/missing'}).comment,'');
  assert.doesNotMatch(JSON.stringify(result),/Other note/);assert.deepEqual(fs.readFileSync(jsonPath),before);
  write(store,other,'Changed elsewhere');
  const after=fs.readFileSync(jsonPath);assert.deepEqual(store.readForReview(selected),result);
  assert.deepEqual(fs.readFileSync(jsonPath),after,'review does not write even after unrelated changes');
  write(store,selected,'Changed selected note');assert.notEqual(store.readForReview(selected).comment,result.comment);
}));

test('private review rejects malformed, invalid-UTF8, oversized and unsafe comment owners', () => fixture(({jsonPath,store}) => {
  for (const bytes of [Buffer.from('{'),Buffer.from('{"x":"\xff"}','binary'),Buffer.from('{"privatePhotoComments":{"version":2,"entries":{}}}')]) {
    fs.writeFileSync(jsonPath,bytes);assert.throws(()=>store.readForReview(photo));assert.deepEqual(fs.readFileSync(jsonPath),bytes);
  }
  fs.truncateSync(jsonPath,8*1024*1024+1);assert.throws(()=>store.readForReview(photo),/unavailable/);
  const target=jsonPath+'.target';fs.writeFileSync(target,'{}');fs.unlinkSync(jsonPath);fs.symlinkSync(target,jsonPath);
  assert.throws(()=>store.readForReview(photo),/unavailable/);assert.equal(fs.readFileSync(target,'utf8'),'{}');
  fs.unlinkSync(jsonPath);fs.linkSync(target,jsonPath);assert.throws(()=>store.readForReview(photo),/unavailable/);
}));

test('private review rejects a path replaced during its descriptor read', () => fixture(({jsonPath}) => {
  const replacement=jsonPath+'.new';fs.writeFileSync(replacement,JSON.stringify({privatePhotoComments:{version:1,entries:{['url:'+photo.url]:'Replacement'}}}));
  let replaced=false;
  const fsImpl={...fs,readSync(...args){const count=fs.readSync(...args);if(!replaced){replaced=true;fs.renameSync(replacement,jsonPath);}return count;}};
  assert.throws(()=>createPhotoCommentStore({jsonPath,fsImpl}).readForReview(photo),/unavailable/);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath,'utf8')).privatePhotoComments.entries['url:'+photo.url],'Replacement');
}));


test('private review refuses platforms without no-follow support', () => fixture(({jsonPath}) => {
  const fsImpl={...fs,constants:{...fs.constants,O_NOFOLLOW:undefined}};
  assert.throws(()=>createPhotoCommentStore({jsonPath,fsImpl}).readForReview(photo),/unavailable/);
}));

test('private review treats a missing comment file as empty without creating it', () => fixture(({jsonPath,store}) => {
  fs.unlinkSync(jsonPath);
  assert.deepEqual(store.readForReview(photo),{key:photoCommentKey(photo),comment:'',precondition:'exact-comment-v1'});
  assert.equal(fs.existsSync(jsonPath),false);
}));

test('bounded review reader permits only an initially missing file under a real parent', () => fixture(({jsonPath}) => {
  const {readBoundedRegularFile}=require('../utils/readBoundedRegularFile.js'),dir=path.dirname(jsonPath);
  fs.unlinkSync(jsonPath);
  assert.equal(readBoundedRegularFile(jsonPath,{maxBytes:100,allowMissing:true}),null);
  assert.throws(()=>readBoundedRegularFile(jsonPath,{maxBytes:100}),{code:'ENOENT'});
  assert.throws(()=>readBoundedRegularFile(path.join(dir,'missing-parent','file'),{maxBytes:100,allowMissing:true}),{code:'ENOENT'});
  const link=path.join(dir,'linked-parent');fs.symlinkSync(dir,link,'dir');
  assert.throws(()=>readBoundedRegularFile(path.join(link,'file'),{maxBytes:100,allowMissing:true}),/unavailable/);
}));

test('guarded comment saves reject stale change-and-change-back without writing', () => fixture(({jsonPath,store}) => {
  const other=createPhotoCommentStore({jsonPath});
  store.write(photo,'A','');
  const stale=store.read(photo);
  assert.match(stale.generation,/^[a-f0-9]{64}$/);
  let latest=other.read(photo);
  assert.equal(other.write(photo,'B',latest.comment,latest.generation).comment,'B');
  latest=other.read(photo);
  assert.equal(other.write(photo,'A',latest.comment,latest.generation).comment,'A');
  const before=fs.readFileSync(jsonPath);
  const result=store.write(photo,'Stale draft',stale.comment,stale.generation);
  assert.equal(result.conflict,true);
  assert.equal(result.comment,'A');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
  const matching=store.write(photo,'A',stale.comment,stale.generation);
  assert.equal(matching.conflict,undefined,'an already matching value needs no write');
  assert.deepEqual(fs.readFileSync(jsonPath),before);
}));


test('dirty comment draft does not silently rebase after the same text is re-observed', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/photoComments.js'),'utf8');
  const {updateCommentEntries:step,findCommentEntry:find}=await import('data:text/javascript,'+encodeURIComponent(source));
  const first='a'.repeat(64),later='b'.repeat(64),token=Symbol();
  let entries=step([],{type:'read',url:'a',request:token});
  entries=step(entries,{type:'loaded',url:'a',request:token,result:{key:'url:a',comment:'A',generation:first}});
  entries=step(entries,{type:'edit',url:'a',draft:'Draft'});
  entries=step(entries,{type:'read',url:'a',request:token});
  entries=step(entries,{type:'loaded',url:'a',request:token,result:{key:'url:a',comment:'A',generation:later}});
  assert.equal(find(entries,'a').draft,'Draft');assert.equal(find(entries,'a').latest,'A');
  assert.equal(find(entries,'a').generation,first,'the stale guard is not silently replaced');
  entries=step(entries,{type:'reconcile',url:'a',draft:'keep'});
  assert.equal(find(entries,'a').draft,'Draft');assert.equal(find(entries,'a').generation,later);
});

test('confirmed same-value and unrelated writes conservatively invalidate a guarded draft', () => fixture(({jsonPath,store}) => {
  store.write(photo,'A','');const stale=store.read(photo);
  const reaffirmed=store.write(photo,'A','A',stale.generation);
  assert.notEqual(reaffirmed.generation,stale.generation);
  const after=fs.readFileSync(jsonPath);
  assert.equal(store.write(photo,'Draft','A',stale.generation).conflict,true);
  assert.deepEqual(fs.readFileSync(jsonPath),after);
  const latest=store.read(photo);
  require('../config/atomicFile.js').writeAtomicFile(path.join(path.dirname(jsonPath),'unrelated.json'),'{}');
  assert.equal(store.write(photo,'Draft','A',latest.generation).conflict,true);
  assert.deepEqual(fs.readFileSync(jsonPath),after);
  assert.equal(Object.hasOwn(store.readForReview(photo),'generation'),false);
}));


test('changed comments preserve unrecognized private metadata',()=>fixture(({jsonPath,store,original})=>{
  const extension={note:'synthetic',revision:4};
  fs.writeFileSync(jsonPath,JSON.stringify({...original,privatePhotoComments:{version:1,entries:{},extension}}));
  write(store,photo,'A synthetic note');
  const saved=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
  assert.deepEqual(saved.privatePhotoComments.extension,extension);
  assert.equal(saved.privatePhotoComments.entries[photoCommentKey(photo)],'A synthetic note');
}));

test('comment writes refuse lossy managed data but no-ops remain read-only',()=>fixture(({jsonPath,store})=>{
  const source='{"feeds":{"A":[{"url":"synthetic","extra":1e400}]},"privatePhotoComments":{"version":1,"entries":{}}}';
  fs.writeFileSync(jsonPath,source);
  assert.equal(write(store,photo,'').comment,'');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),source,'no-op must not write');
  assert.throws(()=>write(store,photo,'A synthetic note'));
  assert.equal(fs.readFileSync(jsonPath,'utf8'),source,'refused write must retain original bytes');
}));

test('saved-note review validates its response and never replaces a protected draft', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../client/src/state/photoComments.js'), 'utf8');
  const { readSavedNotesResponse, updateCommentEntries: step, findCommentEntry: find } =
    await import('data:text/javascript,' + encodeURIComponent(source));
  const fixture = { format: 'lumina-private-photo-notes-v1',
    entries: { 'url:old': 'Old note', 'google:fixture': '<b>Text</b>' } };
  assert.deepEqual(readSavedNotesResponse(fixture), [
    { key: 'url:old', note: 'Old note' }, { key: 'google:fixture', note: '<b>Text</b>' }
  ]);
  assert.deepEqual(readSavedNotesResponse({ format: 'lumina-private-photo-notes-v1', entries: {} }), []);
  for (const value of [null, {}, { ...fixture, format: 'wrong' }, { ...fixture, entries: [] },
    { ...fixture, entries: null }, { ...fixture, format: 'lumina-private-photo-notes-v2' },
    { ...fixture, entries: { invalid: 'Note' } },
    { ...fixture, entries: { 'url:x': ' untrimmed ' } },
    { ...fixture, entries: { 'url:x': 'x'.repeat(2001) } },
    { ...fixture, feeds: {} }]) {
    assert.throws(() => readSavedNotesResponse(value), /saved notes/i);
  }
  const token = Symbol(), result = { key: 'url:current', comment: '', generation: 'a'.repeat(64) };
  let entries = step([], { type: 'read', url: 'current', request: token });
  entries = step(entries, { type: 'loaded', url: 'current', request: token, result });
  const before = entries;
  const inserted = step(entries, { type: 'recover-draft', url: 'current', draft: 'Old note' });
  assert.equal(find(inserted, 'current').draft, 'Old note');
  assert.equal(find(inserted, 'current').saved, '', 'review never saves the draft');
  assert.equal(find(before, 'current').draft, '', 'the prior state is unchanged');
  assert.equal(step(inserted, { type: 'recover-draft', url: 'current', draft: 'Other' }), inserted,
    'a nonempty draft cannot be replaced by a late selection');
  for (const changes of [{ status: 'loading' }, { status: 'saving' }, { latest: 'Other' }, { error: 'Unconfirmed' }]) {
    const protectedEntries = entries.map(row => ({ ...row, ...changes }));
    assert.equal(step(protectedEntries, { type: 'recover-draft', url: 'current', draft: 'Old note' }), protectedEntries);
  }
  for (const draft of ['', ' untrimmed ', 'x'.repeat(2001), null]) {
    assert.equal(step(entries, { type: 'recover-draft', url: 'current', draft }), entries);
  }
});


test('saved-note response limits streamed bytes and rejects invalid UTF-8', async t => {
  const { readSavedPhotoNotes } = await import('../../client/src/api/luminaClient.js');
  assert.equal(typeof readSavedPhotoNotes, 'function');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const headers = { get: name => name.toLowerCase() === 'x-lumina-private-notes' ? 'v1' : null };
  const document = {format:'lumina-private-photo-notes-v1',entries:{'url:old':'A 🌿 note'}};
  const encoded = new TextEncoder().encode(JSON.stringify(document));
  const split = encoded.indexOf(0xf0) + 2;
  let reads = 0, released = 0, request;
  const response = chunks => ({ ok:true, headers, body:{ getReader:() => ({
    async read() { reads++; return chunks.length ? {done:false,value:chunks.shift()} : {done:true}; },
    releaseLock() { released++; }
  }) } });
  globalThis.fetch = async (url, options) => { request = {url,options}; return response([encoded.slice(0,split),encoded.slice(split)]); };
  const controller = new AbortController();
  assert.deepEqual(await readSavedPhotoNotes({signal:controller.signal}),document);
  assert.equal(request.url,'/api/admin/private-photo-notes/review');
  assert.equal(request.options.method,'POST');
  assert.equal(request.options.cache,'no-store');
  assert.deepEqual(JSON.parse(request.options.body),{includePrivateComments:true});
  assert.equal(request.options.signal,controller.signal);
  assert.equal(reads,3); assert.equal(released,1);

  reads=0;released=0;
  globalThis.fetch = async () => response([new Uint8Array([123]),new Uint8Array(8 * 1024 * 1024 + 1025),new Uint8Array([125])]);
  await assert.rejects(readSavedPhotoNotes(),/unavailable/i);
  assert.equal(reads,2,'reader stops before requesting another chunk'); assert.equal(released,1);
  reads=0;released=0;
  const invalidUtf8 = Buffer.concat([Buffer.from('{"note":"'),Buffer.from([0xc3,0x28]),Buffer.from('"}')]);
  assert.equal(JSON.parse(invalidUtf8.toString('utf8')).note,'\uFFFD(', 'replacement decoding would accept the JSON');
  globalThis.fetch = async () => response([invalidUtf8]);
  await assert.rejects(readSavedPhotoNotes());
  assert.equal(released,1,'invalid UTF-8 still releases the reader');
  globalThis.fetch = async () => response([]);
  await assert.rejects(readSavedPhotoNotes(),/unavailable/i);
  globalThis.fetch = async () => ({ok:true,headers:{get:()=>null},body:null});
  await assert.rejects(readSavedPhotoNotes(),/unavailable/i);
});


test('saved-note review accepts only the minimal private-note projection', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/photoComments.js'),'utf8');
  const {readSavedNotesResponse}=await import('data:text/javascript,'+encodeURIComponent(source));
  assert.equal(typeof readSavedNotesResponse,'function');
  const value={format:'lumina-private-photo-notes-v1',entries:{'url:old':'Old note','google:fixture':'Other note'}};
  assert.deepEqual(readSavedNotesResponse(value),[{key:'url:old',note:'Old note'},{key:'google:fixture',note:'Other note'}]);
  assert.deepEqual(readSavedNotesResponse({format:'lumina-private-photo-notes-v1',entries:{}}),[]);
  assert.throws(()=>readSavedNotesResponse({...value,feeds:{}}),/saved notes/i);
  assert.throws(()=>readSavedNotesResponse({format:'lumina-local-pools-v1',feeds:{},privatePhotoComments:{version:1,entries:{}}}),/saved notes/i);
});

test('saved-note fetch requests the explicit private-note projection', async t => {
  const {readSavedPhotoNotes}=await import('../../client/src/api/luminaClient.js');
  assert.equal(typeof readSavedPhotoNotes,'function');
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const value={format:'lumina-private-photo-notes-v1',entries:{'url:fixture':'Fixture note'}};
  const encoded=new TextEncoder().encode(JSON.stringify(value));
  let request,read=false,released=0;
  globalThis.fetch=async(url,options)=>{
    request={url,options};
    return {ok:true,headers:{get:name=>name.toLowerCase()==='x-lumina-private-notes'?'v1':null},
      body:{getReader:()=>({async read(){if(read)return {done:true};read=true;return {done:false,value:encoded};},
        releaseLock(){released++;}})}};
  };
  assert.deepEqual(await readSavedPhotoNotes(),value);
  assert.equal(request.url,'/api/admin/private-photo-notes/review');
  assert.equal(request.options.method,'POST');
  assert.equal(request.options.cache,'no-store');
  assert.deepEqual(JSON.parse(request.options.body),{includePrivateComments:true});
  assert.equal(released,1);
});


for (const [label, comments] of [
  ['duplicate comment owner', '"privatePhotoComments":{"version":1,"entries":{"url:fixture":"FIRST_PRIVATE_SENTINEL"}},"privatePhotoComments":{"version":1,"entries":{"url:fixture":"LAST_PRIVATE_SENTINEL"}}'],
  ['duplicate version', '"privatePhotoComments":{"version":1,"version":1,"entries":{}}'],
  ['duplicate entries owner', '"privatePhotoComments":{"version":1,"entries":{},"entries":{}}'],
  ['escaped duplicate note', '"privatePhotoComments":{"version":1,"entries":{"url:fixture":"FIRST_PRIVATE_SENTINEL","url:\\u0066ixture":"LAST_PRIVATE_SENTINEL"}}'],
  ['duplicate nested metadata', '"privatePhotoComments":{"version":1,"entries":{},"extension":{"key":1,"key":2}}'],
  ['duplicate metadata in array', '"privatePhotoComments":{"version":1,"entries":{},"extension":[{"key":1,"key":2}]}'],
  ['escaped duplicate owner', '"privatePhotoComments":{"version":1,"entries":{}},"\\u0070rivatePhotoComments":{"version":1,"entries":{}}']
]) {
  test('ambiguous private comments fail closed: ' + label, () => fixture(({jsonPath,store}) => {
    const selected = {url:'fixture'};
    const raw = '{"feeds":{},' + comments + '}';
    fs.writeFileSync(jsonPath,raw);
    for (const read of [() => store.read(selected), () => store.readForReview(selected),
      () => store.keys(), () => store.entries(), () => store.reviewKeys(),
      () => store.write(selected,'LAST_PRIVATE_SENTINEL','FIRST_PRIVATE_SENTINEL'),
      () => store.write(selected,'new','LAST_PRIVATE_SENTINEL')]) {
      assert.throws(read, error => {
        assert.doesNotMatch(String(error.message), /FIRST_PRIVATE_SENTINEL|LAST_PRIVATE_SENTINEL/);
        return true;
      });
      assert.equal(fs.readFileSync(jsonPath,'utf8'),raw, 'refusal must not rewrite the document');
    }
  }));
}

test('private comment reads ignore ambiguity in unrelated opaque fields', () => fixture(({jsonPath,store}) => {
  const raw = '{"extension":{"duplicate":1,"duplicate":2},"feeds":{},"privatePhotoComments":{"version":1.0,"entries":{"url:fixture":"Known"}}}';
  fs.writeFileSync(jsonPath,raw);
  assert.equal(store.read({url:'fixture'}).comment,'Known');
  assert.equal(store.readForReview({url:'fixture'}).comment,'Known');
  assert.deepEqual([...store.keys()],['url:fixture']);
  assert.deepEqual([...store.reviewKeys()],['url:fixture']);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));


test('canonical private comment reads retain notes without rewriting', () => fixture(({jsonPath,store}) => {
  const original = {feeds:{A:[{url:'fixture'}]},privatePhotoComments:{version:1,entries:{'url:fixture':'Known'}}};
  for (const suffix of ['', '\n']) {
    const raw = JSON.stringify(original,null,2) + suffix;
    fs.writeFileSync(jsonPath,raw);
    assert.equal(store.read({url:'fixture'}).comment,'Known');
    assert.equal(store.readForReview({url:'fixture'}).comment,'Known');
    assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
  }
}));


test('canonical notes skip the scanner while other documents retain ambiguity checks', () => {
  const {compileFunction} = require('node:vm');
  const {createRequire} = require('node:module');
  const filename = require.resolve('../config/collectionsCodec.js');
  const localRequire = createRequire(filename), parser = localRequire('jsonc-parser');
  let scans = 0;
  const module = {exports:{}};
  compileFunction(fs.readFileSync(filename,'utf8'),['require','module','exports'],{filename})(
    name => name === 'jsonc-parser' ? {...parser,createScanner(...args){scans++;return parser.createScanner(...args);}} : localRequire(name),
    module, module.exports
  );
  const snapshot = {feeds:{},privatePhotoComments:{version:1,entries:{'url:fixture':'Known'}}};
  const decode = module.exports.readPrivateCommentSnapshot;
  assert.deepEqual(decode(Buffer.from(JSON.stringify(snapshot,null,2) + '\n')),snapshot);
  assert.equal(scans,0,'canonical data should reuse the existing fast path');
  assert.deepEqual(decode(Buffer.from(JSON.stringify(snapshot))),snapshot);
  assert.equal(scans,1,'noncanonical data must scan JSON tokens');
  assert.throws(() => decode(Buffer.from('{"privatePhotoComments":{"version":1,"entries":{"url:fixture":"first","url:fixture":"last"}}}')));
  assert.equal(scans,2,'duplicate-key refusal must scan JSON tokens');
});


test('deeply nested unrelated opaque data does not hide valid private notes', () => fixture(({jsonPath,store}) => {
  const raw = '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{"url:fixture":"Known"}},"extension":' +
    '['.repeat(50000) + '0' + ']'.repeat(50000) + '}';
  fs.writeFileSync(jsonPath,raw);
  assert.equal(store.read({url:'fixture'}).comment,'Known');
  assert.equal(store.readForReview({url:'fixture'}).comment,'Known');
  assert.deepEqual([...store.keys()],['url:fixture']);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));


test('noncanonical notes accept valid JSON scalar spellings and unrelated duplicates', () => fixture(({jsonPath,store}) => {
  const raw = '{"feeds":{},"privatePhotoComments":{"version":1e0,"entries":{"url:fixture":"N\\u006fte"},"extra":1e400},"extension":{"x":1,"x":2}}';
  fs.writeFileSync(jsonPath,raw);
  assert.equal(store.read({url:'fixture'}).comment,'Note');
  assert.equal(store.readForReview({url:'fixture'}).comment,'Note');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));

test('deep private metadata is scanned iteratively and duplicate keys fail closed', () => fixture(({jsonPath,store}) => {
  const prefix = '{"feeds":{},"privatePhotoComments":{"version":1,"entries":{},"extra":';
  const raw = prefix + '['.repeat(50000) + '{"same":1,"same":2}' + ']'.repeat(50000) + '}}';
  fs.writeFileSync(jsonPath,raw);
  assert.throws(() => store.read({url:'fixture'}),/unavailable/);
  assert.throws(() => store.readForReview({url:'fixture'}),/unavailable/);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));


test('missing scanner refuses only note reads that require it', () => {
  const {compileFunction} = require('node:vm');
  const {createRequire} = require('node:module');
  const filename = require.resolve('../config/collectionsCodec.js');
  const localRequire = createRequire(filename), parser = localRequire('jsonc-parser');
  const module = {exports:{}};
  compileFunction(fs.readFileSync(filename,'utf8'),['require','module','exports'],{filename})(
    name => name === 'jsonc-parser' ? {...parser,createScanner:undefined} : localRequire(name),
    module, module.exports
  );
  const snapshot = {feeds:{},privatePhotoComments:{version:1,entries:{}}};
  assert.deepEqual(module.exports.readPrivateCommentSnapshot(Buffer.from(JSON.stringify(snapshot,null,2))),snapshot);
  assert.throws(() => module.exports.readPrivateCommentSnapshot(Buffer.from(JSON.stringify(snapshot))),/unavailable/);
});


test('large pretty-looking private reads do not invoke the pretty serializer', () => {
  const {compileFunction} = require('node:vm');
  const {createRequire} = require('node:module');
  const filename = require.resolve('../config/collectionsCodec.js'), localRequire = createRequire(filename);
  let serializations = 0;
  const json = {parse:JSON.parse, stringify(...args){serializations++;return JSON.stringify(...args);}};
  const module = {exports:{}};
  compileFunction(fs.readFileSync(filename,'utf8'),['require','module','exports','JSON'],{filename})(
    localRequire,module,module.exports,json
  );
  const raw = '{\n"feeds":{},"privatePhotoComments":{"version":1,"entries":{"url:fixture":"Known"},"extra":' +
    '['.repeat(10000) + '0' + ']'.repeat(10000) + '}}';
  const result = module.exports.readPrivateCommentSnapshot(Buffer.from(raw));
  assert.equal(result.privatePhotoComments.entries['url:fixture'],'Known');
  assert.equal(serializations,0,'large inputs must not be pretty-printed during reads');
});

test('pretty-looking duplicate private keys still fail closed', () => fixture(({jsonPath,store}) => {
  const raw = '{\n  "feeds": {},\n  "privatePhotoComments": {\n    "version": 1,\n    "entries": {"url:fixture":"FIRST_PRIVATE_SENTINEL","url:\\u0066ixture":"LAST_PRIVATE_SENTINEL"}\n  }\n}';
  fs.writeFileSync(jsonPath,raw);
  assert.throws(() => store.read({url:'fixture'}),/unavailable/);
  assert.throws(() => store.readForReview({url:'fixture'}),/unavailable/);
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));

test('private reads reject invalid UTF-8 and a leading BOM without modifying data', () => fixture(({jsonPath,store}) => {
  const valid = Buffer.from('{"feeds":{},"privatePhotoComments":{"version":1,"entries":{}}}');
  const invalid = Buffer.concat([Buffer.from('{"feeds":{},"extension":"'),Buffer.from([0xff]),Buffer.from('"}')]);
  for (const bytes of [invalid, Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),valid])]) {
    fs.writeFileSync(jsonPath,bytes);
    for (const read of [() => store.read({url:'fixture'}),() => store.readForReview({url:'fixture'}),
      () => store.keys(),() => store.entries(),() => store.reviewKeys(),() => store.write({url:'fixture'},'new','')]) {
      assert.throws(read);
      assert.deepEqual(fs.readFileSync(jsonPath),bytes);
    }
  }
}));


test('private scanner skips JSON whitespace before calling the token scanner', () => {
  const {compileFunction} = require('node:vm');
  const {createRequire} = require('node:module');
  const filename = require.resolve('../config/collectionsCodec.js');
  const localRequire = createRequire(filename), parser = localRequire('jsonc-parser');
  const module = {exports:{}};
  const guardedScanner = (text,...args) => {
    const scanner = parser.createScanner(text,...args);
    return {...scanner,scan() {
      const code = text.charCodeAt(scanner.getPosition());
      assert.ok(![0x20,0x09,0x0a,0x0d].includes(code),'whitespace must be skipped without token allocation');
      return scanner.scan();
    }};
  };
  compileFunction(fs.readFileSync(filename,'utf8'),['require','module','exports'],{filename})(
    name => name === 'jsonc-parser' ? {...parser,createScanner:guardedScanner} : localRequire(name),
    module, module.exports
  );
  const raw = '{\n' + ' '.repeat(3000) + '"feeds":{}, "privatePhotoComments": {"version":1,"entries":{"url:fixture":"Known"}} }';
  assert.equal(module.exports.readPrivateCommentSnapshot(Buffer.from(raw)).privatePhotoComments.entries['url:fixture'],'Known');
});

test('private review can read valid notes with near-limit whitespace without rewriting', () => fixture(({jsonPath,store}) => {
  const prefix = '{"feeds":{},', suffix = '"privatePhotoComments":{"version":1,"entries":{"url:fixture":"Known"}}}';
  const raw = prefix + ' '.repeat(8 * 1024 * 1024 - Buffer.byteLength(prefix + suffix) - 1) + suffix;
  assert.ok(Buffer.byteLength(raw) < 8 * 1024 * 1024);
  fs.writeFileSync(jsonPath,raw);
  assert.equal(store.readForReview({url:'fixture'}).comment,'Known');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));


test('private key scanner agrees with the parser tree on varied synthetic documents', () => {
  const {parseTree} = require('jsonc-parser');
  const {readPrivateCommentSnapshot} = require('../config/collectionsCodec.js');
  let seed = 1729;
  const next = n => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) % n);
  const keys = ['', 'x', '__proto__', 'url:a', '😀', 'q"r', 'line\n', 'privatePhotoComments'];
  const keyText = key => key === 'x' && next(2) ? '"\\u0078"' : JSON.stringify(key);
  const item = depth => {
    if (!depth || next(4) === 0) return ['null','true','0','1e400',JSON.stringify('value:"{}:,😀')][next(5)];
    if (next(2) === 0) return '[' + Array.from({length:next(4)},() => item(depth - 1)).join(',') + ']';
    const seen = [];
    return '{' + Array.from({length:next(5)},() => {
      const key = seen.length && next(4) === 0 ? seen[next(seen.length)] : keys[next(keys.length)];
      seen.push(key);
      return keyText(key) + ':' + item(depth - 1);
    }).join(',') + '}';
  };
  const treeOK = node => {
    if (node.type === 'object') {
      const names = (node.children || []).map(property => property.children[0].value);
      if (new Set(names).size !== names.length) return false;
    }
    return (node.children || []).every(treeOK);
  };
  for (let index = 0; index < 5000; index++) {
    const raw = '{"extension":' + item(4) + ',"privatePhotoComments":' + item(4) +
      (next(8) === 0 ? ',"\\u0070rivatePhotoComments":{}' : '') + ',"extension":' + item(2) + '}';
    const errors = [], tree = parseTree(raw,errors);
    assert.deepEqual(errors,[]);
    const owners = tree.children.filter(property => property.children[0].value === 'privatePhotoComments');
    const expected = owners.length < 2 && (!owners.length || treeOK(owners[0].children[1]));
    let actual = true;
    try { readPrivateCommentSnapshot(Buffer.from(raw)); } catch { actual = false; }
    assert.equal(actual,expected,'synthetic document ' + index + ': ' + raw);
  }
});


test('private scanner skips quoted tokens instead of decoding them in the scanner', () => {
  const {compileFunction} = require('node:vm');
  const {createRequire} = require('node:module');
  const filename = require.resolve('../config/collectionsCodec.js');
  const localRequire = createRequire(filename), parser = localRequire('jsonc-parser');
  const module = {exports:{}};
  const guardedScanner = (text,...args) => {
    const scanner = parser.createScanner(text,...args);
    return {...scanner,scan() {
      assert.notEqual(text.charCodeAt(scanner.getPosition()),0x22,'quoted tokens must not be decoded by the scanner');
      return scanner.scan();
    }};
  };
  compileFunction(fs.readFileSync(filename,'utf8'),['require','module','exports'],{filename})(
    name => name === 'jsonc-parser' ? {...parser,createScanner:guardedScanner} : localRequire(name),
    module, module.exports
  );
  const raw = '{"feeds":{},"opaque":"' + 'x'.repeat(3000) + '","privatePhotoComments":{"version":1,"entries":{"url:fixture":"Known"}}}';
  assert.equal(module.exports.readPrivateCommentSnapshot(Buffer.from(raw)).privatePhotoComments.entries['url:fixture'],'Known');
});

test('private review reads near-limit escaped opaque strings without rewriting', () => fixture(({jsonPath,store}) => {
  const prefix = '{"feeds":{},"opaque":"', suffix = '","privatePhotoComments":{"version":1,"entries":{"url:fixture":"Known"}}}';
  const repeat = Math.floor((8 * 1024 * 1024 - Buffer.byteLength(prefix + suffix) - 1) / 2);
  const raw = prefix + '\\n'.repeat(repeat) + suffix;
  assert.ok(Buffer.byteLength(raw) < 8 * 1024 * 1024);
  fs.writeFileSync(jsonPath,raw);
  assert.equal(store.readForReview({url:'fixture'}).comment,'Known');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
}));

test('private string boundaries respect consecutive backslash parity', () => {
  const {readPrivateCommentSnapshot} = require('../config/collectionsCodec.js');
  for (const value of ['"', '\\"', '\\\\"', '\\\\\\"', 'ends\\', 'colon: " and braces {}']) {
    const snapshot = {feeds:{},privatePhotoComments:{version:1,entries:{'url:fixture':value}}};
    const raw = ' ' + JSON.stringify(snapshot);
    assert.deepEqual(readPrivateCommentSnapshot(Buffer.from(raw)),snapshot);
  }
});


test('escaped quoted private keys compare after decoding across slash parities', () => {
  const {readPrivateCommentSnapshot} = require('../config/collectionsCodec.js');
  for (let count = 0; count < 20; count++) {
    const key = 'url:fixture' + '\\'.repeat(count) + '"tail';
    const first = JSON.stringify(key), second = first.replace('"url:','"\\u0075rl:');
    const raw = '{"privatePhotoComments":{"version":1,"entries":{' + first + ':"First",' + second + ':"Last"}}}';
    assert.throws(() => readPrivateCommentSnapshot(Buffer.from(raw)),/unavailable/,'slash count ' + count);
  }
});
