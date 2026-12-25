const test = require('node:test');
const assert = require('node:assert/strict');
const { galleryPageRequest, projectPermanentGallery } = require('./permanentGallery.js');
const fs = require('node:fs'), path = require('node:path');
const { compileFunction } = require('node:vm'), { createRequire } = require('node:module');

test('permanent projection ignores feed selection, retains exclusions, exact dedupe and bounded pages without mutation', () => {
  const collections = { A: [null, 'bad', { url: 'temporary' }, { url: 'legacy', loved: 'true' },
    { url: 'same', loved: false }, { url: 'same', loved: true, rating: 1, isBroken: true, title: 'Hidden' }],
  B: [{ url: 'same', loved: true }, ...Array.from({ length: 125 }, (_, index) => ({ url: `u${index}`, loved: true }))], Bad: null };
  const googlePhotos = [{ url: 'google', loved: true }, { url: 'same', loved: true }];
  const before = JSON.stringify({ collections, googlePhotos });
  const input = { collections, googlePhotos, excludedKeywords: ['hidden'], page: 1, pageSize: 24 };
  const first = projectPermanentGallery(input);
  assert.equal(first.total, 127); assert.equal(first.photos.length, 24);
  assert.deepEqual(first.photos[0], { url: 'same', title: 'Hidden', pool: 'A', sourceScopeId: 'local:A', author: null, savedScore: 1, scoreState: 'scored', membership: 'true', exclusions: ['Banned rating', 'Marked broken', 'Excluded keyword'] });
  const last = projectPermanentGallery({ ...input, page: 999 });
  assert.equal(last.page, 6); assert.equal(last.photos.length, 7); assert.equal(last.photos.at(-1).url, 'google');
  assert.equal(JSON.stringify({ collections, googlePhotos }), before);
  assert.equal(projectPermanentGallery({ collections: {}, page: 3, pageSize: 24 }).page, 1);
});

test('Permanent projection retains first-loved source observations without inventing identity', async () => {
  const collections={'Google Photos':[
    {url:'shared',title:'Not permanent',loved:false},
    {url:'shared',title:'Local winner',loved:true,comment:'PRIVATE_NOTE'},
    {url:'local',title:'Local only',loved:true}
  ],Other:[{url:'shared',title:'Later local',loved:true}]};
  const googlePhotos=[{url:'shared',title:'Later Google',loved:true},
    {url:'google',title:'Google only',loved:true,googleBaseUrl:'PRIVATE_URL'}];
  const input={collections,googlePhotos,scope:'permanent',page:1,pageSize:24},before=structuredClone({collections,googlePhotos});
  const result=projectPermanentGallery(input);
  assert.deepEqual(result.photos.map(({url,sourceScopeId})=>[url,sourceScopeId]),[
    ['shared','local:Google Photos'],['local','local:Google Photos'],['google','google-cache']
  ]);
  assert.equal(result.photos[0].title,'Local winner');
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  assert.deepEqual({collections,googlePhotos},before);
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readGalleryQuery,readGallerySelectionPreview,emptyGallerySelection,updateGallerySelection,isOtherGalleryObservation,galleryObservationSourceLabel}=
    await import('data:text/javascript,'+encodeURIComponent(source));
  const request={...galleryPageRequest({scope:'permanent'}),page:1};
  assert.equal(readGalleryQuery(result,request),result);
  const preview={...result,capability:'bounded-gallery-observation-v1',pageSize:200};
  assert.equal(readGallerySelectionPreview(preview,{scope:'permanent'}),preview);
  const selected=updateGallerySelection(emptyGallerySelection(),{
    type:'add',photos:[result.photos[0],result.photos[2]],scope:'Permanent collection',scopeId:'permanent'
  });
  assert.deepEqual(selected.items.map(({observedScopeId,observedViewScopeId})=>[observedScopeId,observedViewScopeId]),[
    ['local:Google Photos','permanent'],['google-cache','permanent']
  ]);
  assert.equal(galleryObservationSourceLabel(selected.items[0]),'Google Photos · local pool');
  assert.equal(galleryObservationSourceLabel(selected.items[1]),'Google Photos · retained cache');
  assert.equal(isOtherGalleryObservation(selected.items[0],result.photos[0],'permanent'),false);
  assert.equal(isOtherGalleryObservation(selected.items[0],{...result.photos[0],sourceScopeId:'google-cache'},'permanent'),true);
  const untagged={...result.photos[0]};delete untagged.sourceScopeId;
  const legacy=updateGallerySelection(emptyGallerySelection(),{type:'add',photos:[untagged],scope:'Permanent collection',scopeId:'permanent'});
  assert.equal(legacy.items[0].observedScopeId,'permanent','an absent source is never guessed');
  assert.equal(legacy.items[0].observedViewScopeId,undefined);
  assert.doesNotThrow(()=>readGalleryQuery({...result,photos:[untagged,...result.photos.slice(1)]},request));
  const invalid={...result.photos[0],sourceScopeId:'local:Wrong'};
  assert.throws(()=>readGalleryQuery({...result,photos:[invalid,...result.photos.slice(1)]},request),/source/i);
  assert.throws(()=>readGallerySelectionPreview({...preview,photos:[invalid,...result.photos.slice(1)]},{scope:'permanent'}),/unavailable/i);
  assert.deepEqual(updateGallerySelection(selected,{type:'add',photos:[invalid],scope:'Permanent collection',scopeId:'permanent'}).items,selected.items);
});

test('slideshow scope is a bounded snapshot without changing playback or source rows', () => {
  const input={collections:{A:[{url:'stored',loved:true}]},playbackPhotos:[
    {url:'playing',title:'Playing',category:'A',rating:5,privateNote:'PRIVATE'},
    {url:'second',title:'Second',category:'B'},
    {url:'playing',title:'Duplicate'}
  ],scope:'slideshow',page:1,pageSize:1};
  const before=structuredClone(input), first=projectPermanentGallery(input);
  assert.equal(first.status,'available');assert.equal(first.total,2);assert.equal(first.photos.length,1);
  assert.equal(first.photos[0].url,'playing');assert.equal(first.photos[0].pool,'Slideshow snapshot');
  assert(first.scopes.some(scope=>scope.id==='slideshow' && scope.label.includes('snapshot')));
  assert.equal(projectPermanentGallery({...input,page:2}).photos[0].url,'second');
  assert.equal(projectPermanentGallery({...input,playbackPhotos:[]}).total,0);
  assert.equal(projectPermanentGallery({...input,playbackPhotos:[{url:' '}]}).total,0);
  assert.equal(projectPermanentGallery({...input,playbackPhotos:null}).status,'unavailable');
  assert(!JSON.stringify(first).includes('PRIVATE'));assert.deepEqual(input,before);
});

test('Gallery shows only a pending-review flag, never the private source receipt', async () => {
  const { GOOGLE_SOURCE_UNDO }=require('./googleSourceReview.js');
  const pending={url:'/api/google-photos/media/fixture?w=2560&h=1440',source:'google_photos',loved:true,
    [GOOGLE_SOURCE_UNDO]:{before:{googleBaseUrl:'PRIVATE_OLD'},expected:{googlePickerSessionId:'PRIVATE_SESSION'},mediaDigest:'PRIVATE_DIGEST'}};
  const input={collections:{},googlePhotos:[pending],scope:'google-cache',page:1,pageSize:24};
  const page=projectPermanentGallery(input);assert.equal(page.photos[0].sourceReviewPending,true);
  assert.doesNotMatch(JSON.stringify(page),/PRIVATE|luminaGoogleSourceUndo/);
  const ordinary=Array.from({length:25},(_,index)=>({url:`ordinary-${index}`,source:'google_photos'}));
  const many={...input,googlePhotos:[...ordinary,pending]};
  const before=JSON.stringify(many);
  assert.equal(projectPermanentGallery(many).photos.some(photo=>photo.sourceReviewPending),false);
  const first=projectPermanentGallery({...many,sort:'review'});
  assert.equal(first.photos[0].url,pending.url);assert.equal(first.photos[0].sourceReviewPending,true);
  assert.deepEqual(first.photos.slice(1).map(photo=>photo.url),ordinary.slice(0,23).map(photo=>photo.url));
  assert.equal(galleryPageRequest({scope:'google-cache',sort:'review'}).sort,'review');
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE|luminaGoogleSourceUndo/);
  assert.equal(JSON.stringify(many),before);
  const local=projectPermanentGallery({collections:{Local:[pending]},scope:'local:Local',page:1,pageSize:24});
  assert.equal(Object.hasOwn(local.photos[0],'sourceReviewPending'),false);
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readPermanentGallery}=await import('data:text/javascript,'+encodeURIComponent(source));
  assert.equal(readPermanentGallery(page),page);
  assert.throws(()=>readPermanentGallery({...page,photos:[{...page.photos[0],sourceReviewPending:'yes'}]}),/Invalid permanent/);
});

test('page decode rejects arrays, coercions, fractions, zero, unsafe values and oversized responses', () => {
  assert.deepEqual(galleryPageRequest({}), { page: 1, pageSize: 24, scope: 'permanent', q: '', sort: 'stored', creationYear: 'any', addedYear: 'any', score: 'any', scoreMin: 'any', scoreMax: 'any', membership: 'any', orientation: 'any', source: 'any', exclusion: 'all', commentPresence: 'any' });
  for (const value of ['', '0', '-1', '1.2', '1e2', 'Infinity', '9007199254740992', ['1'], {}, 1, null]) {
    assert.equal(galleryPageRequest({ page: value }), null);
  }
  assert.equal(galleryPageRequest({ pageSize: '61' }), null);
});

test('actual gallery HTTP route reads Google explicitly read-only and never dispatches/emits or exposes private fields', async () => {
  const filename = path.join(__dirname, '../routes.js'), module = { exports: {} }, nativeRequire = createRequire(filename);
  const googleCalls = [];
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(module,
    name => name === './services/googlePhotos.js' ? { getCachedMediaItems: options => {
      googleCalls.push(options); return [{ url: 'g', loved: true, googleBaseUrl: 'secret' }];
    } } : name === './services/weather.js' ? {} : nativeRequire(name));
  const app = require('express')(), state = { currentCategory: 'Other', photosList: [{url:'current',title:'Current',privateNote:'private'}], excludedKeywords: [] };
  const collections = { A: [{ url: 'a', title: 'Café', loved: true, rating: 1, comment: 'private', source: 'fixture_provider', isBroken: true }] };
  module.exports({ app, state, collections, getWeatherData: () => null, setWeatherData: () => assert.fail(),
    io: { emit: () => assert.fail('emit') }, port: 0, dispatchCommand: () => assert.fail('dispatch') });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const before = JSON.stringify({ state, collections });
    const response = await fetch(origin + '/api/admin/permanent-gallery?page=1&pageSize=24&category=Other');
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json(); assert.equal(body.total, 2);
    assert.ok(!JSON.stringify(body).includes('secret')); assert.ok(!JSON.stringify(body).includes('private'));
    assert.deepEqual(googleCalls, [{ readOnly: true, includeUnavailable: true, preserveMembership: true }]);
    const slideshow = await fetch(origin + '/api/admin/permanent-gallery?scope=slideshow');
    const current = await slideshow.json();
    assert.equal(slideshow.status,200);assert.equal(current.total,1);assert.equal(current.photos[0].url,'current');
    assert(!JSON.stringify(current).includes('private'));
    const scoped = await fetch(origin + '/api/admin/permanent-gallery?scope=local%3AA&q=a&sort=title-desc');
    assert.equal(scoped.status,200);assert.equal((await scoped.json()).matching,1);
    const accentResponse = await fetch(origin + '/api/admin/permanent-gallery?scope=local%3AA&q=cafe');
    assert.equal(accentResponse.status, 200);
    const accentBody = await accentResponse.json();
    assert.equal(accentBody.matching, 1);
    assert.equal(accentBody.photos[0].title, 'Café');
    assert(!JSON.stringify(accentBody).includes('private'));
    const sourceResponse = await fetch(origin + '/api/admin/permanent-gallery?scope=local%3AA&q=fixture_provider');
    assert.equal(sourceResponse.status,200);
    const sourceBody = await sourceResponse.json();
    assert.equal(sourceBody.matching,1);
    assert.equal(sourceBody.photos[0].url,'a');
    assert.equal(Object.hasOwn(sourceBody.photos[0],'source'),false);
    assert(!JSON.stringify(sourceBody).includes('private'));
    const filterResponse = await fetch(origin + '/api/admin/permanent-gallery?scope=local%3AA&score=1&membership=true&exclusion=broken&sort=score-desc');
    const filtered = await filterResponse.json(); assert.equal(filterResponse.status,200);
    assert.equal(filtered.total,1);assert.equal(filtered.matching,1);assert.equal(filtered.photos[0].savedScore,1);
    assert(!JSON.stringify(filtered).includes('private'));
    for(const query of ['score=0','score=01','score=1.5','membership=yes','exclusion=orientation','score=1&score=2','orientation=sideways','orientation=portrait&orientation=landscape']){
      assert.equal((await fetch(origin + '/api/admin/permanent-gallery?'+query)).status,400);
    }
    assert.equal(JSON.stringify({ state, collections }), before);
    delete collections.A;
    const removed = await fetch(origin + '/api/admin/permanent-gallery?scope=local%3AA');
    assert.equal((await removed.json()).status,'unavailable');
    const invalid = await fetch(origin + '/api/admin/permanent-gallery?pageSize=2000'); assert.equal(invalid.status, 400);
    assert.equal(googleCalls.length, 7); assert.deepEqual(state, JSON.parse(before).state);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('client read plan uses body-only private search and validates bounded response shape', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../client/src/state/permanentGallery.js'), 'utf8');
  const { permanentGalleryRequest, readPermanentGallery } = await import('data:text/javascript,' + encodeURIComponent(source));
  assert.deepEqual(permanentGalleryRequest(2), { path: '/api/admin/permanent-gallery?page=2&pageSize=24', options: { method: 'GET', cache: 'no-store' } });
  const crawlRequest=permanentGalleryRequest(2,{q:'private crawl phrase',privateCrawlSearch:true});
  assert.equal(crawlRequest.options.method,'POST');assert(!crawlRequest.path.includes('private'));
  assert.equal(JSON.parse(crawlRequest.options.body).privateCrawlSearch,true);
  const privateRequest=permanentGalleryRequest(2,{q:'private phrase',privateCommentSearch:true});
  assert.equal(privateRequest.path,'/api/admin/permanent-gallery');assert.equal(privateRequest.options.method,'POST');
  assert(!privateRequest.path.includes('private'));assert.equal(JSON.parse(privateRequest.options.body).q,'private phrase');
  const empty = { page: 1, pageSize: 24, pages: 1, total: 0, photos: [] };
  assert.deepEqual(readPermanentGallery(empty), empty);
  assert.equal(readPermanentGallery({...empty,manualFeedInventoryUnavailable:true}).manualFeedInventoryUnavailable,true);
  for (const patch of [{ page: 0 }, { total: -1 }, { pages: 2 }, { pageSize: 100 }, { total: 1 }, { photos: [null] }, {manualFeedInventoryUnavailable:'yes'}]) {
    assert.throws(() => readPermanentGallery({ ...empty, ...patch }), /Invalid permanent/);
  }
});


test('saved attribution is optional read-only text, never private comments or fabricated provenance', async () => {
  const collections={A:[{url:'artist',loved:true,author:'  Artist name  ',comment:'private'},
    {url:'unknown',loved:true,author:7},{url:'blank',loved:true,author:'  '}]};
  const before=JSON.stringify(collections);
  const result=projectPermanentGallery({collections,page:1,pageSize:24});
  assert.deepEqual(result.photos.map(p=>p.author),['Artist name',null,null]);
  assert(!JSON.stringify(result).includes('private'));assert.equal(JSON.stringify(collections),before);
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readPermanentGallery}=await import('data:text/javascript,'+encodeURIComponent(source));
  assert.equal(readPermanentGallery(result),result);
  assert.throws(()=>readPermanentGallery({...result,photos:result.photos.map((p,i)=>i? p:{...p,author:9})}),/Invalid permanent/);
  assert.equal(readPermanentGallery({...result,photos:result.photos.map(({author,...p})=>p)}).photos.length,3);
  assert.throws(()=>readPermanentGallery({...result,photos:result.photos.map((p,i)=>i?p:{...p,addedAt:{}})}),/Invalid permanent/);
  assert.throws(()=>readPermanentGallery({...result,photos:result.photos.map((p,i)=>i?p:{...p,orientation:'sideways'})}),/Invalid permanent/);
});


