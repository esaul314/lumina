// Real application composition with a disposable root, lock and cache; no live data or provider.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');

const appPath = path.join(__dirname, 'app.js');
const local = {source:'local', id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google', id:'synthetic-google'};
const linkId = '00000000-0000-4000-8000-000000000202';

test('assembled owner reviews, links and unlinks without changing notes or sources', {timeout:20000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-app-'));
  const serverDir = path.join(root,'server'), ownerDir = path.join(root,'owner');
  fs.mkdirSync(serverDir);fs.mkdirSync(ownerDir,{mode:0o700});
  const jsonPath = path.join(root,'curated_collections.json'), cache = path.join(ownerDir,'google.json');
  const sourceUrl = 'https://fixture.invalid/local.jpg';
  const defaults = Object.fromEntries(['Scenic Nature','Cosmic Space','Abstract Art','Liminal Spaces','AI Creations']
    .map((pool,index)=>[pool,[{url:`https://fixture.invalid/seed-${index}`,title:`Fixture ${index}`}]]));
  const initial = {feeds:{...defaults,A:[{url:sourceUrl,title:'Fixture',rating:6,localReferenceId:local.id}]},
    privatePhotoComments:{version:1,entries:{['url:'+sourceUrl]:'PRIVATE-NOTE'}}};
  fs.writeFileSync(jsonPath,JSON.stringify(initial));
  fs.writeFileSync(cache,JSON.stringify([{id:google.id,googlePickerSessionId:'PRIVATE-SESSION'}]));
  const envKeys = ['NODE_ENV','LUMINA_WRITER_LOCK_FILE','LUMINA_MANUAL_FEEDS_DIR','LUMINA_GOOGLE_PHOTOS_CACHE_PATH','LUMINA_REQUIRE_MANUAL_OWNER'];
  const previous = Object.fromEntries(envKeys.map(key=>[key,process.env[key]]));
  process.env.NODE_ENV = 'test';
  process.env.LUMINA_WRITER_LOCK_FILE = path.join(ownerDir,'owner.lock');
  process.env.LUMINA_MANUAL_FEEDS_DIR = path.join(ownerDir,'manual');
  process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH = cache;
  delete process.env.LUMINA_REQUIRE_MANUAL_OWNER;
  const nativeFetch = global.fetch;let origin = '', providerCalls = 0, app;
  global.fetch = (url,options) => {
    if (String(url).startsWith(origin+'/')) return nativeFetch(url,options);
    providerCalls++;throw new Error('Unexpected external request');
  };
  t.after(async()=>{
    global.fetch = nativeFetch;
    if (app?.server?.listening) await new Promise(resolve=>app.io.close(resolve));
    for (const key of envKeys) previous[key] === undefined ? delete process.env[key] : process.env[key] = previous[key];
    fs.rmSync(root,{recursive:true,force:true});
  });
  const actualRequire = createRequire(appPath), mod = {exports:{}};
  // Exercise the real codec only against the disposable root while the app remains in test mode.
  const codecFile=actualRequire.resolve('./config/collectionsCodec.js'), fixtureCodec={exports:{}};
  compileFunction(fs.readFileSync(codecFile,'utf8'),['module','require','process'],{filename:codecFile})(
    fixtureCodec,createRequire(codecFile),{env:{NODE_ENV:'isolated-fixture'}});
  const requireFixture = name => name === './config/collectionsCodec.js'
    ? {...actualRequire(name),commitPhotoCuration:(options,payload)=>{
      assert.equal(process.env.NODE_ENV,'test');
      assert.equal(options.jsonPath,jsonPath);
      return fixtureCodec.exports.commitPhotoCuration(options,payload);
    },prepareLocalReference:(options,selection)=>{
      assert.equal(process.env.NODE_ENV,'test');
      assert.equal(options.jsonPath,jsonPath);
      return fixtureCodec.exports.prepareLocalReference(options,selection);
    }} : name === './services/system.js'
    ? {getGnomeIdleTime:async()=>0,isAudioPlaying:async()=>false,isSessionInhibited:async()=>false,
      launchChromiumKiosk:()=>{throw new Error('Unexpected display launch');},setCpuGovernor:async()=>{}}
    : actualRequire(name);
  compileFunction(fs.readFileSync(appPath,'utf8'),['module','require','__dirname'],{filename:appPath})(mod,requireFixture,serverDir);
  app = mod.exports.createApplication();
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  origin = 'http://127.0.0.1:'+app.server.address().port;
  const request = async (method,suffix='',body) => {
    const response = await fetch(origin+'/api/admin/photo-links'+suffix,{method,headers:{Origin:origin,
      ...(body === undefined ? {} : {'Content-Type':'application/json'})},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})});
    const text=await response.text();
    return {status:response.status,body:response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null,raw:text};
  };
  const empty=await request('GET');assert.equal(empty.status,200);assert.deepEqual(empty.body.links,[]);
  await t.test('local curation checks real retained aliases but treats unsafe cache as unknown',async()=>{
    const savedCache=fs.readFileSync(cache),savedCollections=fs.readFileSync(jsonPath);
    const cacheOwner=actualRequire('./services/googlePhotos.js');
    const savedRuntime=structuredClone(app.curatedCollections.A);
    const digest=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
    const read=async()=>{
      const response=await fetch(origin+'/api/admin/photo-curation?url='+encodeURIComponent(sourceUrl),{headers:{Origin:origin}});
      assert.equal(response.status,200);return response.json();
    };
    const write=(view,rating)=>fetch(origin+'/api/admin/photo-curation',{method:'PATCH',
      headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({url:sourceUrl,capability:'curated-fields-v1',expected:view.expected,patch:{rating}})});
    try {
      const initialView=await read();assert.equal(initialView.editable,true);
      const overlapping=JSON.stringify([{id:google.id,googleBaseUrl:'https://fixture.invalid/other'},
        {id:google.id,googleBaseUrl:sourceUrl,googlePickerSessionId:'PRIVATE-SESSION'}]);
      fs.writeFileSync(cache,overlapping);
      const blocked=await read();
      assert.equal(blocked.editable,false);assert.match(blocked.reason,/possible mixed/i);
      assert.equal((await write(initialView,7)).status,409,'a known alias refuses the earlier observation at save');
      assert.doesNotMatch(JSON.stringify(blocked),/googleBaseUrl|PRIVATE-SESSION|identitySourceUrls/);
      assert.deepEqual(fs.readFileSync(jsonPath),savedCollections);
      assert.equal(digest(fs.readFileSync(cache)),digest(overlapping));
      const normalized=JSON.stringify([{id:google.id,googleBaseUrl:'\u00a0'+sourceUrl}]);
      fs.writeFileSync(cache,normalized);
      const [normalizedRow]=cacheOwner.getCachedMediaItemsForIdentity({includeSourceAliases:true,requireUnambiguousDocument:true});
      assert.equal(normalizedRow.googleBaseUrl,sourceUrl);
      assert.notEqual(normalizedRow.identitySourceUrls[0],sourceUrl);
      assert.equal((await read()).editable,false,'the normalized cache base remains a possible owner');
      assert.equal(digest(fs.readFileSync(cache)),digest(normalized));
      const ambiguous='[{"id":"synthetic-google","googleBaseUrl":"https://fixture.invalid/other",'
        +'"googleBaseUrl":"https://fixture.invalid/local.jpg"}]';
      const oversized=JSON.stringify([{id:google.id,googleBaseUrl:sourceUrl,padding:'x'.repeat(8*1024*1024)}]);
      for(const [raw,rating] of [[ambiguous,7],['{bad',8],[oversized,6]]){
        fs.writeFileSync(cache,raw);
        assert.throws(()=>cacheOwner.getCachedMediaItemsForIdentity({includeSourceAliases:true,requireUnambiguousDocument:true}));
        if(raw!=='{bad')assert.equal(cacheOwner.getCachedMediaItemsForIdentity({includeSourceAliases:true})[0].googleBaseUrl,sourceUrl,
          'without the strict gate the synthetic alias would be visible');
        const view=await read();
        assert.equal(view.editable,true,'unavailable strict cache retains the documented unknown fallback');
        assert.equal((await write(view,rating)).status,200,'the existing save path remains available under the unknown fallback');
        assert.equal(JSON.parse(fs.readFileSync(jsonPath,'utf8')).feeds.A[0].rating,rating);
        assert.equal(digest(fs.readFileSync(cache)),digest(raw));
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath,'utf8')),JSON.parse(savedCollections.toString('utf8')));
      assert.equal(providerCalls,0);
    }finally{
      fs.writeFileSync(cache,savedCache);fs.writeFileSync(jsonPath,savedCollections);
      app.curatedCollections.A=savedRuntime;
    }
  });

  await t.test('normalized-only Google base blocks recovery without granting external edits',async()=>{
    const savedCache=fs.readFileSync(cache),savedCollections=fs.readFileSync(jsonPath);
    const savedRuntime=structuredClone(app.curatedCollections.A);
    const cacheOwner=actualRequire('./services/googlePhotos.js');
    const {sameGoogleSource}=actualRequire('./domain/googlePhotoProxy.js');
    const read=async url=>{
      const response=await fetch(origin+'/api/admin/photo-curation?url='+encodeURIComponent(url)+'&recovery=true',
        {headers:{Origin:origin}});
      assert.equal(response.status,200);return response.json();
    };
    try {
      const broken=JSON.parse(savedCollections);broken.feeds.A[0].isBroken=true;
      fs.writeFileSync(jsonPath,JSON.stringify(broken));
      app.curatedCollections.A=structuredClone(savedRuntime);app.curatedCollections.A[0].isBroken=true;
      const before=fs.readFileSync(jsonPath),view=await read(sourceUrl);
      assert.equal(view.editable,true,view.reason);
      for (const alias of [{url:sourceUrl+'=not-a-render-suffix'},{googleBaseUrl:'\u00a0'+sourceUrl}]) {
        const source=JSON.stringify([{id:google.id,...alias}]);fs.writeFileSync(cache,source);
        const [projected]=cacheOwner.getCachedMediaItemsForIdentity({includeSourceAliases:true});
        assert.equal(projected.googleBaseUrl,sourceUrl);
        assert.equal(sameGoogleSource(sourceUrl,projected.identitySourceUrls[0]),false);
        const blocked=await read(sourceUrl);
        assert.equal(blocked.editable,false,'the projected base vetoes local recovery');
        assert.match(blocked.reason,/possible mixed/i);
        assert.doesNotMatch(JSON.stringify(blocked),/PRIVATE-NOTE|identitySourceUrls|googleBaseUrl/);
        const response=await fetch(origin+'/api/admin/photo-curation',{method:'PATCH',
          headers:{Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({url:sourceUrl,capability:'curated-fields-v1',expected:view.expected,patch:{isBroken:false}})});
        assert.equal(response.status,409,'a collision arriving after review refuses the stale save');
        assert.deepEqual(fs.readFileSync(jsonPath),before);
        assert.equal(app.curatedCollections.A[0].isBroken,true);
        assert.equal(fs.readFileSync(cache,'utf8'),source);
      }
      const external='https://fixture.invalid/external-only';
      fs.writeFileSync(cache,JSON.stringify([{id:google.id,url:external+'=not-a-render-suffix'}]));
      const externalView=await read(external);
      assert.equal(externalView.editable,false);
      assert.equal(externalView.legacyEditable,false,'a possible normalized alias grants no external-only editing');
      assert.equal(providerCalls,0);
    } finally {
      fs.writeFileSync(cache,savedCache);fs.writeFileSync(jsonPath,savedCollections);
      app.curatedCollections.A=savedRuntime;
    }
  });
  await t.test('normalized-only Google base blocks new local reference preparation',async()=>{
    const savedCache=fs.readFileSync(cache),savedCollections=fs.readFileSync(jsonPath);
    const savedRuntime=structuredClone(app.curatedCollections.A);
    const post=body=>fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{method:'POST',
      headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const body={scope:'local:A',url:sourceUrl};
    try {
      fs.mkdirSync(process.env.LUMINA_MANUAL_FEEDS_DIR,{mode:0o700});
      const noRef=JSON.parse(savedCollections);delete noRef.feeds.A[0].localReferenceId;
      fs.writeFileSync(jsonPath,JSON.stringify(noRef));
      const noRefBytes=fs.readFileSync(jsonPath),noRefRuntime=structuredClone(savedRuntime);
      delete noRefRuntime[0].localReferenceId;app.curatedCollections.A=structuredClone(noRefRuntime);
      fs.unlinkSync(cache);
      assert.equal((await post(body)).status,503,'missing strict cache remains unavailable');
      assert.deepEqual(fs.readFileSync(jsonPath),noRefBytes);
      fs.writeFileSync(cache,JSON.stringify([{id:google.id,googleBaseUrl:'\u00a0'+sourceUrl+'?identity=other'}]));
      const first=await post(body),firstBody=await first.json();
      assert.equal(first.status,200,'a distinct query remains eligible: '+JSON.stringify(firstBody));
      const reference=firstBody.reference,assigned=fs.readFileSync(jsonPath);
      assert.ok(reference.id);
      const retry=await post(body);assert.equal(retry.status,200);
      assert.deepEqual((await retry.json()).reference,reference,'the same assignment can be confirmed again');
      assert.deepEqual(fs.readFileSync(jsonPath),assigned,'retry does not rewrite the collection');
      assert.deepEqual(JSON.parse(assigned).privatePhotoComments,JSON.parse(savedCollections).privatePhotoComments);
      fs.writeFileSync(jsonPath,noRefBytes);app.curatedCollections.A=structuredClone(noRefRuntime);
      let source;
      for (const alias of [{url:sourceUrl+'=not-a-render-suffix'},{googleBaseUrl:'\u00a0'+sourceUrl}]) {
        source=JSON.stringify([{id:google.id,...alias}]);fs.writeFileSync(cache,source);
        const [projected]=actualRequire('./services/googlePhotos.js').getCachedMediaItemsForIdentity({includeSourceAliases:true});
        assert.equal(projected.googleBaseUrl,sourceUrl);
        assert.equal(actualRequire('./domain/googlePhotoProxy.js').sameGoogleSource(sourceUrl,projected.identitySourceUrls[0]),false);
        assert.equal((await post(body)).status,409,'a projected base collision refuses a new local ID');
        assert.deepEqual(fs.readFileSync(jsonPath),noRefBytes);
        assert.equal(app.curatedCollections.A[0].localReferenceId,undefined);
      }
      fs.writeFileSync(jsonPath,savedCollections);app.curatedCollections.A=structuredClone(savedRuntime);
      const existing=await post({...body,existingOnly:true});
      assert.equal(existing.status,200,'existing-only lookup remains available');
      assert.deepEqual((await existing.json()).reference,local);
      assert.deepEqual(fs.readFileSync(jsonPath),savedCollections);
      assert.equal(fs.readFileSync(cache,'utf8'),source);
      assert.equal(providerCalls,0);
    } finally {
      fs.writeFileSync(cache,savedCache);fs.writeFileSync(jsonPath,savedCollections);
      app.curatedCollections.A=savedRuntime;
    }
  });

  await t.test('query-bearing legacy Google sources remain distinct',async t=>{
    const savedCache=fs.readFileSync(cache),savedCollections=fs.readFileSync(jsonPath);
    const savedRuntime=structuredClone(app.curatedCollections.A);
    const legacy=sourceUrl+'=w200?identity=other',source=JSON.stringify([{id:google.id,url:legacy}]);
    const restore=()=>{fs.writeFileSync(jsonPath,savedCollections);app.curatedCollections.A=structuredClone(savedRuntime);};
    const read=async recovery=>{
      const response=await fetch(origin+'/api/admin/photo-curation?url='+encodeURIComponent(sourceUrl)+(recovery?'&recovery=true':''),
        {headers:{Origin:origin}});
      assert.equal(response.status,200);return response.json();
    };
    try {
      fs.writeFileSync(cache,source);
      const [projected]=actualRequire('./services/googlePhotos.js').getCachedMediaItemsForIdentity({includeSourceAliases:true});
      assert.equal(projected.googleBaseUrl,sourceUrl,'fixture exercises the lossy legacy projection');
      assert.equal(actualRequire('./domain/googlePhotoProxy.js').sameGoogleSource(sourceUrl,legacy),false,'raw query identities differ');
      await t.test('ordinary local curation remains editable',async()=>{
        try {
          const view=await read(false);assert.equal(view.editable,true,'different query must not be treated as the same source');
          const response=await fetch(origin+'/api/admin/photo-curation',{method:'PATCH',
            headers:{Origin:origin,'Content-Type':'application/json'},
            body:JSON.stringify({url:sourceUrl,capability:'curated-fields-v1',expected:view.expected,patch:{rating:7}})});
          assert.equal(response.status,200);assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].rating,7);
          assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments,JSON.parse(savedCollections).privatePhotoComments);
        } finally {restore();}
      });
      await t.test('broken-image recovery remains available',async()=>{
        try {
          const broken=JSON.parse(savedCollections);broken.feeds.A[0].isBroken=true;
          fs.writeFileSync(jsonPath,JSON.stringify(broken));
          app.curatedCollections.A=structuredClone(savedRuntime);app.curatedCollections.A[0].isBroken=true;
          const view=await read(true);assert.equal(view.editable,true,'different query must not block recovery');
          const response=await fetch(origin+'/api/admin/photo-curation',{method:'PATCH',
            headers:{Origin:origin,'Content-Type':'application/json'},
            body:JSON.stringify({url:sourceUrl,capability:'curated-fields-v1',expected:view.expected,patch:{isBroken:false}})});
          assert.equal(response.status,200);assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].isBroken,false);
        } finally {restore();}
      });
      await t.test('new local reference remains eligible',async()=>{
        try {
          const noRef=JSON.parse(savedCollections);delete noRef.feeds.A[0].localReferenceId;
          fs.writeFileSync(jsonPath,JSON.stringify(noRef));
          app.curatedCollections.A=structuredClone(savedRuntime);delete app.curatedCollections.A[0].localReferenceId;
          const response=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{method:'POST',
            headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url:sourceUrl})});
          assert.equal(response.status,200,'different query must not block a new local reference');
          const reference=(await response.json()).reference;assert.ok(reference.id);
          assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].localReferenceId,reference.id);
          assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments,JSON.parse(savedCollections).privatePhotoComments);
        } finally {restore();}
      });
      await t.test('raw aliases and explicit-base provenance remain independent',async()=>{
        try {
          const cases=[
            [{id:google.id,url:legacy,baseUrl:sourceUrl},false,'a matching secondary raw alias vetoes'],
            [{id:google.id,url:legacy,baseUrl:sourceUrl+'=not-a-render-suffix'},true,'an unrelated secondary legacy alias cannot validate the lossy primary base'],
            [{id:google.id,url:legacy,baseUrl:'\u00a0'+sourceUrl,googleBaseUrl:'\u00a0'+sourceUrl},false,'an explicit normalized base still vetoes']
          ];
          for(const [row,editable,description] of cases){
            fs.writeFileSync(cache,JSON.stringify([row]));
            const view=await read(false);
            assert.equal(view.editable,editable,description);
            assert.doesNotMatch(JSON.stringify(view),/identityBaseVetoKey|identitySourceUrls|PRIVATE-SESSION/);
          }
          const queryUrl=sourceUrl+'?identity=other',withQuery=JSON.parse(savedCollections);
          withQuery.feeds.A[0].url=queryUrl;fs.writeFileSync(jsonPath,JSON.stringify(withQuery));
          app.curatedCollections.A=structuredClone(savedRuntime);app.curatedCollections.A[0].url=queryUrl;
          fs.writeFileSync(cache,source);
          const response=await fetch(origin+'/api/admin/photo-curation?url='+encodeURIComponent(queryUrl),{headers:{Origin:origin}});
          assert.equal(response.status,200);
          assert.equal((await response.json()).editable,false,'same-query raw render variant still vetoes');
        } finally {restore();fs.writeFileSync(cache,source);}
      });
      await t.test('secondary retained media alias vetoes recovery and preparation',async()=>{
        try {
          const broken=JSON.parse(savedCollections);broken.feeds.A[0].isBroken=true;
          fs.writeFileSync(jsonPath,JSON.stringify(broken));
          app.curatedCollections.A=structuredClone(savedRuntime);app.curatedCollections.A[0].isBroken=true;
          fs.writeFileSync(cache,source);const reviewed=await read(true);
          assert.equal(reviewed.editable,true,'the distinct primary source permits review');
          fs.writeFileSync(cache,JSON.stringify([{id:google.id,url:legacy,mediaFile:{baseUrl:sourceUrl}}]));
          const blocked=await read(true);assert.equal(blocked.editable,false,'a retained secondary alias vetoes recovery');
          const response=await fetch(origin+'/api/admin/photo-curation',{method:'PATCH',
            headers:{Origin:origin,'Content-Type':'application/json'},
            body:JSON.stringify({url:sourceUrl,capability:'curated-fields-v1',expected:reviewed.expected,patch:{isBroken:false}})});
          assert.equal(response.status,409);assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].isBroken,true);
          const noRef=JSON.parse(savedCollections);delete noRef.feeds.A[0].localReferenceId;
          fs.writeFileSync(jsonPath,JSON.stringify(noRef));const before=fs.readFileSync(jsonPath);
          app.curatedCollections.A=structuredClone(savedRuntime);delete app.curatedCollections.A[0].localReferenceId;
          const prepare=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{method:'POST',
            headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url:sourceUrl})});
          assert.equal(prepare.status,409,'a retained secondary alias vetoes a new reference');
          assert.deepEqual(fs.readFileSync(jsonPath),before);
        } finally {restore();fs.writeFileSync(cache,source);}
      });
      await t.test('a forged cache field cannot suppress a base-only veto or grant external edits',async()=>{
        try {
          const broken=JSON.parse(savedCollections);broken.feeds.A[0].isBroken=true;
          fs.writeFileSync(jsonPath,JSON.stringify(broken));
          app.curatedCollections.A=structuredClone(savedRuntime);app.curatedCollections.A[0].isBroken=true;
          fs.writeFileSync(cache,source);const reviewed=await read(true);
          assert.equal(reviewed.editable,true);
          const raw=JSON.stringify([{id:google.id,url:sourceUrl+'=opaque',identityBaseVetoKey:''}]);
          fs.writeFileSync(cache,raw);
          const [row]=actualRequire('./services/googlePhotos.js').getCachedMediaItemsForIdentity({includeSourceAliases:true});
          const {GOOGLE_IDENTITY_BASE_VETO,sameGoogleSource}=actualRequire('./domain/googlePhotoProxy.js');
          assert.equal(sameGoogleSource(sourceUrl,row.identitySourceUrls[0]),false,'only the derived base can veto');
          assert.equal(row[GOOGLE_IDENTITY_BASE_VETO],sourceUrl,'JSON cannot forge the private observation');
          assert.equal((await read(true)).editable,false);
          const response=await fetch(origin+'/api/admin/photo-curation',{method:'PATCH',
            headers:{Origin:origin,'Content-Type':'application/json'},
            body:JSON.stringify({url:sourceUrl,capability:'curated-fields-v1',expected:reviewed.expected,patch:{isBroken:false}})});
          assert.equal(response.status,409);assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].isBroken,true);
          const noRef=JSON.parse(savedCollections);delete noRef.feeds.A[0].localReferenceId;
          fs.writeFileSync(jsonPath,JSON.stringify(noRef));const before=fs.readFileSync(jsonPath);
          app.curatedCollections.A=structuredClone(savedRuntime);delete app.curatedCollections.A[0].localReferenceId;
          const prepare=await fetch(origin+'/api/admin/manual-feeds/prepare-local-selection',{method:'POST',
            headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({scope:'local:A',url:sourceUrl})});
          assert.equal(prepare.status,409);assert.deepEqual(fs.readFileSync(jsonPath),before);
          const withoutLocal=JSON.parse(savedCollections);withoutLocal.feeds.A=[];
          fs.writeFileSync(jsonPath,JSON.stringify(withoutLocal));app.curatedCollections.A=[];
          const external=await read(true);assert.equal(external.editable,false);assert.equal(external.legacyEditable,false);
          assert.equal(fs.readFileSync(cache,'utf8'),raw);
        } finally {restore();fs.writeFileSync(cache,source);}
      });
      assert.equal(fs.readFileSync(cache,'utf8'),source);assert.equal(providerCalls,0);
    } finally {restore();fs.writeFileSync(cache,savedCache);}
  });
  const codec=actualRequire('./config/collectionsCodec.js');
  const normalize=feeds=>Object.fromEntries(Object.entries(feeds).map(([pool,rows])=>[pool,app.tagPhotosWithKeywords(rows,pool==='Cosmic Space')]));
  const options={jsonPath,collections:app.curatedCollections,normalizeFeeds:normalize};
  const snapshot=codec.readPhotoCuration({...options,url:'__local_collection_check__'}).snapshot;
  assert.deepEqual(codec.occurrenceRuntimeFeeds(app.curatedCollections,normalize),codec.occurrenceRuntimeFeeds(snapshot.feeds,normalize),'synthetic runtime and saved collections agree');
  const cacheRows=actualRequire('./services/googlePhotos.js').getCachedMediaItemsForIdentity({requireUnambiguousDocument:true,preserveMembership:true,includeSourceAliases:true});
  assert.ok(actualRequire('./domain/photoLinks.js').observePhotoLinkSources(local,google,{local:{status:'available',collections:app.curatedCollections},google:{status:'available',items:cacheRows}}),'both synthetic source references resolve');
  const cleanLocal=fs.readFileSync(jsonPath,'utf8');
  const idProperty=`"localReferenceId":"${local.id}"`;
  const ambiguousLocal=cleanLocal.replace(idProperty,`"localReferenceId":"00000000-0000-4000-8000-000000000999",${idProperty}`);
  assert.notEqual(ambiguousLocal,cleanLocal);assert.deepEqual(JSON.parse(ambiguousLocal),JSON.parse(cleanLocal));
  fs.writeFileSync(jsonPath,ambiguousLocal);
  assert.equal((await request('POST','/preview',{local,google})).status,409,'ambiguous raw local identity is unavailable');
  assert.equal(fs.readFileSync(jsonPath,'utf8'),ambiguousLocal);fs.writeFileSync(jsonPath,cleanLocal);
  const cleanCache=fs.readFileSync(cache,'utf8');
  fs.writeFileSync(cache,JSON.stringify([{id:google.id,googlePickerSessionId:'PRIVATE-SESSION',url:'/api/google-photos/media/different-id'}]));
  assert.equal((await request('POST','/preview',{local,google})).status,409,'conflicting raw Google alias is unavailable');
  fs.writeFileSync(cache,cleanCache);
  const preview=await request('POST','/preview',{local,google});assert.equal(preview.status,200);
  assert.deepEqual(preview.body.descriptions,{local:{title:'Fixture',pool:'A'},google:{title:'Untitled photo'}});
  const input={link:{id:linkId,local,google,sourcePairFingerprint:preview.body.sourcePairFingerprint},
    expected:preview.body.revision,localExpected:preview.body.localExpected,googleExpected:preview.body.googleExpected};
  const linked=await request('POST','',input);assert.equal(linked.status,201);assert.equal(linked.body.status,'created');
  const saved=JSON.parse(fs.readFileSync(jsonPath));
  assert.deepEqual(saved.feeds,initial.feeds);assert.deepEqual(saved.privatePhotoComments,initial.privatePhotoComments);
  assert.doesNotMatch(JSON.stringify([preview.body,linked.body]),/PRIVATE-NOTE|PRIVATE-SESSION|fixture\.invalid/);
  const status=await request('GET','/'+linkId+'/status');assert.equal(status.body.status,'observed');
  assert.deepEqual(status.body.descriptions,{local:{title:'Fixture',pool:'A'},google:{title:'Untitled photo'}});
  assert.doesNotMatch(JSON.stringify(status.body),/PRIVATE-NOTE|PRIVATE-SESSION|fixture\.invalid/);
  const beforeSavedReview=fs.readFileSync(jsonPath), cacheBeforeSavedReview=fs.readFileSync(cache);
  const savedReview=await request('POST','/'+linkId+'/review',{expected:linked.body.revision});
  assert.equal(savedReview.status,200);assert.equal(savedReview.body.capability,'photo-link-saved-review-v1');
  assert.deepEqual(savedReview.body.previews,{local:sourceUrl,google:'/api/google-photos/media/'+google.id+'?w=2560&h=1440'});
  assert.doesNotMatch(JSON.stringify(savedReview.body),/PRIVATE-NOTE|PRIVATE-SESSION/);
  assert.deepEqual(fs.readFileSync(jsonPath),beforeSavedReview);assert.deepEqual(fs.readFileSync(cache),cacheBeforeSavedReview);
  await t.test('explicit score comparison reads each saved source through the assembled owner', async () => {
    const collectionBefore=fs.readFileSync(jsonPath),cacheBefore=fs.readFileSync(cache);
    try {
      const divergence=JSON.parse(collectionBefore);divergence.feeds.A[0].rating=9;fs.writeFileSync(jsonPath,JSON.stringify(divergence));
      const divergentBytes=fs.readFileSync(jsonPath),cacheBeforeRefusal=fs.readFileSync(cache);
      const inconsistent=await request('POST','/'+linkId+'/compare-scores',{expected:linked.body.revision});
      assert.equal(inconsistent.status,409);assert.doesNotMatch(inconsistent.raw,/scores/);
      assert.deepEqual(fs.readFileSync(jsonPath),divergentBytes);assert.deepEqual(fs.readFileSync(cache),cacheBeforeRefusal);
      fs.writeFileSync(jsonPath,collectionBefore);
      for (const [rating,expected] of [[undefined,{state:'unrated',value:null}],[4,{state:'scored',value:4}],['4',{state:'unknown',value:null}]]) {
        const row={id:google.id,googlePickerSessionId:'PRIVATE-SESSION'};
        if(rating!==undefined) row.rating=rating;
        fs.writeFileSync(cache,JSON.stringify([row]));const cacheBeforeRead=fs.readFileSync(cache);
        const result=await request('POST','/'+linkId+'/compare-scores',{expected:linked.body.revision});
        assert.deepEqual(fs.readFileSync(cache),cacheBeforeRead,'comparison leaves the cache bytes unchanged');
        assert.equal(result.status,200);
        assert.deepEqual(result.body.scores,{local:{state:'scored',value:6},google:expected});
        assert.deepEqual(result.body.descriptions,{local:{title:'Fixture',pool:'A'},google:{title:'Untitled photo'}});
        assert.doesNotMatch(result.raw,/PRIVATE-NOTE|PRIVATE-SESSION|fixture\.invalid|api\/google|previews|sourcePairFingerprint/);
        assert.deepEqual(fs.readFileSync(jsonPath),collectionBefore);
      }
      fs.writeFileSync(cache,'[{"id":"synthetic-google","googlePickerSessionId":"old","googlePickerSessionId":"new"}]');
      const ambiguousBytes=fs.readFileSync(cache);
      const ambiguous=await request('POST','/'+linkId+'/compare-scores',{expected:linked.body.revision});
      assert.equal(ambiguous.status,503);assert.doesNotMatch(ambiguous.raw,/scores|PRIVATE/);
      assert.deepEqual(fs.readFileSync(cache),ambiguousBytes);assert.deepEqual(fs.readFileSync(jsonPath),collectionBefore);
    } finally {fs.writeFileSync(cache,cacheBefore);}
    assert.deepEqual(fs.readFileSync(jsonPath),collectionBefore);assert.equal(providerCalls,0);
  });
  await t.test('the assembled owner compares the exact local reference when addresses match', async () => {
    const before=fs.readFileSync(jsonPath),runtime=app.curatedCollections.A,rowsBefore=runtime.slice();
    const second={source:'local',id:'00000000-0000-4000-8000-000000000707'};
    const secondId='00000000-0000-4000-8000-000000000808';
    const row={url:sourceUrl,title:'Second fixture',rating:8,localReferenceId:second.id};
    try {
      const document=JSON.parse(before);document.feeds.A.push(row);fs.writeFileSync(jsonPath,JSON.stringify(document));
      runtime.push(...app.tagPhotosWithKeywords([row],false));
      const preview=await request('POST','/preview',{local:second,google});assert.equal(preview.status,200);
      const saved=await request('POST','',{link:{id:secondId,local:second,google,sourcePairFingerprint:preview.body.sourcePairFingerprint},
        expected:preview.body.revision,localExpected:preview.body.localExpected,googleExpected:preview.body.googleExpected});
      assert.equal(saved.status,201);const beforeReads=fs.readFileSync(jsonPath);
      const first=await request('POST','/'+linkId+'/compare-scores',{expected:saved.body.revision});
      const other=await request('POST','/'+secondId+'/compare-scores',{expected:saved.body.revision});
      assert.equal(first.status,200);assert.equal(other.status,200);
      assert.equal(first.body.descriptions.local.title,'Fixture');assert.equal(first.body.scores.local.value,6);
      assert.equal(other.body.descriptions.local.title,'Second fixture');assert.equal(other.body.scores.local.value,8);
      assert.deepEqual(fs.readFileSync(jsonPath),beforeReads);assert.equal(providerCalls,0);
    } finally {runtime.splice(0,runtime.length,...rowsBefore);fs.writeFileSync(jsonPath,before);}
  });
  fs.writeFileSync(cache,'[{"id":"synthetic-google","googlePickerSessionId":"old","googlePickerSessionId":"new"}]');
  assert.equal((await request('POST','/'+linkId+'/review',{expected:linked.body.revision})).status,503);
  const unavailable=await request('POST','/preview',{local,google});assert.equal(unavailable.status,503);
  assert.equal((await request('GET','/'+linkId+'/status')).body.status,'needs-review');
  assert.equal((await request('GET')).body.links.length,1);
  const beforeUnlink=fs.readFileSync(jsonPath,'utf8');
  const ambiguousBeforeUnlink=beforeUnlink.replace(idProperty,`"localReferenceId":"00000000-0000-4000-8000-000000000999",${idProperty}`);
  assert.notEqual(ambiguousBeforeUnlink,beforeUnlink);fs.writeFileSync(jsonPath,ambiguousBeforeUnlink);
  const removed=await request('DELETE','/'+linkId,{expected:linked.body.revision});assert.equal(removed.status,200);
  assert.ok(fs.readFileSync(jsonPath,'utf8').includes(`"localReferenceId":"00000000-0000-4000-8000-000000000999",${idProperty}`),'unlink preserves the ambiguous raw source');
  const after=JSON.parse(fs.readFileSync(jsonPath));
  assert.deepEqual(after.feeds,initial.feeds);assert.deepEqual(after.privatePhotoComments,initial.privatePhotoComments);
  assert.deepEqual(after.privateObservationLinks.links,[]);assert.equal(providerCalls,0);

  let retainedFeeds = [];
  await t.test('explicit links preserve shared feed references and source-owned metadata', async t => {
    const {randomUUID} = require('node:crypto');
    const directory = process.env.LUMINA_MANUAL_FEEDS_DIR;
    if (!fs.existsSync(directory)) fs.mkdirSync(directory,{mode:0o700});
    const otherGoogle = {source:'google',id:'synthetic-other'};
    const comments = {version:1,entries:{
      ['url:'+sourceUrl]:'LOCAL-PRIVATE-NOTE',
      ['google:'+google.id]:'GOOGLE-PRIVATE-NOTE',
      ['google:'+otherGoogle.id]:'OTHER-PRIVATE-NOTE'
    }};
    fs.writeFileSync(jsonPath,JSON.stringify({...after,privatePhotoComments:comments}));
    const cacheRows = [
      {id:google.id,googlePickerSessionId:'PRIVATE-SESSION',title:'Fixture',rating:2,googleBaseUrl:'https://fixture.invalid/google-old'},
      {id:otherGoogle.id,googlePickerSessionId:'OTHER-SESSION',title:'Fixture',rating:9,googleBaseUrl:'https://fixture.invalid/other'}
    ];
    fs.writeFileSync(cache,JSON.stringify(cacheRows));
    const sourceBefore = JSON.parse(fs.readFileSync(jsonPath)), cacheBefore = fs.readFileSync(cache);
    const observedGoogleAliases = () => actualRequire('./services/googlePhotos.js')
      .getCachedMediaItemsForIdentity({requireUnambiguousDocument:true,preserveMembership:true,includeSourceAliases:true})
      .find(row=>row.id===google.id)?.identitySourceUrls;
    assert.deepEqual(observedGoogleAliases(),['https://fixture.invalid/google-old']);
    const manual = async (method,suffix='',body) => {
      const response = await fetch(origin+'/api/admin/manual-feeds'+suffix,{method,headers:{Origin:origin,
        ...(body === undefined ? {} : {'Content-Type':'application/json'})},
        ...(body === undefined ? {} : {body:JSON.stringify(body)})});
      return {status:response.status,body:await response.json()};
    };
    const inputs = [
      {requestId:randomUUID(),name:'First shared fixture',members:[local,google]},
      {requestId:randomUUID(),name:'Second shared fixture',members:[local,otherGoogle]}
    ];
    for (const input of inputs) {
      const preview = await manual('POST','/preview',input);
      assert.equal(preview.status,200);assert.equal(preview.body.canCreate,true);
      const created = await manual('POST','',{...input,expected:preview.body.revision});
      assert.equal(created.status,201);assert.equal(created.body.playbackEnabled,false);
      retainedFeeds.push({id:created.body.id,name:input.name,members:input.members});
    }
    const inspectFeeds = () => Promise.all(retainedFeeds.map(async feed => {
      const result = await manual('GET','/'+feed.id);
      assert.equal(result.status,200);assert.equal(result.body.name,feed.name);
      assert.equal(result.body.playbackEnabled,false);
      assert.deepEqual(result.body.members.map(member=>member.reference),feed.members);
      assert.ok(result.body.members.every(member=>member.status==='resolved'));
    }));
    const checkNotes = async () => {
      for (const [url,expected] of [
        [sourceUrl,'LOCAL-PRIVATE-NOTE'],
        ['/api/google-photos/media/'+google.id+'?w=2560&h=1440','GOOGLE-PRIVATE-NOTE'],
        ['/api/google-photos/media/'+otherGoogle.id+'?w=2560&h=1440','OTHER-PRIVATE-NOTE']
      ]) {
        const response=await fetch(origin+'/api/admin/photo-comment?url='+encodeURIComponent(url),{headers:{Origin:origin}});
        assert.equal(response.status,200);
        assert.equal((await response.json()).comment,expected);
      }
    };
    await checkNotes();
    await inspectFeeds();
    const preview = await request('POST','/preview',{local,google});
    assert.equal(preview.status,200);
    const assertion = {id:randomUUID(),local,google,sourcePairFingerprint:preview.body.sourcePairFingerprint};
    const saved = await request('POST','',{link:assertion,expected:preview.body.revision,
      localExpected:preview.body.localExpected,googleExpected:preview.body.googleExpected});
    assert.equal(saved.status,201);
    assert.deepEqual((await request('GET')).body.links.map(item=>item.google),[google],
      'equal titles do not create another link');
    await inspectFeeds();
    let snapshot=JSON.parse(fs.readFileSync(jsonPath));
    assert.deepEqual(snapshot.feeds,sourceBefore.feeds);
    assert.deepEqual(snapshot.privatePhotoComments,comments);
    await checkNotes();
    assert.deepEqual(fs.readFileSync(cache),cacheBefore);

    await t.test('guarded source edits preserve the link and both feed memberships', async () => {
      const readLinks = () => actualRequire('./services/photoLinks.js').createPhotoLinksStore({jsonPath}).read();
      const linkedBeforeEdits = readLinks();
      assert.equal(linkedBeforeEdits.links.length,1);
      assert.equal(linkedBeforeEdits.links[0].id,assertion.id);
      const googleUrl = '/api/google-photos/media/'+google.id+'?w=2560&h=1440';
      const readNote = async url => {
        const response=await fetch(origin+'/api/admin/photo-comment?url='+encodeURIComponent(url),{headers:{Origin:origin}});
        assert.equal(response.status,200);
        return response.json();
      };
      const saveNote = async (url,comment) => {
        const observed=await readNote(url);
        const response=await fetch(origin+'/api/admin/photo-comment',{method:'PUT',headers:{Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({url,comment,expected:observed.comment,generation:observed.generation})});
        assert.equal(response.status,200);
        assert.equal((await response.json()).comment,comment);
      };
      const saveRating = async rating => {
        const observed=await fetch(origin+'/api/admin/photo-curation?url='+encodeURIComponent(sourceUrl),{headers:{Origin:origin}});
        assert.equal(observed.status,200);
        const current=await observed.json();
        assert.equal(current.editable,true);
        const response=await fetch(origin+'/api/admin/photo-curation',{method:'PATCH',headers:{Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({url:sourceUrl,patch:{rating},expected:current.expected,capability:'curated-fields-v1'})});
        assert.equal(response.status,200);
        assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].rating,rating);
      };

      await saveNote(sourceUrl,'LOCAL-PRIVATE-UPDATED');
      assert.deepEqual(readLinks(),linkedBeforeEdits,'local note save preserves the saved link');
      assert.equal((await readNote(googleUrl)).comment,'GOOGLE-PRIVATE-NOTE');
      await inspectFeeds();
      await saveNote(googleUrl,'GOOGLE-PRIVATE-UPDATED');
      assert.equal((await readNote(sourceUrl)).comment,'LOCAL-PRIVATE-UPDATED');
      assert.deepEqual(readLinks(),linkedBeforeEdits,'Google note save preserves the saved link');
      assert.equal(JSON.parse(fs.readFileSync(jsonPath)).feeds.A[0].rating,6);
      await inspectFeeds();
      await saveRating(8);
      assert.equal((await readNote(sourceUrl)).comment,'LOCAL-PRIVATE-UPDATED');
      assert.equal((await readNote(googleUrl)).comment,'GOOGLE-PRIVATE-UPDATED');
      assert.equal((await readNote('/api/google-photos/media/'+otherGoogle.id+'?w=2560&h=1440')).comment,'OTHER-PRIVATE-NOTE');
      assert.equal((await request('GET','/'+assertion.id+'/status')).body.status,'observed');
      assert.deepEqual(readLinks(),linkedBeforeEdits,'local rating save preserves the saved link');
      assert.deepEqual(fs.readFileSync(cache),cacheBefore,'local rating does not change the Google source');
      await inspectFeeds();
      await saveRating(6);
      await saveNote(sourceUrl,'LOCAL-PRIVATE-NOTE');
      await saveNote(googleUrl,'GOOGLE-PRIVATE-NOTE');
      await checkNotes();await inspectFeeds();
      assert.deepEqual(readLinks(),linkedBeforeEdits);
      assert.equal((await request('GET','/'+assertion.id+'/status')).body.status,'observed');
      assert.equal(providerCalls,0);
    });

    // A synthetic provider URL refresh retains the source ID and session; it proves no image identity.
    cacheRows[0].googleBaseUrl='https://fixture.invalid/google-new';
    fs.writeFileSync(cache,JSON.stringify(cacheRows));
    const refreshedCache=fs.readFileSync(cache);
    assert.deepEqual(observedGoogleAliases(),['https://fixture.invalid/google-new']);
    assert.equal((await request('GET','/'+assertion.id+'/status')).body.status,'observed');
    await inspectFeeds();
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath)).privatePhotoComments,comments);
    await checkNotes();
    const removed = await request('DELETE','/'+assertion.id,{expected:saved.body.revision});
    assert.equal(removed.status,200);
    snapshot=JSON.parse(fs.readFileSync(jsonPath));
    assert.deepEqual(snapshot.privateObservationLinks.links,[]);
    assert.deepEqual(snapshot.feeds,sourceBefore.feeds);
    assert.deepEqual(snapshot.privatePhotoComments,comments);
    await checkNotes();
    assert.deepEqual(fs.readFileSync(cache),refreshedCache);
    await inspectFeeds();

    // A changed source requires an explicit new assertion; unlink and create are separate.
    const firstPreview = await request('POST','/preview',{local,google});
    assert.equal(firstPreview.status,200);
    const firstLink = {id:randomUUID(),local,google,sourcePairFingerprint:firstPreview.body.sourcePairFingerprint};
    const firstInput = {link:firstLink,expected:firstPreview.body.revision,
      localExpected:firstPreview.body.localExpected,googleExpected:firstPreview.body.googleExpected};
    const firstSave = await request('POST','',firstInput);
    assert.equal(firstSave.status,201);

    cacheRows[0].googlePickerSessionId = 'CHANGED-SYNTHETIC-SESSION';
    fs.writeFileSync(cache,JSON.stringify(cacheRows));
    const changedCache = fs.readFileSync(cache);
    const changedStatus = await request('GET','/'+firstLink.id+'/status');
    assert.equal(changedStatus.body.status,'needs-review');
    const changedPreview = await request('POST','/preview',{local,google});
    assert.equal(changedPreview.status,200);
    assert.notEqual(changedPreview.body.sourcePairFingerprint,firstLink.sourcePairFingerprint);
    const nextId = randomUUID();
    const nextLink = {id:nextId,local,google,sourcePairFingerprint:changedPreview.body.sourcePairFingerprint};
    const duplicateInput = {link:nextLink,expected:changedPreview.body.revision,
      localExpected:changedPreview.body.localExpected,googleExpected:changedPreview.body.googleExpected};
    const beforeDuplicate = fs.readFileSync(jsonPath);
    const duplicate = await request('POST','',duplicateInput);
    assert.equal(duplicate.status,409);assert.equal(duplicate.body.code,'duplicate');
    assert.deepEqual(fs.readFileSync(jsonPath),beforeDuplicate);

    const explicitlyRemoved = await request('DELETE','/'+firstLink.id,{expected:firstSave.body.revision});
    assert.equal(explicitlyRemoved.status,200);assert.equal(explicitlyRemoved.body.status,'removed');
    assert.deepEqual((await request('GET')).body.links,[],'unlink leaves no link until a new assertion');
    const gapDocument = JSON.parse(fs.readFileSync(jsonPath));
    assert.deepEqual(gapDocument.feeds,sourceBefore.feeds);
    assert.deepEqual(gapDocument.privatePhotoComments,comments);
    assert.deepEqual(fs.readFileSync(cache),changedCache);
    await checkNotes();await inspectFeeds();
    const freshPreview = await request('POST','/preview',{local,google});
    assert.equal(freshPreview.status,200);
    const newInput = {link:{...nextLink,sourcePairFingerprint:freshPreview.body.sourcePairFingerprint},
      expected:freshPreview.body.revision,localExpected:freshPreview.body.localExpected,googleExpected:freshPreview.body.googleExpected};
    const wrongGoogleExpected = (newInput.googleExpected[0] === '0' ? '1' : '0') + newInput.googleExpected.slice(1);
    const beforeRefusal = fs.readFileSync(jsonPath);
    const staleInput = {...firstInput,link:{...firstLink,id:nextId},expected:freshPreview.body.revision};
    const stale = await request('POST','',staleInput);
    assert.equal(stale.status,409);assert.equal(stale.body.code,'source-changed');
    assert.deepEqual(fs.readFileSync(jsonPath),beforeRefusal);
    const refused = await request('POST','',{...newInput,googleExpected:wrongGoogleExpected});
    assert.equal(refused.status,409);assert.equal(refused.body.code,'source-changed');
    assert.deepEqual(fs.readFileSync(jsonPath),beforeRefusal);
    assert.deepEqual((await request('GET')).body.links,[],'a refused create does not restore the old link');

    const newSave = await request('POST','',newInput);
    assert.equal(newSave.status,201);assert.notEqual(newInput.link.id,firstLink.id);
    assert.equal((await request('GET','/'+nextId+'/status')).body.status,'observed');
    const beforeRetry = fs.readFileSync(jsonPath);
    const retry = await request('POST','',newInput);
    assert.equal(retry.status,200);assert.equal(retry.body.status,'existing');
    assert.deepEqual(fs.readFileSync(jsonPath),beforeRetry,'an identical deliberate retry leaves collection bytes unchanged');
    const afterRecovery = JSON.parse(beforeRetry);
    assert.deepEqual(afterRecovery.feeds,sourceBefore.feeds);
    assert.deepEqual(afterRecovery.privatePhotoComments,comments);
    assert.deepEqual(fs.readFileSync(cache),changedCache);
    assert.doesNotMatch(JSON.stringify([changedStatus.body,changedPreview.body,newSave.body]),
      /LOCAL-PRIVATE-NOTE|GOOGLE-PRIVATE-NOTE|CHANGED-SYNTHETIC-SESSION|fixture\.invalid/);
    await checkNotes();await inspectFeeds();
    const cleanupLink = await request('DELETE','/'+nextId,{expected:newSave.body.revision});
    assert.equal(cleanupLink.status,200);
    assert.deepEqual((await request('GET')).body.links,[]);
    assert.equal(providerCalls,0);
  });

  await t.test('a retained photo-link write is refused after the application stops', async () => {
    // Hold only this synthetic request before the real router, then stop its owner.
    const seeded = {...after, privateObservationLinks:{...after.privateObservationLinks,links:[input.link]}};
    fs.writeFileSync(jsonPath,JSON.stringify(seeded));
    const beforeStop = fs.readFileSync(jsonPath,'utf8');
    const layers = app.app._router.stack.filter(layer => String(layer.handle).includes('return photoLinkRouter(req, res, next)'));
    assert.equal(layers.length,1);
    const layer=layers[0], handler=layer.handle;
    let release, arrived;
    const held=new Promise(resolve=>{arrived=resolve;});
    layer.handle=(req,res,next)=>{release=()=>handler(req,res,next);arrived();};
    const pending=request('DELETE','/'+linkId,{expected:seeded.privateObservationLinks.revision});
    let timer;
    try { await Promise.race([held,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Synthetic route was not reached.')),5000);})]); }
    finally { clearTimeout(timer); }
    const stopping=app.stopServer();
    release();
    const afterStop=fs.readFileSync(jsonPath,'utf8');
    const [response,closed]=await Promise.allSettled([pending,stopping]);
    assert.equal(closed.status,'fulfilled','the disposable app stopped');
    assert.equal(app.server.listening,false,'the disposable listener closed');
    assert.equal(afterStop,beforeStop,'stopped application must not write the link document');
    assert.equal(fs.readFileSync(jsonPath,'utf8'),beforeStop,'teardown must not leave a delayed link write');
    if(response.status==='fulfilled') assert.equal(response.value.status,503);
    else {
      assert.equal(response.reason?.name,'TypeError');
      assert.match(response.reason.message,/^(fetch failed|terminated)$/);
    }
    // Reopen only after shutdown and the listener-close checks both succeed.
    assert.equal(retainedFeeds.length,2);
    const {openPrivateManualFeedStore}=actualRequire('./services/manualFeedStore.js');
    const reopened=openPrivateManualFeedStore(process.env.LUMINA_MANUAL_FEEDS_DIR,{existingOnly:true});
    assert.ok(reopened);
    try {
      for (const feed of retainedFeeds) assert.deepEqual(reopened.read(feed.id),
        {id:feed.id,name:feed.name,playbackEnabled:false,members:feed.members});
    } finally { reopened.close(); }
  });
});