test('combined saved Gallery keeps source-qualified selections and honest first-URL observations', async () => {
  const collections = {
    A: [{url:'local',title:'Local Snow',rating:7,loved:false,comment:'PRIVATE_LOCAL'},
      {url:'shared',title:'First owner',rating:3,loved:false}],
    'Google Photos': [{url:'named-pool',title:'Local named pool',rating:null}],
    Broken: null
  };
  const googlePhotos = [
    {url:'google',title:'Google Snow',rating:8,source:'google_photos',googleBaseUrl:'PRIVATE_GOOGLE'},
    {url:'shared',title:'Later Google owner',rating:10}
  ];
  const input={collections,googlePhotos,scope:'all-saved',page:1,pageSize:24};
  const before=structuredClone(input), result=projectPermanentGallery(input);
  assert.equal(result.status,'available');
  assert.equal(result.total,4);
  assert.deepEqual(result.photos.map(({url,sourceScopeId})=>[url,sourceScopeId]),[
    ['local','local:A'],['shared','local:A'],['named-pool','local:Google Photos'],['google','google-cache']
  ]);
  assert.equal(result.photos.find(photo=>photo.url==='shared').savedScore,3);
  assert.deepEqual(projectPermanentGallery({...input,q:'snow'}).photos.map(photo=>photo.url),['local','google']);
  assert.deepEqual(projectPermanentGallery({...input,score:'8'}).photos.map(photo=>photo.url),['google']);
  assert.deepEqual(projectPermanentGallery({...input,pageSize:2,page:2}).photos.map(photo=>photo.url),['named-pool','google']);
  assert.equal(projectPermanentGallery({...input,googlePhotos:[]}).total,3);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  assert.deepEqual(input,before);

  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readPermanentGallery,readGalleryQuery,readGallerySelectionPreview,emptyGallerySelection,updateGallerySelection}=
    await import('data:text/javascript,'+encodeURIComponent(source));
  const request={...galleryPageRequest({scope:'all-saved'}),page:1};
  assert.equal(readGalleryQuery(readPermanentGallery(result),request),result);
  const preview={...result,capability:'bounded-gallery-observation-v1',pageSize:200};
  assert.equal(readGallerySelectionPreview(preview,{scope:'all-saved'}),preview);
  const selected=updateGallerySelection(emptyGallerySelection(),{
    type:'add',photos:[result.photos[0],result.photos[3]],scope:'All saved sources',scopeId:'all-saved'
  });
  assert.deepEqual(selected.items.map(({observedScopeId,observedViewScopeId})=>[observedScopeId,observedViewScopeId]),[
    ['local:A','all-saved'],['google-cache','all-saved']
  ]);
  const invalid={...result.photos[0],sourceScopeId:'local:Different'};
  assert.throws(()=>readGalleryQuery({...result,photos:[invalid,...result.photos.slice(1)]},request),/source/i);
  assert.throws(()=>readGallerySelectionPreview({...preview,photos:[invalid,...result.photos.slice(1)]},{scope:'all-saved'}),/unavailable/i);
  const unchanged=updateGallerySelection(selected,{type:'add',photos:[invalid],scope:'All',scopeId:'all-saved'});
  assert.deepEqual(unchanged.items,selected.items);
});

test('scope catalogue separates collisions, empty, malformed, deleted and unknown cache without inference', () => {
  const collections = JSON.parse('{"Google Photos":[{"url":"local","title":"Local","loved":false}],"permanent":[],"__proto__":[],"Bad":null}');
  const base = {collections, googlePhotos:[{url:'cached',title:'Cache'}],page:1,pageSize:24};
  const local = projectPermanentGallery({...base,scope:'local:Google Photos'});
  assert.deepEqual(local.photos.map(p=>p.url),['local']);
  assert.deepEqual(projectPermanentGallery({...base,scope:'google-cache'}).photos.map(p=>p.url),['cached']);
  assert.equal(projectPermanentGallery({...base,scope:'local:permanent'}).total,0);
  assert.equal(projectPermanentGallery({...base,scope:'local:__proto__'}).status,'available');
  for (const scope of ['local:Bad','local:deleted','local:toString','provider:google','renamed'])
    assert.equal(projectPermanentGallery({...base,scope}).status,'unavailable');
  assert.equal(projectPermanentGallery({...base,googlePhotos:[],scope:'google-cache'}).status,'unknown');
  assert.equal(projectPermanentGallery({...base,scope:'permanent'}).total,0);
});

test('query is bounded literal normalized AND text, never comments or invented metadata', () => {
  for(const q of [[],{},null,'x'.repeat(201),Array(14).fill('x').join(' ')])
    assert.equal(galleryPageRequest({q}),null);
  for(const sort of ['rating','date',[],null]) assert.equal(galleryPageRequest({sort}),null);
  assert.equal(galleryPageRequest({q:' ＡＲＴ  Snow '}).q,'art snow');
  const collections={A:[{url:'one',title:'Snow Art',author:'Someone',comment:'hidden',rating:10},
    {url:'two',title:'[literal].*',privateComment:'hidden',description:'hidden'},
    {url:'three'}]};
  const base={collections,page:1,pageSize:24,scope:'local:A'};
  assert.equal(projectPermanentGallery({...base,q:'ART snow'}).matching,1);
  assert.equal(projectPermanentGallery({...base,q:'[literal].*'}).matching,1);
  for(const q of ['hidden','10','Untitled']) assert.equal(projectPermanentGallery({...base,q}).matching,0);
  assert.equal(projectPermanentGallery({...base,q:'someone A'}).matching,1);
});

test('gallery searches only the selected observation recorded source before paging', () => {
  const rows = Array.from({length: 27}, (_, i) => ({url: 'row-' + i, title: 'Image', source: i < 25 ? 'unsplash' : null}));
  rows.push({url:'https://reddit.example.test/not-proof', title:'Unknown', source: 42, comment:'PRIVATE_SENTINEL'});
  rows.push({url:'malformed', source:{provider:'leak-object'}, description:'PRIVATE_SENTINEL'});
  const collections = { A: rows, B: [{url:'row-0', title:'Second owner', source:'reddit'}] };
  const before = structuredClone(collections);
  const base = {collections, page:1, pageSize:24, scope:'local:A'};
  const first = projectPermanentGallery({...base, q:'ＵＮＳＰＬＡＳＨ'});
  assert.equal(first.total,29);
  assert.equal(first.matching,25);
  assert.equal(first.photos.length,24);
  const last = projectPermanentGallery({...base, q:'unsplash',page:2});
  assert.equal(last.photos.length,1);
  assert.equal(last.photos[0].url,'row-24');
  for(const q of ['reddit','PRIVATE_SENTINEL','leak-object']) assert.equal(projectPermanentGallery({...base,q}).matching,0);
  assert(!JSON.stringify(first.photos).includes('source'));
  assert(!JSON.stringify(first).includes('PRIVATE_SENTINEL'));
  const aggregate = projectPermanentGallery({...base,scope:'permanent',collections:{
    A:[{url:'same',loved:true,source:'unsplash'}], B:[{url:'same',loved:true,source:'reddit'}]
  },q:'reddit'});
  assert.equal(aggregate.matching,0,'later duplicate cannot contribute source');
  assert.deepEqual(collections,before);
});

test('sort/filter precede paging at1500/10000, deterministic missing-last ties and nonmutation', () => {
  for (const count of [1500,10000]) {
    const rows=Array.from({length:count},(_,i)=>({url:String(i).padStart(5,'0'),title:'Image '+String(count-i).padStart(5,'0'),author:i%2?'Artist':null,comment:'not exported'}));
    rows.push({url:'missing'},{url:'tie-b',title:'Same'},{url:'tie-a',title:'Same'});
    const collections={Pool:rows}, before=JSON.stringify(collections),base={collections,scope:'local:Pool',page:1,pageSize:24};
    const start=performance.now();
    const sorted=projectPermanentGallery({...base,sort:'title'});
    assert.equal(sorted.photos[0].url,String(count-1).padStart(5,'0'));
    const query=projectPermanentGallery({...base,q:'Image 00001'});
    assert.equal(query.total,count+3);assert.equal(query.matching,1);assert.equal(query.photos[0].url,sorted.photos[0].url);
    for(const sort of ['title','title-desc','author','author-desc','pool','pool-desc']){
      const all=projectPermanentGallery({...base,sort,page:9999});
      assert(all.photos.length<=24);assert.equal(all.pages,Math.ceil((count+3)/24));
    }
    const ties=projectPermanentGallery({...base,q:'same',sort:'title-desc'});
    assert.deepEqual(ties.photos.map(p=>p.url),['tie-a','tie-b']);
    const missing=projectPermanentGallery({...base,sort:'title-desc',page:9999});
    assert.equal(missing.photos.at(-1).url,'missing');
    assert.equal(JSON.stringify(collections),before);
    assert(!JSON.stringify(sorted).includes('not exported'));
    assert(performance.now()-start<5000,'bounded representative projection smoke budget, not host benchmark');
  }
});


test('saved-score and strict membership classify immutable malformed/legacy metadata without coercion', () => {
  const scores=[undefined,null,0,'1','10',false,{},[],NaN,Infinity,1.5,-1,11,1,2,10];
  const memberships=[undefined,null,0,'true','false',1,{},[],true,false];
  const photos=scores.map((rating,i)=>Object.freeze({url:'s'+i,rating,loved:memberships[i%memberships.length],comment:'PRIVATE'}));
  const collections=Object.freeze({Pool:Object.freeze(photos)});
  const base={collections,scope:'local:Pool',page:1,pageSize:60};
  const all=projectPermanentGallery(base);
  assert.deepEqual(all.photos.map(p=>p.scoreState),scores.map(v=>v==null?'unrated':typeof v==='number'&&Number.isInteger(v)&&v>=1&&v<=10?'scored':'unknown'));
  assert.deepEqual(all.photos.map(p=>p.membership),photos.map(p=>p.loved===true?'true':p.loved===false?'false':'unknown'));
  for(const score of ['scored','unrated','unknown','1','2','10']){
    const result=projectPermanentGallery({...base,score});
    assert.equal(result.total,scores.length);
    assert(result.photos.every(p=>p.scoreState===score||String(p.savedScore)===score));
  }
  for(const membership of ['true','false','unknown'])
    assert(projectPermanentGallery({...base,membership}).photos.every(p=>p.membership===membership));
  assert(!JSON.stringify(all).includes('PRIVATE'));
  assert(!JSON.stringify(all).includes('"rating"'));
  for(const [key,values] of Object.entries({score:[null,0,[],{},'01','1.0','11','NaN'],membership:[null,true,[],'yes'],exclusion:[null,{},[],'all-eligible']}))
    for(const value of values)assert.equal(galleryPageRequest({[key]:value}),null,key+String(value));
});

test('known exclusions and all filters AND with query before paging; first URL occurrence wins', () => {
  const photos=Object.freeze(Array.from({length:130},(_,i)=>Object.freeze({url:'u'+String(i).padStart(3,'0'),
    title:i%2?'Keep':'Other',rating:i%3===0?1:4,loved:i%2===1,isBroken:i%5===0})));
  const base={collections:Object.freeze({Pool:photos,Duplicate:Object.freeze([{url:'u001',rating:10,loved:false,title:'Not owner'}])}),
    scope:'local:Pool',excludedKeywords:['Keep'],page:1,pageSize:24};
  const match=projectPermanentGallery({...base,q:'Keep',score:'4',membership:'true',exclusion:'keyword',page:2});
  const expected=photos.filter(p=>p.title==='Keep'&&p.rating===4&&p.loved===true);
  assert.equal(match.total,130);assert.equal(match.matching,expected.length);
  assert.deepEqual(match.photos.map(p=>p.url),expected.slice(24,48).map(p=>p.url));
  for(const exclusion of ['any','none','banned','broken','keyword']){
    const result=projectPermanentGallery({...base,exclusion,pageSize:60});
    const label={banned:'Banned rating',broken:'Marked broken',keyword:'Excluded keyword'}[exclusion];
    assert(result.photos.every(p=>exclusion==='any'?p.exclusions.length>0:exclusion==='none'?p.exclusions.length===0:p.exclusions.includes(label)));
  }
  const first=projectPermanentGallery({...base,scope:'permanent',q:'u001',score:'10'});
  assert.equal(first.matching,0,'URL is not a text query or alternative duplicate metadata');
  const aggregate=projectPermanentGallery({...base,scope:'permanent',score:'10'});assert.equal(aggregate.matching,0);
  assert.equal(projectPermanentGallery({...base,scope:'local:absent',score:'4'}).status,'unavailable');
  assert.equal(projectPermanentGallery({...base,scope:'google-cache',googlePhotos:[],score:'unknown'}).status,'unknown');
});

test('numeric score sort missing-last both directions, deterministic ties and query/reset plans', async () => {
  const rows=[{url:'b',rating:4},{url:'a',rating:4},{url:'null',rating:null},{url:'bad',rating:'10'},{url:'high',rating:10},{url:'low',rating:1}];
  const base={collections:{Pool:rows},scope:'local:Pool',page:1,pageSize:24};
  assert.deepEqual(projectPermanentGallery({...base,sort:'score'}).photos.map(p=>p.url),['low','a','b','high','bad','null']);
  assert.deepEqual(projectPermanentGallery({...base,sort:'score-desc'}).photos.map(p=>p.url),['high','a','b','low','bad','null']);
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {permanentGalleryRequest,readPermanentGallery}=await import('data:text/javascript,'+encodeURIComponent(source));
  const plan=permanentGalleryRequest(2,{scope:'local:Pool',score:'unrated',membership:'unknown',exclusion:'none',sort:'score-desc'});
  assert(plan.path.includes('score=unrated&membership=unknown&exclusion=none'));assert.equal(plan.options.method,'GET');
  const page=projectPermanentGallery(base);assert.equal(readPermanentGallery(page),page);
  for(const patch of [{savedScore:0},{savedScore:'4'},{membership:true},{scoreState:'human'}]){
    assert.throws(()=>readPermanentGallery({...page,photos:page.photos.map((p,i)=>i?p:{...p,...patch})}),/Invalid permanent/);
  }
});


test('temporary selection is immutable exact-URL first-observation dedupe with owned metadata only', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {emptyGallerySelection,updateGallerySelection}=await import('data:text/javascript,'+encodeURIComponent(source));
  const photo=(url,title='Original')=>({url,title,pool:'Pool',author:'Artist',savedScore:4,scoreState:'scored',membership:'true',exclusions:['Marked broken'],comment:'PRIVATE',googleId:'same-id'});
  const original=photo('https://fixture.test/A?x=1&y=2');
  Object.freeze(original.exclusions);Object.freeze(original);
  const initial=Object.freeze({items:Object.freeze([]),notice:''}),input=Object.freeze([original,Object.freeze({...original,title:'Duplicate'})]);
  const first=updateGallerySelection(initial,{type:'add',photos:input,scope:'Old scope'});
  assert.equal(first.items.length,1);assert.equal(first.items[0].title,'Original');assert.equal(first.items[0].observedScope,'Old scope');
  assert.notEqual(first.items[0],original);assert.notEqual(first.items[0].exclusions,original.exclusions);
  assert(!JSON.stringify(first).includes('PRIVATE'));assert(!JSON.stringify(first).includes('same-id'));
  const observed=Object.freeze({...first,items:Object.freeze(first.items.map(Object.freeze))});
  const variants=[photo(original.url,'New label'),photo('https://fixture.test/A?y=2&x=1'),photo('https://fixture.test/a?x=1&y=2'),photo('https://fixture.test/changed-url')];
  const next=updateGallerySelection(observed,{type:'add',photos:Object.freeze(variants),scope:'Renamed scope'});
  assert.equal(next.items.length,4);assert.equal(next.items[0],first.items[0]);
  assert.equal(next.items[0].title,'Original');assert.equal(next.items[0].observedScope,'Old scope');
  assert.deepEqual(next.items.map(p=>p.url),[original.url,...variants.slice(1).map(p=>p.url)]);
  const removed=updateGallerySelection(next,{type:'remove',url:original.url});assert.equal(removed.items.length,3);
  assert.equal(updateGallerySelection(removed,{type:'clear'}).items.length,0);
  assert.deepEqual(initial,emptyGallerySelection());assert.equal(observed.items.length,1);
  const invalid=updateGallerySelection(initial,{type:'add',photos:[original,null],scope:'Pool'});
  assert.equal(invalid.items,initial.items);assert.match(invalid.notice,/invalid/);
});

test('selection200 cap is all-or-nothing for a page and duplicates at limit never replace observations', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {emptyGallerySelection,updateGallerySelection,GALLERY_SELECTION_LIMIT}=await import('data:text/javascript,'+encodeURIComponent(source));
  const photo=i=>({url:'u'+i,title:'Observed '+i,pool:'Pool',exclusions:[]});
  let state=emptyGallerySelection();
  state=updateGallerySelection(state,{type:'add',photos:Array.from({length:199},(_,i)=>photo(i)),scope:'First scope'});
  const before=JSON.stringify(state);
  const rejected=updateGallerySelection(state,{type:'add',photos:[photo(199),photo(200)],scope:'Second'});
  assert.equal(rejected.items,state.items);assert.match(rejected.notice,/limit 200.*unchanged/);
  assert.equal(JSON.stringify(state),before);
  const full=updateGallerySelection(state,{type:'add',photos:[photo(198),photo(199)],scope:'Second'});
  assert.equal(full.items.length,GALLERY_SELECTION_LIMIT);assert.equal(full.items.at(-1).observedScope,'Second');
  const duplicate=updateGallerySelection(full,{type:'add',photos:[{...photo(0),title:'Replacement'}],scope:'Third'});
  assert.equal(duplicate.items,full.items);assert.equal(duplicate.items[0].title,'Observed 0');
  const blocked=updateGallerySelection(full,{type:'add',photos:[photo(201)],scope:'Third'});
  assert.equal(blocked.items,full.items);
  const room=updateGallerySelection(full,{type:'remove',url:'u0'});
  const readd=updateGallerySelection(room,{type:'add',photos:[{...photo(0),title:'New observation'}],scope:'Third'});
  assert.equal(readd.items.at(-1).title,'New observation');assert.equal(readd.items.length,200);
});

test('curation pure readiness classifies malformed legacy fields, duplicates, missing owners and bounded observations without mutation',()=>{
  const {projectPhotoCuration,curationPatchRequest,decidePhotoCuration,patchCuratedRows}=require('./photoCuration.js');
  const values=[undefined,null,0,'5',false,{},1,10];
  const collections={A:values.map(rating=>({url:'same',rating,loved:rating===1?true:rating===10?false:undefined,comment:'PRIVATE'}))};
  const before=JSON.stringify(collections), current=projectPhotoCuration({url:'same',collections,persisted:collections});
  assert.equal(current.count,8);assert.equal(current.editable,true);
  assert.deepEqual(current.occurrences.map(r=>r.scoreState),['unrated','unrated','unknown','unknown','unknown','unknown','scored','scored']);
  assert(!JSON.stringify(current).includes('PRIVATE'));
  const payload=curationPatchRequest({url:'same',capability:'curated-fields-v1',expected:current.expected,patch:{loved:true}});
  assert.equal(decidePhotoCuration(current,collections,payload),'write');
  const changed=patchCuratedRows(collections,'same',payload.patch), latest=projectPhotoCuration({url:'same',collections:changed,persisted:changed});
  assert.equal(decidePhotoCuration(latest,changed,payload),'confirmed');
  const oneMatch={A:collections.A.map((row,i)=>({...row,loved:i===0}))};
  const oneMatchView=projectPhotoCuration({url:'same',collections:oneMatch,persisted:oneMatch});
  assert.equal(decidePhotoCuration(oneMatchView,oneMatch,payload),'conflict','all duplicate rows must match');
  const multiPatch={...payload,patch:{loved:true,rating:7}};
  assert.equal(decidePhotoCuration(latest,changed,multiPatch),'conflict','every field in a retry patch must match');
  const multiSaved=patchCuratedRows(collections,'same',multiPatch.patch);
  const multiLatest=projectPhotoCuration({url:'same',collections:multiSaved,persisted:multiSaved});
  assert.equal(decidePhotoCuration(multiLatest,multiSaved,multiPatch),'confirmed','all fields on every duplicate confirm an identical retry');
  assert.equal(decidePhotoCuration({...multiLatest,editable:false},multiSaved,{...multiPatch,expected:multiLatest.expected}),'conflict','non-editable wins even at matching revision');
  assert.equal(decidePhotoCuration(latest,changed,{...payload,patch:{rating:2}}),'conflict');
  const moved={B:changed.A};const movedView=projectPhotoCuration({url:'same',collections:moved,persisted:moved});
  assert.equal(decidePhotoCuration(movedView,moved,payload),'conflict');
  assert.equal(decidePhotoCuration({...latest,editable:false},changed,payload),'conflict','non-editable wins over identical persisted values');
  assert.equal(decidePhotoCuration({...latest,expected:{...latest.expected,owners:payload.expected.owners,revision:payload.expected.revision}},changed,{...payload,patch:{rating:2}}),'write','matching revision wins without requiring persisted patch match');
  assert.equal(decidePhotoCuration(movedView,moved,{...payload,expected:{...payload.expected,revision:movedView.expected.revision}}),'conflict','changed owners win over matching revision');
  const other={A:collections.A.map(row=>({...row,url:'different'}))};
  assert.notDeepEqual(projectPhotoCuration({url:'different',collections:other,persisted:other}).expected,current.expected,'observations bind exact URL');
  assert.equal(JSON.stringify(collections),before);
  const huge={A:Array.from({length:10000},()=>({url:'same',rating:5,loved:true}))};
  const bounded=projectPhotoCuration({url:'same',collections:huge,persisted:huge});assert.equal(bounded.count,10000);assert.equal(bounded.occurrences.length,20);
  assert.equal(projectPhotoCuration({url:'same',collections,persisted:collections,googleProxy:true}).editable,false);
});

test('curation shows observed pool positions without granting occurrence-specific writes',async()=>{
  const {projectPhotoCuration:project,curationPatchRequest,decidePhotoCuration}=require('./photoCuration.js');
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readCurationResult:read}=await import('data:text/javascript,'+encodeURIComponent(source));
  const collections={B:[{url:'same',rating:8}],A:[{url:'other'},{url:'same',rating:2},{url:'same',rating:6}]};
  const before=JSON.stringify(collections), result=project({url:'same',collections,persisted:collections});
  assert.deepEqual(read(result,'same').occurrences.map(({pool,position,savedScore})=>[pool,position,savedScore]),[['A',2,2],['A',3,6],['B',1,8]]);
  const reordered={...collections,A:[collections.A[1],collections.A[0],collections.A[2]]};
  const moved=project({url:'same',collections:reordered,persisted:reordered});
  assert.deepEqual(moved.occurrences.map(row=>row.position),[1,3,1]);
  assert.notEqual(moved.expected.owners,result.expected.owners);
  const payload={url:'same',capability:result.capability,expected:result.expected,patch:{rating:4}};
  assert.equal(curationPatchRequest({...payload,position:2}),null);
  assert.equal(decidePhotoCuration(moved,reordered,payload),'conflict');
  for(const position of [0,-1,1.5,'2',null,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>read({...result,occurrences:result.occurrences.map((row,i)=>i?row:{...row,position})},'same'));
  const legacy={...result,occurrences:result.occurrences.map(({position,...row})=>row)};
  assert.equal(read(legacy,'same').occurrences[0].position,undefined);
  assert.equal(JSON.stringify(collections),before);
});

test('curation session transitions are immutable, bounded, URL/request isolated and explicitly reconcile conflicts',async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {updateCurationEntries:step,readCurationResult:read,canRetainCuration,curationSavedValue}=await import('data:text/javascript,'+encodeURIComponent(source));
  const {projectPhotoCuration}=require('./photoCuration.js');
  const collections={A:[{url:'a',rating:null,loved:true}]};
  const result=read(projectPhotoCuration({url:'a',collections,persisted:collections}),'a');
  assert.throws(()=>read({...result,url:'other'},'a'));assert.throws(()=>read({...result,capability:'old'},'a'));
  const request=Symbol(),saveRequest=Symbol();let state=step(Object.freeze([]),{url:'a',type:'read',request});
  state=step(state,{url:'a',type:'loaded',request,result});assert.equal(curationSavedValue(result,'rating'),'null');
  const original=JSON.stringify(state);Object.freeze(state[0].draft);Object.freeze(state[0]);Object.freeze(state);
  let draft=step(state,{url:'a',type:'edit',field:'rating',value:'8'});assert.equal(draft[0].draft.rating,8);assert.equal(JSON.stringify(state),original);
  assert.equal(step(draft,{url:'a',type:'loaded',request:Symbol(),result}),draft);
  draft=step(draft,{url:'a',type:'saving',request:saveRequest});
  assert.equal(step(draft,{url:'other',type:'saved',request:saveRequest,result}),draft);
  assert.equal(step(draft,{url:'a',type:'saved',request:Symbol(),result}),draft);
  draft=step(draft,{url:'a',type:'conflict',request:saveRequest,result});assert.equal(draft[0].draft.rating,8);
  assert.equal(draft[0].uncertain,false,'an initial conflict did not claim a prior uncertain save');
  let uncertain=step(state,{url:'a',type:'edit',field:'rating',value:'8'});
  uncertain=step(uncertain,{url:'a',type:'saving',request:saveRequest});
  uncertain=step(uncertain,{url:'a',type:'save-error',request:saveRequest,error:'acknowledgement lost'});
  const retry=Symbol();uncertain=step(uncertain,{url:'a',type:'saving',request:retry});
  uncertain=step(uncertain,{url:'a',type:'conflict',request:retry,result});
  assert.equal(uncertain[0].uncertain,true,'a retry conflict cannot erase the earlier unconfirmed save');
  assert.equal(uncertain[0].draft.rating,8);assert.equal(uncertain[0].latest,result);
  assert.match(uncertain[0].error,/Earlier save remains unconfirmed/);
  draft=step(draft,{url:'a',type:'reconcile',keep:true});assert.equal(draft[0].draft.rating,8);assert.equal(draft[0].latest,undefined);
  draft=step(draft,{url:'a',type:'cancel'});assert.deepEqual(draft[0].draft,{});
  for(let i=0;i<16;i++){
    const url='u'+i,r=Symbol();draft=step(draft,{url,type:'read',request:r});
    draft=step(draft,{url,type:'loaded',request:r,result:{...result,url}});
    draft=step(draft,{url,type:'edit',field:'rating',value:'5'});
  }
  assert.equal(draft.length,16);assert.equal(canRetainCuration(draft,'extra'),false);
  assert.equal(step(draft,{url:'extra',type:'read',request:Symbol()}),draft);
});


test('Direct curation legacy entry is an explicit known external-only classification, never local/conflict fallback',async()=>{
  const {projectPhotoCuration:project}=require('./photoCuration.js');
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readCurationResult:read}=await import('data:text/javascript,'+encodeURIComponent(source));
  const local={A:[{url:'same',rating:4,loved:true}]},external={Google:[{url:'same',rating:7,loved:false}]};
  const rows=[
    [{collections:local,persisted:local},true,false],
    [{collections:local,persisted:local,externalCollections:external},false,false],
    [{collections:local,persisted:{},externalCollections:external},false,false],
    [{collections:{},persisted:local,externalCollections:external},false,false],
    [{collections:local,persisted:{A:[{url:'same',rating:5}]}},false,false],
    [{collections:{},persisted:{}},false,false],
    [{collections:{},persisted:{},googleProxy:true},false,false],
    [{collections:{},persisted:{},externalCollections:external},false,true],
    [{collections:{},persisted:{},externalCollections:external,googleProxy:true},false,true]
  ];
  for(const [context,editable,legacyEditable]of rows){
    const before=JSON.stringify(context),value=project({url:'same',...context});
    assert.equal(value.editable,editable);assert.equal(value.legacyEditable,legacyEditable);
    assert.equal(read(value,'same').legacyEditable,legacyEditable);assert.equal(JSON.stringify(context),before);
  }
  const current=project({url:'same',collections:local,persisted:local});
  assert.equal(read({...current,legacyEditable:undefined},'same').legacyEditable,false,'old server cannot enable legacy');
  assert.throws(()=>read({...current,legacyEditable:true},'same'));
  assert.throws(()=>read({...current,legacyEditable:'true'},'same'));
  assert.throws(()=>read({...current,editable:false,legacyEditable:true},'same'),'local saved rows cannot enable legacy');
});


test('deferred curation invalidation settles once before confirmation and preserves uncertain original requests',async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {updateCurationEntries:step,findCurationEntry:find}=await import('data:text/javascript,'+encodeURIComponent(source));
  const {projectPhotoCuration:project}=require('./photoCuration.js');
  const observation=rating=>project({url:'a',collections:{A:[{url:'a',rating,loved:true}]},persisted:{A:[{url:'a',rating,loved:true}]}});
  const original=observation(10),ack=observation(8),newer=observation(9),read=Symbol(),save=Symbol();
  let state=step([],{url:'a',type:'read',request:read});
  state=step(state,{url:'a',type:'loaded',request:read,result:original});
  state=step(state,{url:'a',type:'edit',field:'rating',value:'8'});
  state=step(state,{url:'a',type:'saving',request:save});const saving=state;
  const deferred=step(state,{url:'a',type:'invalidate'});assert.equal(find(saving,'a').refreshPending,undefined);
  assert.equal(find(deferred,'a').refreshPending,true);
  assert.equal(step(deferred,{url:'a',type:'saved',request:Symbol(),result:ack}),deferred);
  assert.equal(step(deferred,{url:'b',type:'saved',request:save,result:{...ack,url:'b'}}),deferred);
  let settled=step(deferred,{url:'a',type:'saved',request:save,result:ack});
  assert.equal(find(settled,'a').status,'loading');assert.equal(find(settled,'a').settlement,1);
  assert.equal(find(settled,'a').saved,original);assert.deepEqual(find(settled,'a').draft,{rating:8});
  assert.equal(step(settled,{url:'a',type:'saved',request:save,result:ack}),settled,'duplicate ack cannot start another epoch');
  assert.equal(step(settled,{url:'a',type:'edit',field:'rating',value:'7'}),settled);
  const refresh=Symbol();settled=step(settled,{url:'a',type:'read',request:refresh});
  const confirmed=step(settled,{url:'a',type:'loaded',request:refresh,result:ack});
  assert.equal(find(confirmed,'a').status,'ready');assert.deepEqual(find(confirmed,'a').draft,{});
  assert.equal(find(confirmed,'a').settlement,1);assert.equal(find(confirmed,'a').confirmation,undefined);
  const conflict=step(settled,{url:'a',type:'loaded',request:refresh,result:newer});
  assert.equal(find(conflict,'a').latest,newer);assert.deepEqual(find(conflict,'a').draft,{rating:8});
  const failedRead=step(settled,{url:'a',type:'read-error',request:refresh,error:'Offline'});
  assert.equal(find(failedRead,'a').status,'error');assert.equal(find(failedRead,'a').confirmation,ack);
  assert.equal(step(failedRead,{url:'a',type:'edit',field:'rating',value:'7'}),failedRead);
  let uncertain=step(deferred,{url:'a',type:'save-error',request:save,error:'Lost ack'});
  assert.equal(find(uncertain,'a').status,'loading');assert.equal(find(uncertain,'a').uncertain,true);
  uncertain=step(uncertain,{url:'a',type:'read',request:refresh});
  uncertain=step(uncertain,{url:'a',type:'loaded',request:refresh,result:newer});
  assert.equal(find(uncertain,'a').saved,original);assert.equal(find(uncertain,'a').error,'Lost ack');
  assert.deepEqual(find(uncertain,'a').draft,{rating:8});assert.equal(find(uncertain,'a').latest,newer);
  assert.equal(step(uncertain,{url:'a',type:'edit',field:'rating',value:'7'}),uncertain,'uncertain original draft stays locked until reconciliation');
  // UI fields are locked, while an explicit identical conditional retry remains possible.
  const retry=Symbol();const retried=step(uncertain,{url:'a',type:'saving',request:retry});
  assert.equal(find(retried,'a').status,'saving');assert.equal(find(retried,'a').saved.expected,original.expected);
  const retryDeferred=step(retried,{url:'a',type:'invalidate'});
  let retryAck=step(retryDeferred,{url:'a',type:'saved',request:retry,result:ack});
  assert.equal(find(retryAck,'a').latest,undefined,'successful retry cannot retain a stale conflict under a failed refresh');
  retryAck=step(retryAck,{url:'a',type:'read',request:refresh});
  const retryReadFailed=step(retryAck,{url:'a',type:'read-error',request:refresh,error:'Fresh read offline'});
  assert.equal(find(retryReadFailed,'a').status,'error');assert.equal(find(retryReadFailed,'a').confirmation,ack);
  assert.equal(find(retryReadFailed,'a').latest,undefined);
  const cancelled=step(uncertain,{url:'a',type:'cancel'});assert.equal(find(cancelled,'a').status,'loading');
  assert.equal(find(cancelled,'a').uncertain,false);assert.deepEqual(find(cancelled,'a').draft,{});
  const reconciled=step(uncertain,{url:'a',type:'reconcile',keep:true});
  assert.equal(find(reconciled,'a').saved,newer);assert.equal(find(reconciled,'a').uncertain,false);
  assert.deepEqual(find(reconciled,'a').draft,{rating:8});
});


test('curation user transitions require settled phases with no outstanding tokens; completions consume phase-bound tokens',async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {updateCurationEntries:step}=await import('data:text/javascript,'+encodeURIComponent(source));
  const {projectPhotoCuration:project}=require('./photoCuration.js');
  const observe=rating=>project({url:'a',collections:{A:[{url:'a',rating,loved:true}]},persisted:{A:[{url:'a',rating,loved:true}]}});
  const saved=observe(10),latest=observe(8),read=Symbol(),write=Symbol();
  const entry={url:'a',status:'ready',draft:{rating:8},saved,latest,uncertain:true,error:'Lost acknowledgement',expanded:true};
  for(const phase of ['loading','saving','error','ready'])for(const readActive of [false,true])for(const saveActive of [false,true]){
    const row=Object.freeze({...entry,status:phase,request:readActive?read:undefined,saveRequest:saveActive?write:undefined});
    const state=Object.freeze([row]),legal=phase==='ready'&&!readActive&&!saveActive;
    for(const keep of [false,true]){
      const next=step(state,{url:'a',type:'reconcile',keep});
      if(!legal)assert.equal(next,state,'reconciliation cannot escape '+phase+' / outstanding tokens');
      else {assert.equal(next[0].saved,latest);assert.equal(next[0].request,undefined);assert.equal(next[0].saveRequest,undefined);}
    }
    if(readActive||saveActive||phase==='loading'||phase==='saving'){
      assert.equal(step(state,{url:'a',type:'cancel'}),state,'cancel cannot escape busy state');
      assert.equal(step(state,{url:'a',type:'edit',field:'rating',value:'7'}),state);
      assert.equal(step(state,{url:'a',type:'saving',request:Symbol()}),state);
    }
  }
  const ready=[entry];
  assert.equal(step([{...entry,latest:{...latest,editable:false}}],{url:'a',type:'reconcile',keep:true})[0].saved,saved,'Keep requires editable latest');
  const use=step([{...entry,latest:{...latest,editable:false}}],{url:'a',type:'reconcile'});
  assert.equal(use[0].saved.editable,false);assert.deepEqual(use[0].draft,{});
  for(const editable of [undefined,0,'true','false']){
    const invalid=[{...entry,latest:{...latest,editable}}];
    assert.equal(step(invalid,{url:'a',type:'reconcile',keep:true}),invalid,'Keep needs strict editable true');
  }
  for(const field of ['confirmation','refreshPending']){
    const bad=[{...entry,[field]:field==='confirmation'?latest:true}];assert.equal(step(bad,{url:'a',type:'reconcile'}),bad);
  }
  const reading=step(ready,{url:'a',type:'read',request:read});
  const failed=step(reading,{url:'a',type:'read-error',request:read,error:'Offline'});
  assert.equal(failed[0].request,undefined,'failed read consumes request token');
  assert.equal(step(failed,{url:'a',type:'loaded',request:read,result:latest}),failed,'late success after failure cannot revive token');
  const retryRead=step(failed,{url:'a',type:'read',request:write});
  const loaded=step(retryRead,{url:'a',type:'loaded',request:write,result:latest});
  const reconciled=step(loaded,{url:'a',type:'reconcile',keep:true});
  assert.equal(step(reconciled,{url:'a',type:'saved',request:write,result:saved}),reconciled);
  assert.equal(step(reconciled,{url:'a',type:'loaded',request:read,result:saved}),reconciled);
  const fakeRead=[{...entry,request:read}],fakeSave=[{...entry,saveRequest:write}];
  assert.equal(step(fakeRead,{url:'a',type:'loaded',request:read,result:latest}),fakeRead,'completion needs loading phase');
  assert.equal(step(fakeSave,{url:'a',type:'saved',request:write,result:latest}),fakeSave,'completion needs saving phase');
  assert.equal(step(ready,{url:'a',type:'read'}),ready);
  const empty=Object.freeze([]);
  assert.equal(step(empty,{url:'a',type:'read'}),empty,'tokenless first read cannot create a stuck loading entry');
  assert.equal(step(empty,{url:'a',type:'saving',request:write}),empty);
  assert.equal(step(ready,{url:'a',type:'saving'}),ready);
  const saving=step(ready,{url:'a',type:'saving',request:write});
  assert.equal(step(saving,{url:'a',type:'read',request:read}),saving);
  const superseded=step(reading,{url:'a',type:'read',request:write});
  assert.equal(step(superseded,{url:'a',type:'loaded',request:read,result:latest}),superseded);
});


test('scope membership filters before URL dedupe and does not infer playback eligibility or provenance', () => {
  const collections = {
    A: [
      {url:'shared', loved:false, title:'Local observation', comment:'PRIVATE_SENTINEL'},
      {url:'shared', loved:true, title:'Permanent observation'},
      {url:'local-only', loved:false, title:'Unselected'}
    ],
    B: [
      {url:'shared', loved:true, title:'Different pool observation'},
      {url:'blocked', loved:true, rating:1, isBroken:true, title:'Excluded match'}
    ]
  };
  const googlePhotos = [{url:'shared', loved:true, title:'Cache observation'},
    {url:'google-only', loved:true, title:'Cached photo'}];
  const snapshot = JSON.stringify({collections, googlePhotos});
  const input = {collections, googlePhotos, page:1, pageSize:24};
  const local = projectPermanentGallery({...input, scope:'local:A'});
  const permanent = projectPermanentGallery({...input, scope:'permanent'});
  const cached = projectPermanentGallery({...input, scope:'google-cache'});
  assert.equal(local.total, 2);
  assert.equal(local.photos[0].title, 'Local observation');
  assert.equal(local.photos[0].membership, 'false');
  assert.equal(permanent.total, 3);
  assert.equal(permanent.photos[0].title, 'Permanent observation');
  assert.equal(permanent.photos[0].pool, 'A');
  assert.deepEqual(permanent.photos.find(photo => photo.url === 'blocked').exclusions,
    ['Banned rating', 'Marked broken']);
  assert.equal(projectPermanentGallery({...input, scope:'permanent', q:'excluded'}).matching, 1);
  assert.equal(projectPermanentGallery({...input, scope:'permanent', exclusion:'none'}).matching, 2);
  assert.equal(cached.total, 2);
  assert.equal(cached.photos[0].title, 'Cache observation');
  assert.equal(projectPermanentGallery({...input, googlePhotos:[], scope:'google-cache'}).status, 'unknown');
  // Serialization retains all occurrences even though the gallery projects URL-deduplicated views.
  const saved = require('../config/collectionsCodec.js').buildPersistedSnapshot(collections, {}, 0);
  assert.deepEqual(saved.feeds.A.map(photo => photo.url), ['shared', 'shared', 'local-only']);
  assert.deepEqual(saved.feeds.B.map(photo => photo.url), ['shared', 'blocked']);
  assert.equal(saved.feeds.A[0].title, 'Local observation');
  assert.equal(JSON.stringify({collections, googlePhotos}), snapshot);
  assert(!JSON.stringify({local, permanent, cached}).includes('PRIVATE_SENTINEL'));
});


test('startup leaves existing duplicate memberships byte-for-byte intact on disk', () => {
  const os = require('node:os');
  const { loadCollectionsSnapshot } = require('../config/collectionsCodec.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-gallery-startup-'));
  const file = path.join(dir, 'fixture.json');
  const raw = {
    feeds: {A:[{url:'shared',title:'First owner',rating:4}],
      B:[{url:'shared',title:'Second owner',rating:9},{url:'unique',title:'Other'}]},
    privatePhotoComments: {version:1, entries:{'url:shared':'Private fixture'}},
    futureField: {example:'kept by cleanup'}
  };
  try {
    const before = JSON.stringify(raw, null, 2) + '\n';
    fs.writeFileSync(file, before, {mode:0o600});
    const inode = fs.statSync(file).ino;
    const result = loadCollectionsSnapshot({jsonPath:file, defaultCollections:{}, defaultState:{},
      buildFeedConfigsFromKeywords:() => ({})});
    assert.equal(result.parseError, undefined);
    assert.equal(result.duplicatesRemoved, false);
    assert.equal(result.duplicatesDetected, true);
    assert.deepEqual(result.collections.B.map(photo => photo.url), ['shared', 'unique'], 'runtime retains both memberships');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'startup must not rewrite any persisted metadata');
    assert.equal(fs.statSync(file).ino, inode, 'startup does not replace the file');
    const clean = { ...raw, feeds: { A: raw.feeds.A, B: [raw.feeds.B[1]] } };
    const cleanBytes = JSON.stringify(clean, null, 3) + '\n';
    fs.writeFileSync(file, cleanBytes);
    const cleanInode = fs.statSync(file).ino;
    const cleanResult = loadCollectionsSnapshot({jsonPath:file, defaultCollections:{}, defaultState:{},
      buildFeedConfigsFromKeywords:() => ({})});
    assert.equal(cleanResult.duplicatesRemoved, false);
    assert.equal(fs.readFileSync(file, 'utf8'), cleanBytes, 'clean startup remains read-only');
    assert.equal(fs.statSync(file).ino, cleanInode, 'clean startup does not replace the file');
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('sort-key contract preserves normalized ties, missing-last and page boundaries', () => {
  const rows=[
    {url:'z',title:'Ａ',author:'  Ada ',rating:4},
    {url:'a',title:'a',author:'ada',rating:4},
    {url:'c',title:'B',author:null,rating:null},
    {url:'d',title:null,author:'  ',rating:'unknown'},
    {url:'e',title:'Ａ',author:'Ada',rating:1}
  ];
  const collections={Pool:rows},before=structuredClone(collections);
  const pages=sort=>[1,2,3].flatMap(page=>projectPermanentGallery({collections,scope:'local:Pool',page,pageSize:2,sort}).photos.map(row=>row.url));
  assert.deepEqual(pages('title'),['a','e','z','c','d']);
  assert.deepEqual(pages('title-desc'),['c','a','e','z','d']);
  assert.deepEqual(pages('author'),['a','e','z','c','d']);
  assert.deepEqual(pages('author-desc'),['a','e','z','c','d']);
  assert.deepEqual(pages('score'),['e','a','z','c','d']);
  assert.deepEqual(pages('score-desc'),['a','z','e','c','d']);
  assert.deepEqual(collections,before);
});

test('gallery sorts recorded acquisition dates before pagination, with unknowns last and stable ties', () => {
  const rows = [
    { url: 'unknown', title: 'Fixture unknown', createTime: '2000-01-01T00:00:00Z', loved: true },
    { url: 'epoch', title: 'Fixture epoch', addedAt: 0, loved: true },
    { url: 'z-tie', title: 'Fixture same', addedAt: '2026-06-01T12:00:00+02:00', loved: true },
    { url: 'invalid', title: 'Fixture invalid', addedAt: 'not a date', loved: true },
    { url: 'new', title: 'Fixture new', addedAt: '2026-12-01T00:00:00Z', loved: true },
    { url: 'a-tie', title: 'Fixture same', addedAt: '2026-06-01T10:00:00Z', loved: true },
    { url: 'old', title: 'Fixture old', addedAt: '2025-01-01T00:00:00Z', loved: true },
    { url: 'bad-object', title: 'Fixture invalid', addedAt: {}, loved: true }
  ];
  const collections = { Pool: rows, Other: [{ url: 'outside', addedAt: '1990-01-01', loved: true }] };
  const before = structuredClone(collections);
  const page = (sort, number) => projectPermanentGallery({ collections, scope: 'local:Pool',
    q: 'fixture', membership: 'true', page: number, pageSize: 2, sort });
  const all = sort => [1,2,3,4].flatMap(number => page(sort,number).photos);
  assert.equal(galleryPageRequest({ sort: 'added' }).sort, 'added');
  assert.equal(galleryPageRequest({ sort: 'added-desc' }).sort, 'added-desc');
  assert.deepEqual(all('added').map(row => row.url),
    ['epoch','old','a-tie','z-tie','new','bad-object','invalid','unknown']);
  assert.deepEqual(all('added-desc').map(row => row.url),
    ['new','a-tie','z-tie','old','epoch','bad-object','invalid','unknown']);
  assert.equal(all('added').find(row => row.url === 'z-tie').addedAt, '2026-06-01T10:00:00.000Z');
  assert.equal(Object.hasOwn(all('added').find(row => row.url === 'unknown'), 'addedAt'), false);
  assert.equal(Object.hasOwn(all('added').find(row => row.url === 'invalid'), 'addedAt'), false);
  assert(!JSON.stringify(all('added')).includes('rawAddedAt'), 'internal timestamps are not exposed');
  assert(!JSON.stringify(all('added')).includes('createTime'), 'capture metadata is not substituted');
  assert.deepEqual(collections, before);
});

test('gallery orders recorded Google creation times without substituting acquisition dates', () => {
  const googlePhotos = [
    {url:'new', source:'google_photos', createTime:'2025-01-01T00:00:00Z', addedAt:'2010-01-01T00:00:00Z'},
    {url:'z-tie', source:'google_photos', createTime:'2020-01-01T12:00:00+02:00'},
    {url:'missing', source:'google_photos', addedAt:'1990-01-01T00:00:00Z'},
    {url:'invalid', source:'google_photos', createTime:'invalid'},
    {url:'a-tie', source:'google_photos', createTime:'2020-01-01T10:00:00Z'}
  ];
  const collections = {Other:[{url:'local',source:'other',createTime:'1980-01-01T00:00:00Z',loved:true}]};
  const input = {collections, googlePhotos, scope:'google-cache', page:1, pageSize:24};
  const before=structuredClone({collections, googlePhotos});
  assert.equal(galleryPageRequest({sort:'captured'}).sort,'captured');
  assert.equal(galleryPageRequest({sort:'captured-desc'}).sort,'captured-desc');
  const rows = sort => projectPermanentGallery({...input,sort}).photos;
  assert.deepEqual(rows('captured').map(row=>row.url),['a-tie','z-tie','new','invalid','missing']);
  assert.deepEqual(rows('captured-desc').map(row=>row.url),['new','a-tie','z-tie','invalid','missing']);
  assert.equal(rows('captured')[0].capturedAt,'2020-01-01T10:00:00.000Z');
  assert.equal(Object.hasOwn(rows('captured').find(row=>row.url==='missing'),'capturedAt'),false);
  const local=projectPermanentGallery({collections,scope:'local:Other',page:1,pageSize:24,sort:'captured'}).photos[0];
  assert.equal(Object.hasOwn(local,'capturedAt'),false);
  assert.deepEqual({collections,googlePhotos},before);
});

test('gallery narrows to a valid Google creation day in UTC', () => {
  assert.equal(galleryPageRequest({creationDay:'2026-09-10'}).creationDay,'2026-09-10');
  assert.equal(galleryPageRequest({creationDay:'2024-02-29'}).creationDay,'2024-02-29');
  for (const value of ['', '2026-02-29', '2026-09-31', '2026-13-01', '2026-09-10T00:00:00Z', ['2026-09-10'], null]) {
    assert.equal(galleryPageRequest({creationDay:value}),null);
  }
  const googlePhotos=[
    {url:'utc-prev',source:'google_photos',createTime:'2026-09-11T00:30:00+01:00'},
    {url:'utc-next',source:'google_photos',createTime:'2026-09-11T00:30:00Z'},
    {url:'unknown',source:'google_photos',createTime:'invalid'},
    {url:'ambiguous',source:'google_photos',createTime:'2026-09-10T12:00:00'},
    {url:'date-only',source:'google_photos',createTime:'2026-09-10'},
    {url:'impossible',source:'google_photos',createTime:'2026-09-31T12:00:00Z'},
    {url:'other',source:'other',createTime:'2026-09-10T12:00:00Z'}
  ];
  const before=structuredClone(googlePhotos), input={collections:{},googlePhotos,scope:'google-cache',page:1,pageSize:24};
  const day=projectPermanentGallery({...input,creationDay:'2026-09-10'});
  assert.equal(day.creationDay,'2026-09-10');
  assert.deepEqual(day.photos.map(row=>row.url),['utc-prev']);
  assert.equal(projectPermanentGallery({...input,creationDay:'2026-10-01'}).matching,0, 'impossible source dates do not roll into another day');
  assert.equal(projectPermanentGallery({...input,creationYear:'2025',creationDay:'2026-09-10'}).matching,0);
  assert.deepEqual(googlePhotos,before);
});

test('gallery narrows to a Google-reported creation year in UTC', () => {
  const googlePhotos=[
    {url:'one',source:'google_photos',createTime:'2021-01-01T00:30:00+01:00',rating:4},
    {url:'two',source:'google_photos',createTime:'2020-06-01T00:00:00Z',rating:7},
    {url:'next',source:'google_photos',createTime:'2021-01-01T00:00:00Z',rating:4},
    {url:'unknown',source:'google_photos',createTime:'invalid'},
    {url:'other',source:'other',createTime:'2020-01-01T00:00:00Z'}
  ];
  const input={collections:{},googlePhotos,scope:'google-cache',page:1,pageSize:24};
  const before=structuredClone(googlePhotos);
  assert.equal(galleryPageRequest({creationYear:'2020'}).creationYear,'2020');
  assert.equal(galleryPageRequest({}).creationYear,'any');
  for(const value of ['', '20', '20200', '20x0', ['2020'], null]) assert.equal(galleryPageRequest({creationYear:value}),null);
  const all=projectPermanentGallery(input);
  assert.equal(all.matching,5);
  assert.deepEqual(all.creationYears,['2021','2020']);
  const filtered=projectPermanentGallery({...input,creationYear:'2020'});
  assert.equal(filtered.creationYear,'2020');
  assert.deepEqual(filtered.creationYears,['2021','2020'], 'year suggestions describe the scope, not only the filtered rows');
  assert.deepEqual(filtered.photos.map(row=>row.url),['one','two']);
  assert.equal(projectPermanentGallery({...input,creationYear:'2020',scoreMin:'5'}).matching,1);
  const noMatches=projectPermanentGallery({...input,creationYear:'2020',q:'not present'});
  assert.equal(noMatches.matching,0);
  assert.deepEqual(noMatches.creationYears,['2021','2020']);
  const local=projectPermanentGallery({...input,scope:'local:Local',collections:{Local:[{url:'local',source:'other',createTime:'2018-01-01T00:00:00Z'}]}});
  assert.deepEqual(local.creationYears,[]);
  assert.deepEqual(googlePhotos,before);
});

test('gallery HTTP and selection preview share the creation-year filter', async () => {
  const filename=path.join(__dirname,'../routes.js'),module={exports:{}},nativeRequire=createRequire(filename);
  const googlePhotos=[
    {url:'old',title:'Old',source:'google_photos',createTime:'2020-01-01T00:00:00Z'},
    {url:'new',title:'New',source:'google_photos',createTime:'2024-01-01T00:00:00Z'},
    {url:'unknown',title:'Unknown',source:'google_photos'}
  ];
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js'?{getCachedMediaItems:()=>googlePhotos}:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')(),state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  app.use(require('express').json());
  module.exports({app,state,collections:{},getWeatherData:()=>null,setWeatherData:()=>assert.fail(),
    io:{emit:()=>assert.fail()},port:0,dispatchCommand:()=>assert.fail()});
  const server=app.listen(0,'127.0.0.1');
  try {
    await new Promise(resolve=>server.once('listening',resolve));
    const origin=`http://127.0.0.1:${server.address().port}`;
    for(const suffix of ['permanent-gallery','permanent-gallery-selection']) {
      const response=await fetch(origin+'/api/admin/'+suffix+'?scope=google-cache&creationYear=2020');
      assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
      const body=await response.json();assert.equal(body.creationYear,'2020');assert.equal(body.matching,1);
      assert.deepEqual(body.creationYears,['2024','2020']);
      assert.deepEqual(body.photos.map(photo=>photo.url),['old']);
      const privateDay=await fetch(origin+'/api/admin/'+suffix,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({scope:'google-cache',creationDay:'2020-01-01'})});
      assert.equal(privateDay.status,200);assert.equal(privateDay.headers.get('cache-control'),'no-store');
      const day=await privateDay.json();assert.equal(day.creationDay,'2020-01-01');
      assert.deepEqual(day.photos.map(photo=>photo.url),['old']);
      assert.equal((await fetch(origin+'/api/admin/'+suffix+'?creationDay=2020-01-01')).status,400);
    }
    assert.equal((await fetch(origin+'/api/admin/permanent-gallery?creationYear=20')).status,400);
    assert.equal((await fetch(origin+'/api/admin/permanent-gallery-selection?creationYear=2020&creationYear=2021')).status,400);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('gallery orientation filter uses only recorded metadata before paging', () => {
  const rows = [
    ...Array.from({length:27},(_,i)=>({url:'p'+String(i).padStart(2,'0'),title:'Fixture portrait',
      orientation:'portrait',rating:4,loved:true,addedAt:'2026-01-01T00:00:00Z'})),
    {url:'contradictory',title:'Fixture portrait',orientation:'portrait',width:400,height:100,rating:4,loved:true},
    {url:'landscape',title:'Fixture landscape',orientation:'landscape',width:100,height:100,rating:4,loved:true},
    {url:'missing',title:'Fixture unknown',width:100,height:400,rating:4,loved:true},
    {url:'invalid',title:'Fixture unknown',orientation:'sideways',width:400,height:100,rating:4,loved:true},
    {url:'case',title:'Fixture unknown',orientation:'Portrait',rating:4,loved:true}
  ];
  const collections={Pool:rows,Other:[{url:'landscape',orientation:'portrait',loved:true}]};
  const before=structuredClone(collections);
  const input={collections,scope:'local:Pool',q:'fixture',score:'4',membership:'true',sort:'added-desc',page:1,pageSize:24};
  assert.equal(galleryPageRequest({orientation:'portrait'}).orientation,'portrait');
  for(const value of ['sideways','',null,['portrait']]) assert.equal(galleryPageRequest({orientation:value}),null);
  const first=projectPermanentGallery({...input,orientation:'portrait'});
  assert.equal(first.total,32);assert.equal(first.matching,28);assert.equal(first.photos.length,24);
  assert(first.photos.every(photo=>photo.orientation==='portrait'));
  const second=projectPermanentGallery({...input,orientation:'portrait',page:2});
  assert.equal(second.photos.length,4);assert(second.photos.some(photo=>photo.url==='contradictory'));
  const landscape=projectPermanentGallery({...input,orientation:'landscape'});
  assert.deepEqual(landscape.photos.map(photo=>photo.url),['landscape']);
  const unknown=projectPermanentGallery({...input,orientation:'unknown'});
  assert.deepEqual(unknown.photos.map(photo=>photo.url),['case','invalid','missing']);
  assert(unknown.photos.every(photo=>!Object.hasOwn(photo,'orientation')));
  const all=projectPermanentGallery({...input,orientation:'any'});
  assert.equal(all.matching,32);
  assert.deepEqual(collections,before);
});


test('source-field filter is bounded, before paging, nonmutating and does not expose raw values', () => {
  const rows=Array.from({length:55},(_,i)=>({url:'img-'+i,title:i%2?'Snow':'Forest',source:i<50?(i%2?'UNSPLASH':'unsplash'):i===50?'private-odd-value':i===51?null:i===52?{}:'wallhaven',comment:'PRIVATE'}));
  const collections={A:rows,B:[{url:'img-0',loved:true,source:'reddit'}]}, original=structuredClone(collections);
  const base={collections,scope:'local:A',page:1,pageSize:24};
  const first=projectPermanentGallery({...base,source:'unsplash'});
  assert.equal(first.total,55);assert.equal(first.matching,50);assert.equal(first.photos.length,24);assert.equal(first.source,'unsplash');
  assert.equal(projectPermanentGallery({...base,source:'unsplash',page:3}).photos.length,2);
  assert.equal(projectPermanentGallery({...base,source:'unsplash',q:'snow'}).matching,25);
  assert.equal(projectPermanentGallery({...base,source:'other'}).matching,1);
  assert.equal(projectPermanentGallery({...base,source:'unknown'}).matching,2);
  assert.equal(projectPermanentGallery({...base,source:'wallhaven'}).matching,2);
  const text=JSON.stringify(projectPermanentGallery({...base,source:'other'}));
  assert(!text.includes('private-odd-value'));assert(!text.includes('PRIVATE'));
  assert(!first.photos.some(row=>Object.hasOwn(row,'source')||Object.hasOwn(row,'sourceClass')));
  assert.deepEqual(collections,original);
  for(const value of ['',null,{},['unsplash'],'private-odd-value','UNSPLASH']) assert.equal(galleryPageRequest({source:value}),null);
  assert.equal(galleryPageRequest({source:'unsplash'}).source,'unsplash');
});


test('combined AI source filter matches only its two known recorded values', () => {
  const collections={A:[{url:'m',source:'midjourney_useapi'},{url:'l',source:'lexica'},
    {url:'unknown',source:'ai'},{url:'other',source:'unsplash'}]};
  const result=projectPermanentGallery({collections,scope:'local:A',page:1,pageSize:24,source:'ai'});
  assert.equal(galleryPageRequest({source:'ai'}).source,'ai');
  assert.equal(result.total,4);assert.equal(result.matching,2);assert.deepEqual(result.photos.map(row=>row.url),['m','l']);
});


test('saved-score ranges reject invalid bounds and filter scored rows before paging', () => {
  const ratings=[null,undefined,'8',0,1,2,3,4,5,6,7,8,9,10];
  const rows=Array.from({length:56},(_,i)=>({url:'range-'+i,title:i%2?'Snow':'Forest',rating:ratings[i%ratings.length],source:'unsplash',loved:true}));
  const base={collections:{A:rows},scope:'local:A',page:1,pageSize:5};
  const filtered=projectPermanentGallery({...base,scoreMin:'4',scoreMax:'8'});
  const expected=rows.filter(row=>Number.isInteger(row.rating)&&row.rating>=4&&row.rating<=8);
  assert.equal(filtered.total,56);assert.equal(filtered.matching,expected.length);
  assert.deepEqual(filtered.photos.map(row=>row.url),expected.slice(0,5).map(row=>row.url));
  assert.deepEqual(projectPermanentGallery({...base,scoreMin:'4',scoreMax:'8',page:2}).photos.map(row=>row.url),expected.slice(5,10).map(row=>row.url));
  assert.equal(projectPermanentGallery({...base,scoreMin:'4',scoreMax:'8',q:'Snow',source:'unsplash'}).matching,expected.filter(row=>row.title==='Snow').length);
  assert.equal(projectPermanentGallery({...base,score:'unrated',scoreMin:'4'}).matching,0);
  assert.equal(galleryPageRequest({scoreMin:'4',scoreMax:'8'}).scoreMin,'4');
  for(const query of [{scoreMin:'8',scoreMax:'4'},{scoreMin:'0'},{scoreMax:'11'},{scoreMin:null},{scoreMax:['8']},{scoreMin:'04'}]) assert.equal(galleryPageRequest(query),null);
});


test('private comment presence filters before pagination without returning private data', () => {
  const collections={A:[{url:'one',loved:true},{url:'one',loved:true},{url:'two',loved:true},
    {url:'/api/google-photos/media/a%2Fb?w=20',loved:true},{url:'x'.repeat(8193),loved:true}]};
  const before=JSON.stringify(collections),base={collections,page:1,pageSize:1,commentKeys:new Set(['url:one','google:a/b'])};
  const present=projectPermanentGallery({...base,commentPresence:'present'});
  assert.equal(present.matching,2);assert.equal(present.pages,2);assert.equal(present.photos[0].url,'one');
  assert.equal(projectPermanentGallery({...base,commentPresence:'present',page:2}).photos[0].url,'/api/google-photos/media/a%2Fb?w=20');
  assert.equal(projectPermanentGallery({...base,commentPresence:'absent'}).photos[0].url,'two');
  assert.equal(projectPermanentGallery({...base,commentPresence:'unknown'}).matching,1);
  assert.equal(projectPermanentGallery({...base,commentPresence:'present',q:'two'}).matching,0);
  assert(!JSON.stringify(present).includes('url:one'));assert(!JSON.stringify(present).includes('google:a/b'));
  assert(!Object.hasOwn(present.photos[0],'commentPresence'));assert.equal(JSON.stringify(collections),before);
  assert.throws(()=>projectPermanentGallery({...base,commentPresence:'present',commentKeys:undefined}),/unavailable/);
  assert.equal(galleryPageRequest({commentPresence:'bad'}),null);
});

test('private comment search uses source identity and never projects comment content or keys', () => {
  const collections={A:[{url:'one',title:'Not a match',loved:true},
    {url:'/api/google-photos/media/a%2Fb?w=20',title:'Second',loved:true},{url:'no-comment',title:'Café atelier',loved:true}]};
  const entries=new Map([['url:one','Café atelier PRIVATE SENTINEL'],['google:a/b','CAFÉ atelier GOOGLE SECRET']]);
  const base={collections,page:1,pageSize:1,privateCommentEntries:entries,q:'cafe atelier'};
  const first=projectPermanentGallery(base), second=projectPermanentGallery({...base,page:2});
  assert.equal(first.matching,2);assert.equal(first.pages,2);assert.equal(first.photos[0].url,'one');
  assert.equal(second.photos[0].url,'/api/google-photos/media/a%2Fb?w=20');
  assert.equal(projectPermanentGallery({...base,q:'cafe absent'}).matching,0);
  assert.equal(projectPermanentGallery({...base,q:'',commentPresence:'present',commentKeys:new Set(entries.keys())}).matching,2);
  const output=JSON.stringify([first,second]);
  for(const secret of ['PRIVATE SENTINEL','GOOGLE SECRET','url:one','google:a/b'])assert(!output.includes(secret));
  assert.equal(entries.get('url:one'),'Café atelier PRIVATE SENTINEL');
});

test('private comment gallery POST is bounded, same-origin and fails closed without exposing comments', async () => {
  const filename=path.join(__dirname,'../routes.js'),module={exports:{}},nativeRequire=createRequire(filename);
  let mode='ok',reads=0,server;
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js'?{getCachedMediaItems:()=>{if(mode==='source-error')throw Error('SENSITIVE SOURCE');return [];}}:name==='./services/weather.js'?{}:nativeRequire(name));
  const express=require('express'),app=express(),state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  const collections={A:[{url:'one',title:'Photo',loved:true},{url:'two',title:'Other',loved:true}]};
  app.use(express.json());app.use(require('../accessBoundary.js').createAccessBoundary({getPort:()=>server.address().port}).middleware);
  module.exports({app,state,collections,io:{emit:()=>assert.fail()},port:0,
    readPhotoCommentEntries:()=>{reads++;if(mode==='bad')throw Error('SENSITIVE ERROR');if(mode==='invalid')return null;
      return new Map([['url:one','café atelier PRIVATE SENTINEL']]);},
    getWeatherData:()=>null,setWeatherData:()=>assert.fail()});
  server=app.listen(0,'127.0.0.1');try{
    await new Promise(resolve=>server.once('listening',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
    const body={page:'1',pageSize:'24',q:'cafe atelier',privateCommentSearch:true};
    const post=(path,patch={},headers={})=>fetch(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify({...body,...patch})});
    const res=await post('/api/admin/permanent-gallery');assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');
    const text=await res.text(),data=JSON.parse(text);assert.equal(data.matching,1);assert.equal(data.privateCommentSearch,true);
    assert.equal(data.photos[0].url,'one');assert(!text.includes('PRIVATE SENTINEL'));assert(!text.includes('url:one'));
    const preview=await post('/api/admin/permanent-gallery-selection');assert.equal(preview.status,200);
    assert.equal((await preview.json()).capability,'bounded-gallery-observation-v1');
    assert.equal((await post('/api/admin/permanent-gallery?unexpected=1')).status,400);
    assert.equal((await fetch(origin+'/api/admin/permanent-gallery?privateCommentSearch=true')).status,400);
    assert.equal((await post('/api/admin/permanent-gallery',{privateCommentSearch:false})).status,400);
    assert.equal((await post('/api/admin/permanent-gallery',{}, {Origin:'https://outside.example'})).status,403);
    for(mode of ['bad','invalid','source-error']) {const failed=await post('/api/admin/permanent-gallery');assert.equal(failed.status,503);assert(!(await failed.text()).includes('SENSITIVE'));}
    assert(reads>=4);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('gallery comment filter refuses unavailable or corrupt private owners without leaking errors', async () => {
  const app=require('express')(),state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  const collections={A:[{url:'one',loved:true},{url:'two',loved:true}]};
  let mode='ok',reads=0;
  require('../routes.js')({app,state,collections,io:{emit:()=>assert.fail()},port:0,
    readPhotoCommentKeys:()=>{reads++;if(mode==='bad')throw Error('private sentinel');if(mode==='missing')return null;return new Set(['url:one']);},
    getWeatherData:()=>null,setWeatherData:()=>assert.fail()});
  const server=app.listen(0,'127.0.0.1');
  try {
    await new Promise(resolve=>server.once('listening',resolve));const origin=`http://127.0.0.1:${server.address().port}/api/admin/permanent-gallery`;
    const plain=await fetch(origin);assert.equal(plain.status,200);assert.equal(reads,0);
    const result=await fetch(origin+'?commentPresence=present');assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');
    const body=await result.json();assert.equal(body.matching,1);assert.equal(body.commentPresence,'present');assert(!JSON.stringify(body).includes('url:one'));
    for(mode of ['bad','missing']){const res=await fetch(origin+'?commentPresence=present');assert.equal(res.status,503);assert(!(await res.text()).includes('sentinel'));}
    assert.equal((await fetch(origin+'?commentPresence=bad')).status,400);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});


test('bounded all-matching HTTP preview is one complete read or refuses, never writes or leaks private data', async () => {
  const filename=path.join(__dirname,'../routes.js'),module={exports:{}},nativeRequire=createRequire(filename);
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js'?{getCachedMediaItems:()=>[]}:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')(),state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  const collections={A:Array.from({length:200},(_,i)=>({url:`u${i}`,title:`Title ${i}`,loved:true,comment:'PRIVATE'}))};
  let bad=false,race=false,inventoryUnavailable=false;module.exports({app,state,collections,io:{emit:()=>assert.fail('emit')},port:0,
    readManualGallery:()=>({scopes:[],photos:[],...(inventoryUnavailable?{unavailable:true}:{})}),
    readPhotoCommentKeys:()=>{if(bad)throw Error('private error');if(race)queueMicrotask(()=>{collections.A[1].url='changed';});return new Set(['url:u1']);},getWeatherData:()=>null,setWeatherData:()=>assert.fail()});
  const server=app.listen(0,'127.0.0.1');try{
    await new Promise(resolve=>server.once('listening',resolve));const url=`http://127.0.0.1:${server.address().port}/api/admin/permanent-gallery-selection`;
    const before=JSON.stringify(collections);const res=await fetch(url+'?scope=local%3AA');const body=await res.json();
    assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');assert.equal(body.capability,'bounded-gallery-observation-v1');
    assert.equal(body.matching,200);assert.equal(body.photos.length,200);assert.equal(body.photos[0].url,'u0');assert(!JSON.stringify(body).includes('PRIVATE'));
    inventoryUnavailable=true;const partial=await fetch(url+'?scope=local%3AA'),partialBody=await partial.json();
    assert.equal(partial.status,200);assert.equal(partialBody.manualFeedInventoryUnavailable,true);assert.equal(partialBody.photos.length,200);
    inventoryUnavailable=false;
    race=true;const filtered=await fetch(url+'?scope=local%3AA&commentPresence=present');assert.equal(filtered.status,200);const observed=await filtered.json();
    assert.equal(observed.matching,1);assert.equal(observed.photos[0].url,'u1');race=false;collections.A[1].url='u1';
    bad=true;const blocked=await fetch(url+'?commentPresence=present');assert.equal(blocked.status,503);assert(!(await blocked.text()).includes('private error'));bad=false;
    assert.equal((await fetch(url+'?scope=local%3Amissing')).status,409);assert.equal((await fetch(url+'?scope=google-cache')).status,409);
    assert.equal((await fetch(url+'?scoreMin=8&scoreMax=4')).status,400);
    collections.A.push({url:'u200',loved:true});assert.equal((await fetch(url+'?scope=local%3AA')).status,409);
    collections.A.pop();assert.equal(JSON.stringify(collections),before);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('all-matching client boundary validates complete point-in-time response and query echo', async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readGallerySelectionPreview,emptyGallerySelection,updateGallerySelection}=await import('data:text/javascript,'+encodeURIComponent(source));
  const row={url:'u',title:'t',pool:'p',exclusions:[]},expected={scope:'local:p',q:'test'};
  const valid={capability:'bounded-gallery-observation-v1',status:'available',scope:'local:p',q:'test',page:1,pageSize:200,pages:1,total:1,matching:1,photos:[row]};
  assert.equal(readGallerySelectionPreview(valid,expected),valid);
  for (const flag of [true, false]) {
    const withInventory = {...valid,manualFeedInventoryUnavailable:flag};
    assert.equal(readGallerySelectionPreview(withInventory,expected),withInventory);
  }
  for (const flag of [null, 'yes', 1, {}, []]) {
    assert.throws(()=>readGallerySelectionPreview({...valid,manualFeedInventoryUnavailable:flag},expected),/unavailable/);
  }
  for(const patch of [{capability:undefined},{status:'unknown'},{matching:201},{pageSize:24},{photos:[]},{scope:'other'},{q:'stale'}])
    assert.throws(()=>readGallerySelectionPreview({...valid,...patch},expected),/unavailable/);
  const full=updateGallerySelection(emptyGallerySelection(),{type:'add',scope:'s',photos:Array.from({length:200},(_,i)=>({...row,url:`u${i}`}))});
  const unchanged=updateGallerySelection(full,{type:'add',scope:'s',photos:[row]});assert.equal(unchanged.items.length,200);assert.match(unchanged.notice,/unchanged/);
});


test('lexical search folds Latin accents without changing queries, sorting, private fields or other scripts', () => {
  const collections = { 'Été': [
    { url: 'a', title: 'Café', author: 'Zoë', source: 'curated', comment: 'secret-marker' },
    { url: 'b', title: 'Cafe\u0301', author: 'Other' },
    { url: 'c', title: 'かな', author: '日本語' },
    { url: 'd', title: 'が', author: '日本語' },
    { url: 'e', title: 'xyz', author: null }
  ] };
  const before = JSON.stringify(collections);
  const base = { collections, scope: 'local:Été', page: 1, pageSize: 24 };
  const search = q => projectPermanentGallery({ ...base, q });
  assert.deepEqual(search('cafe').photos.map(photo => photo.url), ['a', 'b']);
  assert.deepEqual(search('CAFÉ zoe').photos.map(photo => photo.url), ['a']);
  assert.equal(search('cafe\u0301').matching, 2);
  assert.equal(search('ete').matching, 5, 'pool names participate in lexical search');
  assert.deepEqual(search('か').photos.map(photo => photo.url), ['c'], 'non-Latin combining marks remain meaningful');
  assert.deepEqual(search('が').photos.map(photo => photo.url), ['d']);
  assert.equal(search('secret-marker').matching, 0);
  assert.equal(search('missing').matching, 0);
  const request = galleryPageRequest({ q: 'CAFÉ', scope: 'local:Été' });
  const result = projectPermanentGallery({ ...base, ...request });
  assert.equal(result.q, 'café', 'response retains normalized accents');
  assert(!JSON.stringify(result).includes('secret-marker'));
  assert.equal(JSON.stringify(collections), before);
  assert.deepEqual(projectPermanentGallery({ ...base, sort: 'title' }).photos.map(photo => photo.url),
    ['a', 'b', 'e', 'c', 'd'], 'sorting remains based on existing normalization');
});

test('unavailable manual inventory is reported without hiding local Gallery rows', () => {
  const base={collections:{A:[{url:'local',title:'Local',loved:true}]},page:1,pageSize:24};
  const absent=projectPermanentGallery({...base,manualGallery:{scopes:[],photos:[]}});
  const unavailable=projectPermanentGallery({...base,manualGallery:{scopes:[],photos:[],unavailable:true}});
  assert.equal(absent.manualFeedInventoryUnavailable,undefined);
  assert.equal(unavailable.manualFeedInventoryUnavailable,true);
  assert.equal(unavailable.status,'available');
  assert.deepEqual(unavailable.photos.map(photo=>photo.url),['local']);
});

test('manual feed scope keeps source order without changing normal owner scopes', () => {
  const scope='manual:00000000-0000-4000-8000-000000000001';
  const manualGallery={scopes:[{id:scope,label:'Saved set · manual feed',status:'available'}],
    photos:[{url:'g2',title:'Second',rating:7},{url:'g1',title:'First',rating:9}]};
  const input={collections:{A:[{url:'local',loved:true}]},googlePhotos:[{url:'other',loved:true}],
    manualGallery,page:1,pageSize:1,scope};
  const before=structuredClone(input),first=projectPermanentGallery(input);
  assert.equal(first.status,'available'); assert.equal(first.matching,2);
  assert.equal(first.photos[0].url,'g2'); assert.equal(first.photos[0].pool,'Google Photos');
  const local=projectPermanentGallery({...input,manualGallery:{...manualGallery,pool:'Scenic',photos:[{url:'local',title:'Local'}]}});
  assert.equal(local.photos[0].pool,'Scenic');
  assert.equal(projectPermanentGallery({...input,page:2}).photos[0].url,'g1');
  assert.equal(projectPermanentGallery({...input,scope:'permanent'}).matching,2);
  assert.equal(projectPermanentGallery({...input,scope,manualGallery:{...manualGallery,
    scopes:[{...manualGallery.scopes[0],status:'unavailable'}],photos:[]}}).status,'unavailable');
  assert.deepEqual(input,before);
});


test('private crawl-query search stays separate from public and comment modes', () => {
  const { projectPermanentGallery } = require('./permanentGallery.js');
  const collections={A:[
    {url:'one',title:'A photo',loved:true,queryKeyword:'Café forest SECRET-QUERY'},
    {url:'two',title:'cafe forest',loved:true,queryKeyword:'Different'},
    {url:'three',title:'Other',loved:true,queryKeyword:{secret:'must-not-match'}},
    {url:'one',title:'Duplicate',loved:true,queryKeyword:'later-only'}
  ]};
  const base={collections,page:1,pageSize:24,scope:'local:A',q:'cafe forest'};
  const normal=projectPermanentGallery(base);
  const crawl=projectPermanentGallery({...base,privateCrawlSearch:true});
  const comments=projectPermanentGallery({...base,privateCommentEntries:new Map([['url:two','cafe forest SECRET-COMMENT']])});
  assert.deepEqual(normal.photos.map(row=>row.url),['two']);
  assert.deepEqual(crawl.photos.map(row=>row.url),['one']);
  assert.deepEqual(comments.photos.map(row=>row.url),['two']);
  assert(!JSON.stringify(crawl).includes('SECRET-QUERY'));
  assert(!JSON.stringify(comments).includes('SECRET-COMMENT'));
  assert.equal(projectPermanentGallery({...base,q:'must-not-match',privateCrawlSearch:true}).matching,0);
  assert.equal(projectPermanentGallery({...base,q:'later-only',privateCrawlSearch:true}).matching,0,'first exact URL observation retains precedence');
});

test('private crawl-query POST is isolated and fails closed across gallery and selection', async () => {
  const filename=path.join(__dirname,'../routes.js'),module={exports:{}},nativeRequire=createRequire(filename);
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js'?{getCachedMediaItems:()=>[]}:name==='./services/weather.js'?{}:nativeRequire(name));
  const express=require('express'),app=express(),state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  const collections={A:[{url:'one',title:'Photo',loved:true,queryKeyword:'forest PRIVATE-QUERY'}]};let server;
  app.use(express.json());app.use(require('../accessBoundary.js').createAccessBoundary({getPort:()=>server.address().port}).middleware);
  module.exports({app,state,collections,io:{emit:()=>assert.fail()},port:0,getWeatherData:()=>null,setWeatherData:()=>assert.fail()});
  server=app.listen(0,'127.0.0.1');try{
    await new Promise(resolve=>server.once('listening',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
    const body={page:'1',pageSize:'24',q:'forest',privateCrawlSearch:true};
    const post=(path,patch={},headers={})=>fetch(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify({...body,...patch})});
    const res=await post('/api/admin/permanent-gallery');assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');
    const text=await res.text(),data=JSON.parse(text);assert.equal(data.matching,1);assert.equal(data.privateCrawlSearch,true);assert(!text.includes('PRIVATE-QUERY'));assert(!text.includes('queryKeyword'));
    const selection=await post('/api/admin/permanent-gallery-selection');assert.equal(selection.status,200);assert.equal((await selection.json()).privateCrawlSearch,true);
    assert.equal((await fetch(origin+'/api/admin/permanent-gallery?privateCrawlSearch=true')).status,400);
    assert.equal((await post('/api/admin/permanent-gallery',{privateCommentSearch:true})).status,400);
    assert.equal((await post('/api/admin/permanent-gallery',{privateCrawlSearch:false})).status,400);
    assert.equal((await post('/api/admin/permanent-gallery',{}, {Origin:'https://outside.example'})).status,403);
    const normal=await (await fetch(origin+'/api/admin/permanent-gallery?q=forest')).json();assert.equal(normal.matching,0);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});


test('gallery acquisition-year filter uses only recorded UTC acquisition timestamps before paging', () => {
  const collections={Pool:[
    ...Array.from({length:26},(_,i)=>({url:'dated-'+i,title:'Fixture',rating:i%2?4:7,loved:true,addedAt:'2021-01-01T00:30:00+01:00'})),
    {url:'new',title:'Fixture',rating:7,addedAt:'2021-01-01T00:00:00Z',createTime:'2020-01-01T00:00:00Z'},
    {url:'invalid',title:'Fixture',addedAt:'not-a-date',createTime:'2020-01-01T00:00:00Z'},
    {url:'missing',title:'Fixture'},
    {url:'object',title:'Fixture',addedAt:{year:2020}}
  ], Other:[{url:'outside',addedAt:'1999-01-01T00:00:00Z'}]};
  const input={collections,scope:'local:Pool',page:1,pageSize:24};
  const before=structuredClone(collections);
  assert.equal(galleryPageRequest({}).addedYear,'any');
  for(const value of ['2020','unknown']) assert.equal(galleryPageRequest({addedYear:value}).addedYear,value);
  for(const value of ['', '20', '20200', '20x0', ['2020'], null]) assert.equal(galleryPageRequest({addedYear:value}),null);
  const all=projectPermanentGallery(input);
  assert.deepEqual(all.addedYears,['2021','2020']);
  const first=projectPermanentGallery({...input,addedYear:'2020'});
  const second=projectPermanentGallery({...input,addedYear:'2020',page:2});
  assert.equal(first.matching,26);assert.equal(first.pages,2);assert.equal(first.photos.length,24);
  assert.deepEqual(second.photos.map(row=>row.url),['dated-24','dated-25']);
  assert.deepEqual(first.addedYears,['2021','2020']);
  assert.equal(projectPermanentGallery({...input,addedYear:'2020',scoreMin:'5'}).matching,13);
  assert.equal(projectPermanentGallery({...input,addedYear:'2020',q:'not found'}).matching,0);
  const unknown=projectPermanentGallery({...input,addedYear:'unknown'});
  assert.deepEqual(unknown.photos.map(row=>row.url),['invalid','missing','object']);
  const manualGallery={scopes:[{id:'manual:fixture',label:'Fixture',status:'available'}],
    entries:[{pool:'Pool',photo:collections.Pool[0]},{pool:'Google Photos',photo:{url:'google',source:'google_photos',addedAt:'2020-04-01T00:00:00Z'}}],photos:[]};
  const manual=projectPermanentGallery({...input,scope:'manual:fixture',manualGallery,addedYear:'2020'});
  assert.deepEqual(manual.photos.map(row=>row.url),['dated-0','google']);
  assert.deepEqual(manual.addedYears,['2020']);
  assert(!JSON.stringify(unknown).includes('createTime'));
  assert.deepEqual(collections,before);
});

test('gallery acquisition-year filter is echoed by read-only HTTP, preview and client boundaries', async () => {
  const filename=path.join(__dirname,'../routes.js'),module={exports:{}},nativeRequire=createRequire(filename);
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js'?{getCachedMediaItems:()=>[]}:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')(),state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  app.use(require('express').json());
  const collections={A:[{url:'one',title:'One',loved:true,addedAt:'2020-01-01T00:00:00Z'},
    {url:'two',title:'Two',loved:true,addedAt:'2021-01-01T00:00:00Z'},
    {url:'three',title:'Three',loved:true}]};
  const before=structuredClone(collections);
  module.exports({app,state,collections,getWeatherData:()=>null,setWeatherData:()=>assert.fail(),
    io:{emit:()=>assert.fail()},port:0,dispatchCommand:()=>assert.fail(),
    readPhotoCommentEntries:()=>new Map([['url:one','PRIVATE SENTINEL'],['url:two','PRIVATE SENTINEL']])});
  const server=app.listen(0,'127.0.0.1');
  try {
    await new Promise(resolve=>server.once('listening',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    for(const suffix of ['permanent-gallery','permanent-gallery-selection']) {
      const response=await fetch(origin+'/api/admin/'+suffix+'?scope=local%3AA&addedYear=2020');
      assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
      const body=await response.json();assert.equal(body.addedYear,'2020');assert.equal(body.matching,1);
      assert.deepEqual(body.addedYears,['2021','2020']);assert.deepEqual(body.photos.map(photo=>photo.url),['one']);
    }
    const privateResponse=await fetch(origin+'/api/admin/permanent-gallery',{method:'POST',
      headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({scope:'local:A',addedYear:'2020',q:'sentinel',privateCommentSearch:true})});
    assert.equal(privateResponse.status,200);
    const privateText=await privateResponse.text(),privateBody=JSON.parse(privateText);
    assert.equal(privateBody.matching,1);assert.equal(privateBody.addedYear,'2020');
    assert(!privateText.includes('PRIVATE SENTINEL'));assert(!privateText.includes('url:one'));
    assert.equal((await fetch(origin+'/api/admin/permanent-gallery?addedYear=20')).status,400);
    assert.equal((await fetch(origin+'/api/admin/permanent-gallery-selection?addedYear=2020&addedYear=2021')).status,400);
    const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
    const {readGalleryQuery,readGallerySelectionPreview}=await import('data:text/javascript,'+encodeURIComponent(source));
    const request={scope:'local:A',sort:'stored',score:'any',exclusion:'all',scoreMin:'any',scoreMax:'any',
      membership:'any',creationYear:'any',addedYear:'2020',orientation:'any',source:'any',commentPresence:'any',q:'',page:1};
    const response=await fetch(origin+'/api/admin/permanent-gallery?scope=local%3AA&addedYear=2020');
    const data=await response.json();assert.equal(readGalleryQuery(data,request),data);
    assert.throws(()=>readGalleryQuery({...data,addedYear:undefined},request),/acquisition-year/i);
    const preview=await (await fetch(origin+'/api/admin/permanent-gallery-selection?scope=local%3AA&addedYear=2020')).json();
    assert.equal(readGallerySelectionPreview(preview,{scope:'local:A',addedYear:'2020'}),preview);
    assert.throws(()=>readGallerySelectionPreview({...preview,addedYear:'2021'},{scope:'local:A',addedYear:'2020'}),/unavailable/);
    assert.deepEqual(collections,before);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});


test('acquisition years reject ambiguous, impossible and unsupported recorded timestamps', () => {
  const timestamps = [
    ['offset', '2020-12-31T23:30:00-05:00'],
    ['leap', '2020-02-29T00:00:00Z'],
    ['date-only', '2020-12-31'],
    ['number', 0],
    ['ambiguous', '2020-12-31T23:30:00'],
    ['impossible', '2021-02-30T00:00:00Z'],
    ['invalid-leap', '2019-02-29T00:00:00Z'],
    ['invalid-date-only', '2019-02-29'],
    ['extended', '+010000-01-01T00:00:00.000Z'],
    ['missing', undefined]
  ];
  const collections={A:timestamps.map(([url,addedAt])=>({url,addedAt}))};
  const project=addedYear=>projectPermanentGallery({collections,scope:'local:A',page:1,pageSize:24,addedYear});
  assert.deepEqual(project('any').addedYears,['2021','2020','1970']);
  assert.deepEqual(project('2021').photos.map(p=>p.url),['offset']);
  assert.deepEqual(project('unknown').photos.map(p=>p.url),['ambiguous','impossible','invalid-leap','invalid-date-only','extended','missing']);
  assert(project('unknown').photos.every(p=>!Object.hasOwn(p,'addedAt')));
  assert.deepEqual(projectPermanentGallery({collections,scope:'local:A',page:1,pageSize:24,sort:'added'}).photos.slice(-6).map(p=>p.url),['ambiguous','extended','impossible','invalid-date-only','invalid-leap','missing']);
});


test('real collection codec retains ambiguous recorded dates without inventing years or leaking them', () => {
  const {normalizePersistedSnapshot,buildPersistedSnapshot}=require('../config/collectionsCodec.js');
  const {publicPhoto}=require('./snapshot.js');
  const raw={feeds:{A:[
    {url:'ambiguous',addedAt:'2020-12-31T23:30:00'},
    {url:'impossible',addedAt:'2021-02-30T00:00:00Z'},
    {url:'extended',addedAt:'+010000-01-01T00:00:00.000Z'},
    {url:'valid',addedAt:'2020-12-31T23:30:00-05:00'}
  ]}};
  const before=structuredClone(raw);
  const {collections}=normalizePersistedSnapshot(raw,{defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
  const project=addedYear=>projectPermanentGallery({collections,scope:'local:A',page:1,pageSize:24,addedYear});
  assert.deepEqual(project('unknown').photos.map(p=>p.url),['ambiguous','impossible','extended']);
  assert.deepEqual(project('2021').photos.map(p=>p.url),['valid']);
  assert.deepEqual(collections.A.slice(0,3).map(p=>p.addedAt),raw.feeds.A.slice(0,3).map(p=>p.addedAt));
  assert.deepEqual(buildPersistedSnapshot(collections).feeds.A.slice(0,3).map(p=>p.addedAt),raw.feeds.A.slice(0,3).map(p=>p.addedAt));
  assert(collections.A.slice(0,3).every(p=>!Object.hasOwn(publicPhoto(p),'addedAt')));
  assert.equal(publicPhoto(collections.A[3]).addedAt,'2021-01-01T04:30:00.000Z');
  assert.deepEqual(raw,before);
});


test('Gallery identifies known Unsplash Plus restrictions across exact-URL aliases', () => {
  const {buildBalancedFeed}=require('./selectors.js');
  const collections={
    Local:[
      {url:'shared',source:'curated',title:'Shared'},
      {url:'direct',source:'unsplash',premium:true,title:'Direct'},
      {url:'free',source:'unsplash',title:'Free'},
      {url:'other',source:'wallhaven',premium:true,title:'Other'}
    ],
    Restricted:[{url:'shared',source:'unsplash',plus:true,title:'Restricted alias'}]
  };
  const before=structuredClone(collections);
  const input={collections,scope:'local:Local',page:1,pageSize:24};
  const view=projectPermanentGallery(input);
  assert.deepEqual(view.photos.map(({url,exclusions})=>[url,exclusions]),[
    ['shared',['Unsplash Plus restriction']],['direct',['Unsplash Plus restriction']],
    ['free',[]],['other',[]]
  ]);
  assert.deepEqual(buildBalancedFeed({selectedCategories:['Local'],collections,externalCollections:{},rng:()=>0.5})
    .map(photo=>photo.url).sort(),['free','other']);
  assert.equal(galleryPageRequest({exclusion:'unsplash-plus'}).exclusion,'unsplash-plus');
  assert.deepEqual(projectPermanentGallery({...input,exclusion:'unsplash-plus'}).photos.map(photo=>photo.url),['shared','direct']);
  assert.deepEqual(projectPermanentGallery({...input,exclusion:'none'}).photos.map(photo=>photo.url),['free','other']);
  // An in-memory slideshow alias can still make manual activation refuse this URL.
  const playbackPhotos=[{url:'free',source:'unsplash',isPlus:true}];
  const playbackBefore=structuredClone(playbackPhotos);
  const withPlayback=projectPermanentGallery({...input,playbackPhotos});
  assert.deepEqual(withPlayback.photos.find(photo=>photo.url==='free').exclusions,['Unsplash Plus restriction']);
  assert.equal(require('../utils/photoPolicy.js').isDisallowedPhotoSelection('free',collections.Local[2],playbackPhotos),true);
  assert.deepEqual(playbackPhotos,playbackBefore);
  assert.deepEqual(collections,before);
});


test('curation decoder accepts only a recognized batch generation hint',async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../../client/src/state/permanentGallery.js'),'utf8');
  const {readCurationResult}=await import('data:text/javascript,'+encodeURIComponent(source));
  const {projectPhotoCuration}=require('./photoCuration.js');
  const url='fixture:photo',collections={A:[{url,rating:7,loved:true}]};
  const current=projectPhotoCuration({url,collections,persisted:collections});
  const batchGuard={capability:'curated-fields-generation-v1',generation:'a'.repeat(64)};
  assert.deepEqual(readCurationResult({...current,batchGuard},url).batchGuard,batchGuard);
  for(const bad of [null,{}, {...batchGuard,generation:'bad'}, {...batchGuard,capability:'unknown'}])
    assert.equal(readCurationResult({...current,batchGuard:bad},url).batchGuard,undefined,'invalid hints do not authorize undo or block ordinary reads');
  assert.equal(readCurationResult(current,url).batchGuard,undefined,'older backends remain usable');
});

test('missing local Google cache filter is explicit, read-only and distinguishes unchecked files', async () => {
  const query = galleryPageRequest({ scope: 'google-cache', localFile: 'missing' });
  assert.equal(query.localFile, 'missing');
  assert.equal(galleryPageRequest({ scope: 'local:A', localFile: 'missing' }), null);
  assert.equal(galleryPageRequest({ scope: 'google-cache', localFile: 'unknown' }), null);
  const rows = Array.from({ length: 66 }, (_, index) => ({
    id: `fixture-${index}`, url: `/api/google-photos/media/fixture-${index}?w=2560&h=1440`,
    title: 'Fixture photo', source: 'google_photos', createTime: '2026-09-10T12:00:00Z', secret: 'PRIVATE'
  }));
  const filename = path.join(__dirname, '../routes.js'), module = { exports: {} }, nativeRequire = createRequire(filename);
  let inspected = 0, yieldedAfter = null;
  const google = {
    getCachedMediaItems: options => { assert.deepEqual(options, { readOnly: true, includeUnavailable: true, preserveMembership: true }); return rows; },
    inspectLocalMedia: id => {
      inspected++;
      if (inspected === 1) setImmediate(() => { yieldedAfter = inspected; });
      return id === 'fixture-0' ? 'missing' : id === 'fixture-1' ? 'unavailable' : 'nonempty';
    }
  };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(module,
    name => name === './services/googlePhotos.js' ? google : name === './services/weather.js' ? {} : nativeRequire(name));
  const app = require('express')(), state = { currentCategory: 'A', photosList: [], excludedKeywords: [] }, collections = {};
  module.exports({ app, state, collections, getWeatherData: () => null, setWeatherData: () => assert.fail(),
    io: { emit: () => assert.fail('no broadcast') }, port: 0, dispatchCommand: () => assert.fail('no write') });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/admin/permanent-gallery`;
    const ordinary = await fetch(base + '?scope=google-cache'); assert.equal(ordinary.status, 200); assert.equal(inspected, 0);
    const response = await fetch(base + '?scope=google-cache&localFile=missing');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.localFile, 'missing'); assert.equal(body.total, 66); assert.equal(body.matching, 1);
    assert.equal(body.unavailableLocalFiles, 1); assert.equal(body.photos[0].capturedAt, '2026-09-10T12:00:00.000Z');
    assert(!JSON.stringify(body).includes('PRIVATE'));
    const clientSource = fs.readFileSync(path.join(__dirname, '../../client/src/state/permanentGallery.js'), 'utf8');
    const { readPermanentGallery, readGalleryQuery, readGallerySelectionPreview } = await import('data:text/javascript,' + encodeURIComponent(clientSource));
    assert.equal(readGalleryQuery(readPermanentGallery(body), query), body);
    state.photosList=[{url:rows[0].url}];
    const focusedQuery=galleryPageRequest({scope:'google-cache',localFile:'missing',inSlideshow:'only'});
    const focused=await fetch(base+'?scope=google-cache&localFile=missing&inSlideshow=only');
    assert.equal(focused.status,200);const focusedBody=await focused.json();
    assert.equal(focusedBody.inSlideshow,'only');assert.equal(focusedBody.matching,1);
    assert.equal(readGalleryQuery(readPermanentGallery(focusedBody),focusedQuery),focusedBody);
    assert.throws(() => readGalleryQuery({ ...body, localFile: undefined }, query), /Local cache status/);
    assert.throws(() => readGalleryQuery({ ...body, unavailableLocalFiles: -1 }, query), /Local cache status/);
    assert(yieldedAfter > 0 && yieldedAfter < rows.length, 'File inspection yields to the event loop');
    const selection = await fetch(base.replace('/permanent-gallery', '/permanent-gallery-selection') + '?scope=google-cache&localFile=missing');
    assert.equal(selection.status, 200); const selected = await selection.json();
    assert.equal(selected.capability, 'bounded-gallery-observation-v1'); assert.equal(selected.matching, 1); assert.equal(selected.localFile, 'missing');
    assert.equal(readGallerySelectionPreview(selected, {scope:'google-cache',localFile:'missing'}), selected);
    assert.throws(() => readGallerySelectionPreview({...selected, unavailableLocalFiles: undefined}, {scope:'google-cache',localFile:'missing'}), /unavailable/);
    const invalid = await fetch(base + '?scope=local%3AA&localFile=missing'); assert.equal(invalid.status, 400);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('missing Google cache can be narrowed to exact URLs in a slideshow observation', () => {
  const query=galleryPageRequest({scope:'google-cache',localFile:'missing',inSlideshow:'only'});
  assert.equal(query.inSlideshow,'only');
  assert.equal(galleryPageRequest({scope:'google-cache',inSlideshow:'only'}),null);
  assert.equal(galleryPageRequest({scope:'local:A',localFile:'missing',inSlideshow:'only'}),null);
  assert.equal(galleryPageRequest({scope:'google-cache',localFile:'missing',inSlideshow:'other'}),null);
  const a={id:'a',url:'/api/google-photos/media/a?w=2560',source:'google_photos',createTime:'2026-09-10T12:00:00Z'};
  const b={id:'b',url:'/api/google-photos/media/b?w=2560',source:'google_photos',createTime:'2026-09-10T12:00:00Z'};
  const c={id:'c',url:'/api/google-photos/media/c?w=2560',source:'google_photos'};
  const input={...query,collections:{},googlePhotos:[a,b,c],playbackPhotos:[{url:a.url},{url:b.url+'&variant=1'}],
    localMediaStatuses:new Map([[a.url,'missing'],[b.url,'missing'],[c.url,'missing']])};
  const page=projectPermanentGallery(input);
  assert.equal(page.inSlideshow,'only');assert.equal(page.total,3);assert.equal(page.matching,1);
  assert.deepEqual(page.photos.map(photo=>photo.url),[a.url]);
  assert.equal(projectPermanentGallery({...input,creationDay:'2026-09-11'}).matching,0);
  assert.equal(projectPermanentGallery({...input,playbackPhotos:[]}).matching,0);
  assert.throws(()=>projectPermanentGallery({...input,playbackPhotos:null}),/slideshow.*unavailable/i);
});


test('pending Google source decisions follow owners, not a local pool name', () => {
  const { GOOGLE_SOURCE_UNDO } = require('./googleSourceReview.js');
  const marked = (url, title) => ({url, title, loved:true, [GOOGLE_SOURCE_UNDO]:{synthetic:true}});
  const local = marked('/api/google-photos/media/same?w=2560&h=1440', 'Local observation');
  const sharedGoogle = marked(local.url, 'Different Google observation');
  const google = marked('/api/google-photos/media/other?w=2560&h=1440', 'Google observation');
  const collections = {'Google Photos':[local]}, googlePhotos = [sharedGoogle, google];
  const input = {collections,googlePhotos,page:1,pageSize:24};
  const before = structuredClone(input);
  const pending = (scope, url, extra = {}) => {
    const row = projectPermanentGallery({...input,...extra,scope}).photos.find(photo => photo.url === url);
    assert(row, `Expected a synthetic row in ${scope}`);
    return row.sourceReviewPending === true;
  };
  for (const scope of ['permanent','local:Google Photos','all-saved']) assert.equal(pending(scope,local.url),false,scope);
  assert.equal(pending('google-cache',local.url),true);
  assert.equal(pending('permanent',google.url),true);
  assert.equal(pending('all-saved',google.url),true);
  const scope = 'manual:fixture';
  const manualGallery = {scopes:[{id:scope,label:'Fixture',status:'available'}],photos:[],entries:[
    {pool:'Google Photos',source:'local',photo:local},
    {pool:'Google Photos',source:'google',photo:google},
    {pool:'Google Photos',photo:marked('unknown', 'Unknown source')}
  ]};
  assert.equal(pending(scope,local.url,{manualGallery}),false);
  assert.equal(pending(scope,google.url,{manualGallery}),true);
  assert.equal(pending(scope,'unknown',{manualGallery}),false,'unknown ownership does not authorize a Google decision');
  assert.deepEqual(input,before);
});


test('Gallery HTTP exposes a pending decision only for the actual Google owner', async () => {
  const filename=path.join(__dirname,'../routes.js'), module={exports:{}}, nativeRequire=createRequire(filename);
  const url='/api/google-photos/media/ownerfixture?w=2560&h=1440';
  const mark={before:{private:'SYNTHETIC_PRIVATE'}};
  const local={url,title:'Local fixture',loved:true,__luminaGoogleSourceUndoV1:mark};
  const google={url,title:'Google fixture',loved:true,__luminaGoogleSourceUndoV1:mark};
  compileFunction(fs.readFileSync(filename,'utf8'),['module','require'],{filename})(module,
    name=>name==='./services/googlePhotos.js' ? {getCachedMediaItems:()=>[google]}
      : name==='./services/weather.js' ? {} : nativeRequire(name));
  const app=require('express')(), collections={'Google Photos':[local]};
  const state={currentCategory:'Other',photosList:[],excludedKeywords:[]};
  module.exports({app,state,collections,getWeatherData:()=>null,setWeatherData:()=>assert.fail(),
    io:{emit:()=>assert.fail()},port:0,dispatchCommand:()=>assert.fail()});
  const server=app.listen(0,'127.0.0.1');
  try {
    await new Promise(resolve=>server.once('listening',resolve));
    for (const [scope,expected] of [['permanent',false],['local:Google Photos',false],['google-cache',true]]) {
      const response=await fetch(`http://127.0.0.1:${server.address().port}/api/admin/permanent-gallery?scope=${encodeURIComponent(scope)}`);
      assert.equal(response.status,200); assert.equal(response.headers.get('cache-control'),'no-store');
      const body=await response.json(); assert.equal(body.photos[0].sourceReviewPending===true,expected,scope);
      assert.doesNotMatch(JSON.stringify(body),/SYNTHETIC_PRIVATE|__luminaGoogleSourceUndoV1/);
    }
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
