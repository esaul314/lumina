// Actual service/route I/O in disposable directories; never private config/providers.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {compileFunction}=require('node:vm'),{createRequire}=require('node:module');
const filename=path.join(__dirname,'googlePhotos.js');
const source=fs.readFileSync(filename,'utf8');
const bytes=Buffer.from('Fixture media bytes');
const digestOf=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
const oldImageDigest=digestOf('old-image');
const emptyReferenceInventory=callback=>callback({status:'available',complete:true,localIds:[],googleIds:[]});
function fixture(t,{envValues={},manualFeeds=false,nodeEnv='isolated-media-fixture',serviceSource=source,tokensState={accessToken:'fixture-access',expiry:Number.MAX_SAFE_INTEGER},onOpen=()=>{},disableDeadline=false,deadlineMs=40,ioEffects={},fsSafeImpl=null,persistImpl=()=>assert.fail('Unexpected credential write'),fetchImpl=async()=>({ok:true,arrayBuffer:async()=>bytes,headers:{get:()=> 'image/jpeg'}})}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-media-containment-'));
  const media=path.join(directory,'google_photos_media'),cache=path.join(directory,'google_photos_cache.json');
  fs.mkdirSync(media);fs.writeFileSync(cache,'[]');
  const calls=[],io=[],logs=[],warnings=[],errors=[],descriptors=new Map(),timers=new Set();
  const schedule=(fn,delay)=>{
    const scaled=delay===15000?deadlineMs:delay===60000?deadlineMs*4:delay;
    const timer=setTimeout(()=>{timers.delete(timer);fn();},disableDeadline && [15000,60000].includes(delay)?10000:scaled);
    timers.add(timer);return timer;
  };
  const cancel=timer=>{clearTimeout(timer);timers.delete(timer);};
  const inside=value=>{
    const resolved=typeof value==='number'?descriptors.get(value):path.resolve(value);
    assert.ok(resolved && (resolved===directory||resolved.startsWith(directory+path.sep)),'Fixture I/O escaped disposable root');
    return resolved;
  };
  const fixtureFs={...fs};
  for(const method of ['existsSync','lstatSync','readFileSync','writeFileSync','mkdirSync','unlinkSync','readdirSync','openSync','renameSync','linkSync','rmSync']){
    fixtureFs[method]=(...args)=>{
      const file=inside(args[0]);if(method==='renameSync'||method==='linkSync')inside(args[1]);io.push([method,file]);
      if(method==='openSync')onOpen(file,args[1]);
      const result=(ioEffects[method]??(perform=>perform()))(()=>fs[method](...args),...args);
      if(method==='openSync')descriptors.set(result,file);
      return result;
    };
  }
  fixtureFs.fstatSync=(fd,...args)=>{inside(fd);return fs.fstatSync(fd,...args);};
  fixtureFs.readSync=(fd,...args)=>{const file=inside(fd);io.push(['readSync',file]);return fs.readSync(fd,...args);};
  fixtureFs.ftruncateSync=(fd,length)=>{inside(fd);return fs.ftruncateSync(fd,length);};
  fixtureFs.closeSync=fd=>{inside(fd);try{return fs.closeSync(fd);}finally{descriptors.delete(fd);}};
  const moduleFixture={exports:{}},nativeRequire=createRequire(filename);
  compileFunction(serviceSource+'\n;tokens='+JSON.stringify(tokensState)+';',
    ['module','require','__dirname','process','fetch','console','setTimeout','clearTimeout'],{filename})(
    moduleFixture,name=>name==='fs'?fixtureFs:name==='@openclaw/fs-safe'&&fsSafeImpl?fsSafeImpl:name==='../config/env.js'
      ?{readEnvVar:key=>envValues[key]??'',persistEnvVars:persistImpl}:nativeRequire(name),
    __dirname,{env:{NODE_ENV:nodeEnv,LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache,...(manualFeeds?{LUMINA_MANUAL_FEEDS_DIR:directory}:{})}},
    (...args)=>{calls.push(args);return fetchImpl(...args);},
    {log:(...args)=>logs.push(args),warn:(...args)=>warnings.push(args),error:(...args)=>errors.push(args)},schedule,cancel);
  t.after(()=>{
    try{assert.equal(timers.size,0,'Content timers released');assert.equal(descriptors.size,0,'Owned descriptors released');}
    finally{timers.forEach(clearTimeout);descriptors.forEach((_file,fd)=>fs.closeSync(fd));fs.rmSync(directory,{recursive:true,force:true});}
  });
  return {...moduleFixture.exports,directory,media,cache,calls,io,logs,warnings,errors,descriptors,timers};
}


test('conditional Google curation keeps unrelated rows and rejects stale owners', async t => {
  const f=fixture(t), url='/api/google-photos/media/EDIT?w=2560&h=1440';
  const original={id:'EDIT',googleBaseUrl:'https://lh3.googleusercontent.com/private',rating:4,loved:false,custom:{keep:'value'}};
  const others=[42,'keep',[1,2],null,{id:'OTHER',googleBaseUrl:'https://lh3.googleusercontent.com/other'}];
  fs.writeFileSync(f.cache,JSON.stringify([original,...others]));
  const observed=f.observeCachedPhotoCuration(url);
  assert.equal(observed.current.owner,'google');assert.equal(observed.current.editable,true);
  assert.equal(observed.current.occurrences[0].savedScore,4);
  assert.doesNotMatch(JSON.stringify(observed.current),/private|googleBaseUrl/);
  const payload={url,capability:'curated-fields-v1',expected:observed.current.expected,patch:{rating:7,loved:true}};
  const generation=require('../config/atomicFile.js').getMutationGeneration();
  const saved=f.commitCachedPhotoCuration(payload);
  assert.notEqual(require('../config/atomicFile.js').getMutationGeneration(),generation,'Google-cache writes invalidate a local batch guard');
  assert.equal(saved.current.occurrences[0].savedScore,7);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[{...original,rating:7,loved:true},...others]);
  const writes=f.io.filter(([op])=>op==='renameSync').length;
  assert.equal(f.commitCachedPhotoCuration(payload).current.occurrences[0].membership,'true');
  assert.equal(f.io.filter(([op])=>op==='renameSync').length,writes,'identical retry does not rewrite');
  const changed=[{...original,rating:4,googleBaseUrl:'https://lh3.googleusercontent.com/new'},...others];
  fs.writeFileSync(f.cache,JSON.stringify(changed));
  assert.equal(f.commitCachedPhotoCuration(payload).current.conflict,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),changed);
  assert.equal(f.calls.length,0,'curation never contacts a provider');
});

test('conditional Google curation refuses ambiguous, pending or lossy cache evidence', t => {
  const f=fixture(t), url='/api/google-photos/media/EDIT?w=2560&h=1440';
  const row={id:'EDIT',googleBaseUrl:'https://lh3.googleusercontent.com/image',rating:4};
  const unavailable=raw=>{
    fs.writeFileSync(f.cache,raw);
    assert.throws(()=>f.observeCachedPhotoCuration(url));
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
  };
  unavailable(JSON.stringify([row,{...row}]));
  unavailable(JSON.stringify([row,{id:'OTHER',url:'/api/google-photos/media/EDIT'}]));
  unavailable(JSON.stringify([row,{id:'OTHER',googleBaseUrl:row.googleBaseUrl}]));
  unavailable('[{"id":"EDIT","rating":4},{"id":"OTHER","x":1e999}]');
  unavailable('[{"id":"EDIT","rating":4,"rating":5}]');
  const pending={...row,__luminaGoogleSourceUndoV1:{private:'receipt'}};
  fs.writeFileSync(f.cache,JSON.stringify([pending]));
  const observed=f.observeCachedPhotoCuration(url);
  assert.equal(observed.current.editable,false);
  assert.doesNotMatch(JSON.stringify(observed.current),/receipt/);
  const result=f.commitCachedPhotoCuration({url,capability:'curated-fields-v1',expected:observed.current.expected,patch:{rating:7}});
  assert.equal(result.current.conflict,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[pending]);
});

test('conditional Google curation never writes in test mode', t => {
  const f=fixture(t,{nodeEnv:'test'}), url='/api/google-photos/media/EDIT?w=2560&h=1440';
  const raw=JSON.stringify([{id:'EDIT',googleBaseUrl:'https://lh3.googleusercontent.com/image',rating:4}]);
  fs.writeFileSync(f.cache,raw);
  const expected=f.observeCachedPhotoCuration(url).current.expected;
  assert.throws(()=>f.commitCachedPhotoCuration({url,capability:'curated-fields-v1',expected,patch:{rating:7}}),/disabled in test mode/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
});

test('conditional Google curation confirms a rename with a lost acknowledgement without rewriting', t => {
  let renames=0;
  const f=fixture(t,{ioEffects:{renameSync:perform=>{renames++;perform();throw new Error('injected acknowledgement failure');}}});
  const url='/api/google-photos/media/EDIT?w=2560&h=1440';
  fs.writeFileSync(f.cache,JSON.stringify([{id:'EDIT',googleBaseUrl:'https://lh3.googleusercontent.com/image',rating:4}]));
  const expected=f.observeCachedPhotoCuration(url).current.expected;
  const payload={url,capability:'curated-fields-v1',expected,patch:{rating:8}};
  assert.throws(()=>f.commitCachedPhotoCuration(payload),/not confirmed/);
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0].rating,8);
  assert.equal(f.commitCachedPhotoCuration(payload).current.occurrences[0].savedScore,8);
  assert.equal(renames,1,'confirmation performs no second rename');
});

test('Google refresh rejects malformed success without poisoning the in-memory grant',async t=>{
  const exposed=source+'\nmodule.exports.fixtureRefresh=refreshAccessToken; module.exports.fixtureTokens=()=>({...tokens});';
  const initial={accessToken:'previous-access',refreshToken:'fixture-refresh',expiry:1234};
  const invalid=[null,{}, {expires_in:60}, {access_token:'new'},
    {access_token:'',expires_in:60}, {access_token:'bad\nheader',expires_in:60},
    {access_token:'new',expires_in:0}, {access_token:'new',expires_in:null},
    {access_token:'new',expires_in:'invalid'}, {access_token:'new',expires_in:1e100},
    {access_token:'new',expires_in:60,token_type:'not-bearer'}];
  for(const [index,payload] of invalid.entries()) await t.test(`invalid response ${index+1}`,async t=>{
    let attempts=0;
    const f=fixture(t,{serviceSource:exposed,tokensState:initial,fetchImpl:async()=>({ok:true,json:async()=>
      ++attempts===1?payload:{access_token:'new-access',expires_in:60,token_type:'Bearer'}})});
    await assert.rejects(f.fixtureRefresh(),/Google token refresh response was invalid/);
    assert.deepEqual(f.fixtureTokens(),initial);
    const now=Date.now();assert.equal(await f.fixtureRefresh(),'new-access');
    assert.equal(f.fixtureTokens().refreshToken,'fixture-refresh');
    assert.ok(f.fixtureTokens().expiry>=now+60000);
    assert.equal(attempts,2);
  });
});

test('recovery review reads bounded cache IDs without repair or provider access', t=>{
  const f=fixture(t);
  fs.writeFileSync(f.cache,JSON.stringify([{id:'KNOWN',googleBaseUrl:'https://lh3.googleusercontent.com/fixture'},
    {id:'KNOWN',googleBaseUrl:'https://lh3.googleusercontent.com/duplicate'}]));
  assert.deepEqual([...f.getRecoveryReviewCacheIds()],['KNOWN']);
  fs.writeFileSync(f.cache,'{malformed');
  assert.throws(()=>f.getRecoveryReviewCacheIds());
  fs.writeFileSync(f.cache,JSON.stringify([{id:'KNOWN'},{id:null}]));
  assert.throws(()=>f.getRecoveryReviewCacheIds());
  fs.unlinkSync(f.cache);assert.throws(()=>f.getRecoveryReviewCacheIds());
  assert.equal(f.calls.length,0);
  assert.equal(f.io.filter(([op])=>['writeFileSync','renameSync','unlinkSync'].includes(op)).length,0);
});

test('non-mock media lazy download preserves content type and caches bytes',async t=>{
  const payload=Buffer.from('mocked-png-bytes');
  const f=fixture(t,{fetchImpl:async url=>{
    assert.match(url,/^https:\/\/lh3\.googleusercontent\.com\/content/);
    return {ok:true,headers:{get:()=> 'image/png'},arrayBuffer:async()=>payload};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'test-non-mock-id',googleBaseUrl:'https://lh3.googleusercontent.com/content',mimeType:'image/png'}]));
  const result=await f.fetchMediaItemBytes('test-non-mock-id');
  assert.deepEqual(result.buffer,payload);assert.equal(result.contentType,'image/png');
  assert.deepEqual(fs.readFileSync(path.join(f.media,'test-non-mock-id.jpg')),payload);
  assert.equal(f.calls.length,1);
});

test('proxy service refuses traversal before cache/network and leaves outside sentinel unread',async t=>{
  const f=fixture(t),sentinel=path.join(f.directory,'outside.jpg');
  fs.writeFileSync(sentinel,'Outside secret fixture');
  await assert.rejects(f.fetchMediaItemBytes('../outside'),/Invalid Google Photos media id/);
  assert.equal(f.calls.length,0);
  assert.equal(f.io.filter(([method,file])=>method==='readFileSync' && file===sentinel).length,0);
  assert.equal(fs.readFileSync(sentinel,'utf8'),'Outside secret fixture');
});

test('Picker lifecycle diagnostic privacy: service messages omit identifiers', async t => {
  const session = 'PRIVATE_FIXTURE_SESSION', detail = 'PRIVATE_PROVIDER_DETAIL';
  const failure = new Error(`${session}: ${detail}`);
  const f = fixture(t, { fetchImpl: async () => { throw failure; } });
  const effects = [];
  await f.syncGoogleAlbum(session, {
    listMediaItems: async () => ({ mediaItems: [] }),
    readCache: () => [],
    writeCache: items => effects.push(['write', items.length]),
    cleanMediaFiles: items => effects.push(['clean', items.length]),
    downloadMediaItems: async () => { throw failure; }
  });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.getPickerSession(session), error => error === failure);
  assert.equal(await f.deletePickerSession(session), false);

  const diagnostics = JSON.stringify([...f.logs, ...f.warnings, ...f.errors]);
  assert.ok(!diagnostics.includes(session), 'session identifier stays out of diagnostics');
  assert.ok(!diagnostics.includes(detail), 'provider details stay out of diagnostics');
  assert.match(diagnostics, /incoming=0/);
  assert.match(diagnostics, /failed|error/i);
  assert.deepEqual(effects, [['write', 0], ['clean', 0]]);
  for (const value of [null, undefined]) {
    const unavailable = fixture(t, { fetchImpl: async () => { throw value; } });
    await assert.rejects(unavailable.getPickerSession(session), error => error === value);
    assert.equal(await unavailable.deletePickerSession(session), false);
  }
  const exposing = source.replace('module.exports = {', 'module.exports = { refreshCachedMediaItem,');
  const missing = fixture(t, { serviceSource: exposing, fetchImpl: async () => ({
    ok: true, json: async () => ({ mediaItems: [] })
  }) });
  const rows = [{ id: 'ROW', googlePickerSessionId: session, googleBaseUrl: 'https://lh3.googleusercontent.com/image' }];
  fs.writeFileSync(missing.cache, JSON.stringify(rows));
  await assert.rejects(missing.refreshCachedMediaItem('ROW'), error =>
    /no longer present/.test(error.message) && !error.message.includes(session));
  assert.deepEqual(JSON.parse(fs.readFileSync(missing.cache, 'utf8')), rows);
});

test('successful background download does not log its media identifier',async t=>{
  const f=fixture(t),id='PRIVATE_FIXTURE_MEDIA_ID';
  await f.downloadSyncMediaItems([{id,googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  assert.deepEqual(fs.readFileSync(path.join(f.media,id+'.jpg')),bytes);assert.equal(f.calls.length,1);
  assert.match(JSON.stringify(f.logs),/Starting background download of 1/);
  assert.doesNotMatch(JSON.stringify(f.logs),/PRIVATE_FIXTURE_MEDIA_ID/);
});

test('cleanup and failed-download diagnostics omit private media details',async t=>{
  const id='PRIVATE_MEDIA_ID',detail='PRIVATE_PROVIDER_DETAIL',privateValues=/PRIVATE_MEDIA_ID|PRIVATE_PROVIDER_DETAIL/;
  const diagnostics=f=>JSON.stringify([...f.logs,...f.warnings,...f.errors]);
  await t.test('successful cleanup hides the deleted filename',t=>{
    const f=fixture(t),orphan=path.join(f.media,id+'.jpg'),kept=path.join(f.media,'kept.jpg');
    fs.writeFileSync(orphan,bytes);fs.writeFileSync(kept,bytes);
    f.cleanOrphanedMediaFiles([{id:'kept'}]);
    assert.equal(fs.existsSync(orphan),false);assert.deepEqual(fs.readFileSync(kept),bytes);
    assert.match(diagnostics(f),/deleted/i);assert.doesNotMatch(diagnostics(f),privateValues);
  });
  await t.test('cleanup failure hides paths and remains best-effort',t=>{
    [new Error(id+' '+detail),null,undefined].forEach(failure=>{
      const f=fixture(t,{ioEffects:{unlinkSync:()=>{throw failure;}}});
      const orphan=path.join(f.media,id+'.jpg');fs.writeFileSync(orphan,bytes);
      assert.doesNotThrow(()=>f.cleanOrphanedMediaFiles([]));assert.equal(fs.existsSync(orphan),true);
      assert.match(diagnostics(f),/failed/i);assert.doesNotMatch(diagnostics(f),privateValues);
    });
  });
  await t.test('token refresh failure hides provider details and allows a later item',async t=>{
    let refreshes=0;
    const f=fixture(t,{tokensState:{accessToken:'expired',refreshToken:'fixture-refresh',expiry:0},
      fetchImpl:async url=>{
        if(String(url)==='https://oauth2.googleapis.com/token') {
          if(++refreshes===1)throw new Error(id+' '+detail);
          return {ok:true,json:async()=>({access_token:'fixture-new-access',expires_in:3600})};
        }
        return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
      }});
    await f.downloadSyncMediaItems([{id,googleBaseUrl:'https://lh3.googleusercontent.com/first'},
      {id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/second'}]);
    assert.equal(refreshes,2);assert.deepEqual(fs.readFileSync(path.join(f.media,'later.jpg')),bytes);
    assert.match(diagnostics(f),/refresh failed/i);assert.doesNotMatch(diagnostics(f),privateValues);
  });
  await t.test('token refresh rethrows nullish failures unchanged',async t=>{
    const serviceSource=source.replace('module.exports = {','module.exports = { refreshAccessToken,');
    assert.notEqual(serviceSource,source);
    await Promise.all([null,undefined].map(async failure=>{
      const f=fixture(t,{serviceSource,tokensState:{refreshToken:'fixture-refresh',expiry:0},
        fetchImpl:async()=>{throw failure;}});
      await assert.rejects(f.refreshAccessToken(),error=>error===failure);
      assert.match(diagnostics(f),/refresh failed/i);assert.doesNotMatch(diagnostics(f),privateValues);
    }));
  });
  await t.test('failed download hides provider details and continues',async t=>{
    const f=fixture(t,{fetchImpl:async url=>{
      if(String(url).includes('/first='))throw new Error(id+' '+detail);
      return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
    }});
    await f.downloadSyncMediaItems([{id,googleBaseUrl:'https://lh3.googleusercontent.com/first'},
      {id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/second'}]);
    assert.deepEqual(fs.readFileSync(path.join(f.media,'later.jpg')),bytes);assert.equal(f.calls.length,2);
    assert.match(diagnostics(f),/failed/i);assert.doesNotMatch(diagnostics(f),privateValues);
  });
});

test('invalid downloader item does not escape cache or block a later valid item',async t=>{
  const f=fixture(t);
  await f.downloadSyncMediaItems([{id:'../outside-created',googleBaseUrl:'https://lh3.googleusercontent.com/bad'},{id:'valid_1-A',googleBaseUrl:'https://lh3.googleusercontent.com/good'}]);
  assert.equal(fs.existsSync(path.join(f.directory,'outside-created.jpg')),false);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'valid_1-A.jpg')),bytes);
  assert.equal(f.calls.length,1);
});

const invalidIds=['',' ','.','..','../outside','a/b','a\\b','/absolute','C:\\outside','C:outside','%2foutside','%252e%252e%252foutside','nul\0id','a\nb','a\n','a\r','a\t','photo.jpg','café'];
for(const id of invalidIds){
  test(`opaque id rejects unsafe string ${JSON.stringify(id)} before any service effect`,async t=>{
    const f=fixture(t),before=f.io.length;
    assert.throws(()=>f.getLocalMediaFilePath(id),/Invalid Google Photos media id/);
    await assert.rejects(f.fetchMediaItemBytes(id),/Invalid Google Photos media id/);
    assert.equal(f.io.length,before);assert.equal(f.calls.length,0);
  });
}
test('unknown IDs never invoke input coercion hooks or accept scalar coercion',async t=>{
  const f=fixture(t),hook=Object.freeze({[Symbol.toPrimitive]:()=>assert.fail('ID coerced')});
  for(const id of [undefined,null,false,0,42,7n,Symbol('id'),[],{},new String('photo'),hook]){
    const before=f.io.length;
    assert.throws(()=>f.getLocalMediaFilePath(id),/Invalid Google Photos media id/);
    await assert.rejects(f.fetchMediaItemBytes(id),/Invalid Google Photos media id/);
    assert.equal(f.io.length,before);
  }
  assert.equal(f.calls.length,0);
});
test('valid opaque IDs preserve filenames and local bytes without authentication/network',async t=>{
  const f=fixture(t);
  for(const id of ['photo','A0_-z','MOCK_MEDIA_ITEM_1']){
    assert.equal(f.getLocalMediaFilePath(id),path.join(f.media,id+'.jpg'));
    fs.writeFileSync(path.join(f.media,id+'.jpg'),bytes);
    assert.deepEqual((await f.fetchMediaItemBytes(id)).buffer,bytes);
  }
  assert.equal(f.calls.length,0);
});

for(const target of ['symlink','dangling symlink','directory','hardlink']){
  test(`proxy/downloader reject ${target} before request; outside data is unchanged`,async t=>{
    const f=fixture(t),outside=path.join(f.directory,'outside.jpg'),local=path.join(f.media,'unsafe.jpg');
    fs.writeFileSync(outside,'Outside protected bytes');
    if(target==='directory')fs.mkdirSync(local);
    else if(target==='hardlink')fs.linkSync(outside,local);
    else fs.symlinkSync(target==='dangling symlink'?path.join(f.directory,'not-created.jpg'):outside,local);
    await assert.rejects(f.fetchMediaItemBytes('unsafe'),/Unsafe Google Photos local media path/);
    await f.downloadSyncMediaItems([{id:'unsafe',googleBaseUrl:'https://lh3.googleusercontent.com/bad'},{id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/good'}]);
    assert.equal(f.calls.length,1);assert.match(f.calls[0][0],/good/);
    assert.deepEqual(fs.readFileSync(path.join(f.media,'later.jpg')),bytes);
    assert.equal(fs.readFileSync(outside,'utf8'),'Outside protected bytes');
    assert.equal(fs.existsSync(path.join(f.directory,'not-created.jpg')),false);
    assert.equal(f.descriptors.size,0);
  });
}
test('symlinked media root blocks proxy, download and orphan cleanup, then recovers',async t=>{
  const f=fixture(t),outside=path.join(f.directory,'outside-directory');
  fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'sentinel.jpg'),'Root outside bytes');
  fs.rmdirSync(f.media);fs.symlinkSync(outside,f.media,'dir');
  await assert.rejects(f.fetchMediaItemBytes('sentinel'),/Unsafe Google Photos local media path/);
  await f.downloadSyncMediaItems([{id:'created',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  f.cleanOrphanedMediaFiles([]);
  assert.equal(f.calls.length,0);
  assert.deepEqual(fs.readdirSync(outside),['sentinel.jpg']);
  assert.equal(fs.readFileSync(path.join(outside,'sentinel.jpg'),'utf8'),'Root outside bytes');
  fs.unlinkSync(f.media);fs.mkdirSync(f.media);
  await f.downloadSyncMediaItems([{id:'recovered',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'recovered.jpg')),bytes);
});
test('target planted after fetch is revalidated before download write',async t=>{
  let f;
  f=fixture(t,{fetchImpl:async()=>{
    fs.symlinkSync(path.join(f.directory,'outside.jpg'),path.join(f.media,'late.jpg'));
    return {ok:true,arrayBuffer:async()=>bytes};
  }});
  const outside=path.join(f.directory,'outside.jpg');fs.writeFileSync(outside,'Unchanged after await');
  await f.downloadSyncMediaItems([{id:'late',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  assert.equal(f.calls.length,1);assert.equal(f.warnings.length,1);
  assert.equal(fs.readFileSync(outside,'utf8'),'Unchanged after await');
});
test('proxy remote-write path revalidates a target planted during body consumption',async t=>{
  let f;
  f=fixture(t,{fetchImpl:async()=>({ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>{
    fs.symlinkSync(path.join(f.directory,'outside.jpg'),path.join(f.media,'late.jpg'));
    return bytes;
  }})});
  const outside=path.join(f.directory,'outside.jpg');fs.writeFileSync(outside,'Outside stays intact');
  fs.writeFileSync(f.cache,JSON.stringify([{id:'late',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]));
  await assert.rejects(f.fetchMediaItemBytes('late'),/Unsafe Google Photos local media path/);
  assert.equal(f.calls.length,1);assert.equal(fs.readFileSync(outside,'utf8'),'Outside stays intact');
});
test('no-follow read rejects final-component symlink substitution without remote fallback',async t=>{
  let f,swapped=false;
  f=fixture(t,{onOpen:file=>{
    if(swapped)return;swapped=true;fs.unlinkSync(file);fs.symlinkSync(path.join(f.directory,'outside.jpg'),file);
  }});
  fs.writeFileSync(path.join(f.directory,'outside.jpg'),'Must not be read');
  fs.writeFileSync(path.join(f.media,'race.jpg'),bytes);
  await assert.rejects(f.fetchMediaItemBytes('race'),/Unsafe Google Photos local media path/);
  assert.equal(f.calls.length,0);assert.equal(f.descriptors.size,0);
});
test('exclusive creation refuses a hardlink planted at open without changing its bytes',async t=>{
  let f;
  f=fixture(t,{onOpen:file=>fs.linkSync(path.join(f.directory,'outside.jpg'),file)});
  const outside=path.join(f.directory,'outside.jpg');fs.writeFileSync(outside,'Do not truncate');
  await f.downloadSyncMediaItems([{id:'race',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  assert.equal(fs.readFileSync(outside,'utf8'),'Do not truncate');assert.equal(f.warnings.length,1);
  assert.equal(f.descriptors.size,0);
});
test('null/throwing batch items and network rejection do not stop later valid recovery',async t=>{
  let attempts=0;
  const f=fixture(t,{fetchImpl:async()=>{
    if(++attempts===1)throw null;
    return {ok:true,arrayBuffer:async()=>bytes};
  }});
  const throwing=Object.defineProperty({},'id',{get:()=>{throw new Error('Fixture bad item');}});
  await f.downloadSyncMediaItems([null,undefined,throwing,{id:'failed',googleBaseUrl:'https://lh3.googleusercontent.com/fail'},{id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/good'}]);
  assert.equal(attempts,2);assert.equal(f.warnings.length,4);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'later.jpg')),bytes);
});

async function proxyServer(t,f,{routeSource,googleRedirectUri='http://127.0.0.1:12345/api/auth/google/callback'}={}){
  const routesFile=path.resolve(__dirname,'../routes.js'),nativeRequire=createRequire(routesFile),moduleFixture={exports:{}};
  compileFunction(routeSource??fs.readFileSync(routesFile,'utf8'),['module','require'],{filename:routesFile})(
    moduleFixture,name=>name==='./services/googlePhotos.js'?f:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')();
  moduleFixture.exports({app,state:{},collections:{},getWeatherData:()=>null,setWeatherData(){},googleRedirectUri});
  const server=http.createServer(app);
  t.after(async()=>{const stopped=new Promise(resolve=>server.close(resolve));server.closeAllConnections();await stopped;});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return (id,query='')=>new Promise((resolve,reject)=>{
    const request=http.get({hostname:'127.0.0.1',port:server.address().port,path:'/api/google-photos/media/'+encodeURIComponent(id)+query},response=>{
      const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks)}));
    });request.once('error',reject);
  });
}
test('media-refresh diagnostics omit private IDs and exception details',async t=>{
  const id='PRIVATE_MEDIA_FIXTURE',session='PRIVATE_SESSION_FIXTURE',detail='PRIVATE_DETAIL_FIXTURE';
  const failure=new Error(detail), response={ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  const diagnostics=f=>JSON.stringify([...f.logs,...f.warnings,...f.errors]);
  const privateValues=new RegExp([id,session,detail].join('|'));
  const seed=(f,extra={})=>fs.writeFileSync(f.cache,JSON.stringify([{
    id,googleBaseUrl:'https://lh3.googleusercontent.com/fixture',googleBaseUrlFetchedAt:Date.now(),mimeType:'image/jpeg',...extra
  }]));
  await t.test('provider failure retains the original rejection',async t=>{
    const f=fixture(t,{fetchImpl:async()=>{throw failure;}});
    await assert.rejects(f.refreshMediaItemUrl(id),error=>error===failure);
    assert.match(diagnostics(f),/refresh/i);assert.doesNotMatch(diagnostics(f),privateValues);
    await Promise.all([null,undefined].map(async value=>{
      const missing=fixture(t,{fetchImpl:async()=>{throw value;}});
      await assert.rejects(missing.refreshMediaItemUrl(id),error=>error===value);
      assert.doesNotMatch(diagnostics(missing),privateValues);
    }));
  });
  await t.test('empty local file still falls back to content',async t=>{
    const f=fixture(t,{fetchImpl:async()=>response});seed(f);
    fs.writeFileSync(path.join(f.media,id+'.jpg'),'');
    assert.deepEqual((await f.fetchMediaItemBytes(id)).buffer,bytes);
    assert.match(diagnostics(f),/empty/i);assert.doesNotMatch(diagnostics(f),privateValues);
  });
  await t.test('local read failure still falls back to content',async t=>{
    await Promise.all([failure,null,undefined].map(async value=>{
      const f=fixture(t,{fetchImpl:async()=>response,ioEffects:{readFileSync:(perform,file)=>{
        if(typeof file==='number')throw value;
        return perform();
      }}});
      seed(f);fs.writeFileSync(path.join(f.media,id+'.jpg'),'local bytes');
      assert.deepEqual((await f.fetchMediaItemBytes(id)).buffer,bytes);
      assert.match(diagnostics(f),/read/i);assert.doesNotMatch(diagnostics(f),privateValues);
    }));
  });
  await t.test('failed Picker refresh still tries the existing source',async t=>{
    const f=fixture(t,{fetchImpl:async url=>{
      if(String(url).startsWith('https://photospicker.googleapis.com/'))throw failure;
      return response;
    }});
    seed(f,{googlePickerSessionId:session,googleBaseUrlFetchedAt:1});
    assert.deepEqual((await f.fetchMediaItemBytes(id)).buffer,bytes);
    assert.equal(f.calls.length,2);
    assert.match(diagnostics(f),/refresh/i);assert.doesNotMatch(diagnostics(f),privateValues);
  });
});

test('photo feed GET leaves the Google cache untouched while returning the same visible rows',async t=>{
  const f=fixture(t);
  const rows=[{id:'STALE',rating:9,loved:true},{id:'MOCK_visible',url:'legacy',rating:8}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  const before=fs.readFileSync(f.cache,'utf8');
  const expected=f.getCachedMediaItems({readOnly:true}).map(row=>row.url);
  assert.equal(expected.length,1,'the unavailable row is omitted only from playback');
  const routesFile=path.resolve(__dirname,'../routes.js'),nativeRequire=createRequire(routesFile),moduleFixture={exports:{}};
  compileFunction(fs.readFileSync(routesFile,'utf8'),['module','require'],{filename:routesFile})(moduleFixture,
    name=>name==='./services/googlePhotos.js'?f:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')(),state={currentCategory:'Google Photos',poolPolicies:{},excludedKeywords:[]};
  moduleFixture.exports({app,state,collections:{Scenic:[{url:'local-fixture',rating:8}]},getWeatherData:()=>null,setWeatherData(){}});
  const server=http.createServer(app);
  t.after(async()=>{const stopped=new Promise(resolve=>server.close(resolve));server.closeAllConnections();await stopped;});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/photos`);
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).map(row=>row.url),expected);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before,'a feed read must not repair or discard stored rows');
  assert.equal(f.io.filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
  assert.equal(f.calls.length,0,'a feed read must not contact Google');
});

test('actual proxy HTTP rejects encoded path vocabulary and serves a valid later ID',async t=>{
  const f=fixture(t),request=await proxyServer(t,f),outside=path.join(f.directory,'outside.jpg');
  fs.writeFileSync(outside,'HTTP outside sentinel');fs.writeFileSync(path.join(f.media,'valid.jpg'),bytes);
  for(const id of ['../outside','a\\b','/absolute','C:\\outside','%2e%2e%2foutside','%252e%252e%252foutside','nul\0id']){
    const response=await request(id);
    assert.equal(response.status,502);assert.equal(response.headers['cache-control'],'no-store');
    assert.deepEqual(JSON.parse(response.body),{error:'Failed to proxy Google Photos media item.'});
  }
  const valid=await request('valid');assert.equal(valid.status,200);assert.deepEqual(valid.body,bytes);
  assert.equal(valid.headers['cache-control'],'private, max-age=300');
  assert.equal(f.calls.length,0);assert.equal(fs.readFileSync(outside,'utf8'),'HTTP outside sentinel');
});

test('failed media response is no-store and a later successful response keeps private caching',async t=>{
  let fail=true,calls=0;
  const request=await proxyServer(t,{fetchMediaItemBytes:async()=>{
    calls++;if(fail)throw new Error('PRIVATE-URL');
    return {buffer:bytes,contentType:'image/jpeg'};
  }});
  const failed=await request('same');assert.equal(failed.status,502);assert.equal(failed.headers['cache-control'],'no-store');
  assert.doesNotMatch(failed.body.toString(),/PRIVATE-URL/);
  fail=false;const recovered=await request('same');
  assert.equal(recovered.status,200);assert.equal(recovered.headers['cache-control'],'private, max-age=300');
  assert.equal(recovered.headers['content-type'],'image/jpeg');assert.deepEqual(recovered.body,bytes);assert.equal(calls,2);
});

test('pre-fix media error path fails the no-store oracle',async t=>{
  const routeFile=path.resolve(__dirname,'../routes.js'),current=fs.readFileSync(routeFile,'utf8');
  const modern="    (res) => {\n      res.setHeader('Cache-Control', 'no-store');\n      return sendError(res, 502, 'Failed to proxy Google Photos media item.');\n    }";
  const old="    (res) => sendError(res, 502, 'Failed to proxy Google Photos media item.')";
  const previous=current.replace(modern,old);assert.notEqual(previous,current);
  const request=await proxyServer(t,{fetchMediaItemBytes:async()=>{throw new Error('fixture');}},{routeSource:previous});
  const failed=await request('same');assert.equal(failed.status,502);
  assert.notEqual(failed.headers['cache-control'],'no-store');
});

test('proxy HTTP hides provider error details that may contain a signed URL',async t=>{
  const request=await proxyServer(t,{fetchMediaItemBytes:async()=>{throw new Error('https://lh3.googleusercontent.com/SYNTHETIC_SECRET');}});
  const response=await request('valid');
  assert.equal(response.status,502);
  assert.deepEqual(JSON.parse(response.body),{error:'Failed to proxy Google Photos media item.'});
  assert.doesNotMatch(response.body.toString(),/SYNTHETIC_SECRET|fixture\.test/);
});

const removeContainment=text=>{
  const altered=text.replace(/const getLocalMediaFilePath = [\s\S]*?\n};/,
    'const getLocalMediaFilePath = mediaItemId => path.join(MEDIA_DIR, `${mediaItemId}.jpg`);')
    .replace(/assertLocalMediaPath\((?:localFilePath|filePath)\);/g,'')
    .replace('requireLocalMediaId(mediaItemIdInput)','mediaItemIdInput')
    .replaceAll('fs.constants.O_NOFOLLOW','0');
  assert.notEqual(altered,text);return altered;
};
test('boundary-disabled negative controls demonstrably leak HTTP bytes and create an outside file',async t=>{
  const f=fixture(t,{serviceSource:removeContainment(source)}),request=await proxyServer(t,f);
  const outside=path.join(f.directory,'outside.jpg');fs.writeFileSync(outside,'Negative control bytes');
  const leaked=await request('../outside');
  assert.equal(leaked.status,200);assert.equal(leaked.body.toString(),'Negative control bytes');
  assert.throws(()=>assert.notEqual(leaked.body.toString(),'Negative control bytes'),assert.AssertionError);
  await f.downloadSyncMediaItems([{id:'../outside-created',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  assert.throws(()=>assert.equal(fs.existsSync(path.join(f.directory,'outside-created.jpg')),false),assert.AssertionError);
});

// Actual public entrypoints, with only the owned15s content timer shortened.
const remoteItem=(f,id)=>fs.writeFileSync(f.cache,JSON.stringify([{id,googleBaseUrl:'https://lh3.googleusercontent.com/content'}]));
const response=body=>({ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>body});
for(const [label,query] of [['small','?w=320&h=180'],['crop','?w=2560&h=1440&c=1'],['large','?w=3000&h=2000']]){
  test(`render cache: ${label} first cannot replace later canonical playback`,async t=>{
    const variant=Buffer.from('variant fixture'), canonical=Buffer.from('canonical fixture');
    const f=fixture(t,{fetchImpl:async url=>response(url.includes('=w2560-h1440')&&!url.includes('-c')?canonical:variant)});
    remoteItem(f,'quality');const request=await proxyServer(t,f),file=path.join(f.media,'quality.jpg');
    const first=await request('quality',query);assert.equal(first.status,200);assert.deepEqual(first.body,variant);
    assert.equal(fs.existsSync(file),false,'noncanonical response must not become the shared cache');
    const next=await request('quality');assert.equal(next.status,200);assert.deepEqual(next.body,canonical);
    assert.deepEqual(fs.readFileSync(file),canonical);
    const cached=await request('quality',query);assert.deepEqual(cached.body,canonical,'existing canonical cache may satisfy variants');
    assert.equal(f.calls.length,2);
  });
}

test('render cache: fallback Picker refresh cannot cache a noncanonical response',async t=>{
  const variant=Buffer.from('variant fixture'),canonical=Buffer.from('canonical fixture');
  const f=fixture(t,{fetchImpl:async url=>{
    if(url.startsWith('https://photospicker.googleapis.com/'))return {ok:true,json:async()=>({mediaItems:[{id:'fallback',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}]})};
    if(url.startsWith('https://lh3.googleusercontent.com/old'))return {ok:false,status:403};
    return response(url.includes('=w2560-h1440')?canonical:variant);
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'fallback',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now(),googlePickerSessionId:'fixture-session'}]));
  const request=await proxyServer(t,f),file=path.join(f.media,'fallback.jpg');
  const first=await request('fallback','?w=320&h=180');
  assert.equal(first.status,200);assert.deepEqual(first.body,variant);
  assert.equal(fs.existsSync(file),false,'refreshed variant must not occupy canonical cache');
  const next=await request('fallback');assert.equal(next.status,200);assert.deepEqual(next.body,canonical);
  assert.deepEqual(fs.readFileSync(file),canonical);
});

test('render cache: eligibility follows the successful fallback URL, not earlier options',async t=>{
  let reads=0;
  const variant=Buffer.from('variant fixture');
  const f=fixture(t,{fetchImpl:async url=>{
    if(url.startsWith('https://photospicker.googleapis.com/'))return {ok:true,json:async()=>({mediaItems:[{id:'changing',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}]})};
    if(url.startsWith('https://lh3.googleusercontent.com/old'))return {ok:false,status:403};
    assert.match(url,/=w320-h1440$/);
    return response(variant);
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'changing',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now(),googlePickerSessionId:'fixture-session'}]));
  const options={get width(){return ++reads===1?2560:320;}};
  assert.deepEqual((await f.fetchMediaItemBytes('changing',options)).buffer,variant);
  assert.equal(reads,2);
  assert.equal(fs.existsSync(path.join(f.media,'changing.jpg')),false,'successful variant is never cached as canonical');
});

test('render cache: late variant cannot replace an already cached canonical response',async t=>{
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const variant=Buffer.from('variant fixture'),canonical=Buffer.from('canonical fixture');
  const f=fixture(t,{disableDeadline:true,fetchImpl:async url=>{
    if(url.includes('=w320-h180')){entered();await held;return response(variant);}
    return response(canonical);
  }});
  remoteItem(f,'race');const request=await proxyServer(t,f),file=path.join(f.media,'race.jpg');
  const first=request('race','?w=320&h=180');
  try {
    await started;
    const next=await request('race');assert.equal(next.status,200);assert.deepEqual(next.body,canonical);
  } finally { release(); }
  assert.deepEqual((await first).body,variant);
  assert.deepEqual(fs.readFileSync(file),canonical,'late variant cannot replace playback bytes');
});

test('render cache: variant misses stay transient and render options are read once',async t=>{
  const variant=Buffer.from('variant fixture'),f=fixture(t,{fetchImpl:async()=>response(variant)});
  remoteItem(f,'transient');let reads=0;
  const options={get width(){assert.equal(++reads,1);return 320;},height:180,crop:false};
  assert.deepEqual((await f.fetchMediaItemBytes('transient',options)).buffer,variant);
  assert.equal(reads,1);
  assert.deepEqual((await f.fetchMediaItemBytes('transient',{width:320,height:180})).buffer,variant);
  assert.equal(f.calls.length,2,'uncached variants are fetched again, not silently retained');
  assert.equal(fs.existsSync(path.join(f.media,'transient.jpg')),false);
});

for(const stage of ['headers','body']){
  test(`proxy HTTP bounds stalled ${stage}, ignores late success and recovers next request`,{timeout:5000},async t=>{
    let release,signal,attempts=0,lateBodyReads=0;
    const held=new Promise(resolve=>{release=resolve;});
    const f=fixture(t,{fetchImpl:async(_url,options)=>{
      signal=options.signal;
      if(++attempts>1)return response(bytes);
      if(stage==='headers'){await held;return {...response(bytes),arrayBuffer:async()=>{lateBodyReads++;return bytes;}};}
      return {...response(bytes),arrayBuffer:()=>held.then(()=>bytes)};
    }});
    remoteItem(f,'bounded');const request=await proxyServer(t,f);
    const first=await request('bounded');assert.equal(first.status,502);assert.deepEqual(JSON.parse(first.body),{error:'Failed to proxy Google Photos media item.'});
    assert(signal.aborted);assert.equal(f.timers.size,0);release();
    await new Promise(setImmediate);assert.equal(lateBodyReads,0,'Late headers do not start body consumption');assert(!fs.existsSync(path.join(f.media,'bounded.jpg')),'No late cache write');
    const recovered=await request('bounded');assert.equal(recovered.status,200);assert.deepEqual(recovered.body,bytes);
    assert.deepEqual(fs.readFileSync(path.join(f.media,'bounded.jpg')),bytes);
  });
}
test('late rejecting body is observed after deadline without poisoning cache',{timeout:5000},async t=>{
  let rejectBody;
  const f=fixture(t,{fetchImpl:async()=>({...response(bytes),arrayBuffer:()=>new Promise((_,reject)=>{rejectBody=reject;})})});
  remoteItem(f,'late');await assert.rejects(f.fetchMediaItemBytes('late'),/deadline/);
  rejectBody(new Error('Late fixture rejection'));await new Promise(setImmediate);
  assert(!fs.existsSync(path.join(f.media,'late.jpg')));assert.equal(f.timers.size,0);
});
for(const kind of ['empty','reject','http']){
  test(`proxy ${kind} content is not successful/cacheable and identical next request recovers`,{timeout:5000},async t=>{
    let first=true;const f=fixture(t,{fetchImpl:async()=>{
      if(!first)return response(bytes);first=false;
      if(kind==='http')return {ok:false,status:503};
      if(kind==='reject')return {...response(bytes),arrayBuffer:async()=>{throw null;}};
      return response(Buffer.alloc(0));
    }});remoteItem(f,'retry');const request=await proxyServer(t,f);
    fs.writeFileSync(path.join(f.media,'retry.jpg'),'');
    const failed=await request('retry');assert.equal(failed.status,502);assert.notEqual(failed.headers['cache-control'],'private, max-age=300');
    assert.equal(fs.statSync(path.join(f.media,'retry.jpg')).size,0);
    const ok=await request('retry');assert.equal(ok.status,200);assert.deepEqual(ok.body,bytes);
    assert.equal(f.timers.size,0);
  });
}
for(const kind of ['headers','body','empty','reject','http']){
  test(`downloader ${kind} failure continues next item; empty local file recovers on next trigger`,{timeout:5000},async t=>{
    let release;const held=new Promise(resolve=>{release=resolve;});let first=true;
    const f=fixture(t,{fetchImpl:async()=>{
      if(!first)return response(bytes);first=false;
      if(kind==='headers'){await held;return response(bytes);}
      if(kind==='body')return {...response(bytes),arrayBuffer:()=>held.then(()=>bytes)};
      if(kind==='http')return {ok:false,status:403};
      if(kind==='reject')return {...response(bytes),arrayBuffer:async()=>{throw new Error('Fixture body rejected');}};
      return response(Buffer.alloc(0));
    }});
    fs.writeFileSync(path.join(f.media,'failed.jpg'),'');
    const items=[{id:'failed',googleBaseUrl:'https://lh3.googleusercontent.com/failed'},{id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/later'}];
    await f.downloadSyncMediaItems(items);assert.deepEqual(fs.readFileSync(path.join(f.media,'later.jpg')),bytes);
    assert.equal(fs.statSync(path.join(f.media,'failed.jpg')).size,0);release();await new Promise(setImmediate);
    assert.equal(fs.statSync(path.join(f.media,'failed.jpg')).size,0,'Late completion cannot write');
    await f.downloadSyncMediaItems(items);assert.deepEqual(fs.readFileSync(path.join(f.media,'failed.jpg')),bytes);
    assert.equal(f.calls.length,3,'Nonempty local hit skips network');assert.equal(f.timers.size,0);
  });
}
for(const stage of ['headers','body']){
 test(`native fetch cancels stalled ${stage} at proxy HTTP entrypoint`,{timeout:5000},async t=>{
  let closed;const peerClosed=new Promise(resolve=>{closed=resolve;});
  const upstream=http.createServer((req,res)=>{
    if(req.url==='/warm'){res.end('warm');return;}
    req.on('close',closed);
    if(stage==='body'){res.writeHead(200,{'Content-Type':'image/jpeg'});res.write('partial');}
  });
  t.after(async()=>{const done=new Promise(resolve=>upstream.close(resolve));upstream.closeAllConnections();await done;});
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${upstream.address().port}`;
  await (await fetch(url+'/warm')).arrayBuffer(); // Warm before the measured operation.
  let signal;
  const f=fixture(t,{fetchImpl:(_url,options)=>{signal=options.signal;return fetch(url+'/stall',options);}});
  remoteItem(f,'native');const request=await proxyServer(t,f);
  assert.equal((await request('native')).status,502);assert(signal.aborted);
  let timer;
  try{await Promise.race([peerClosed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Peer did not close')),1000);})]);}
  finally{clearTimeout(timer);}
  assert(!fs.existsSync(path.join(f.media,'native.jpg')));assert.equal(f.timers.size,0);
 });
}
test('negative control: removing the deadline leaves real proxy request pending and permits late write',{timeout:5000},async t=>{
  let release;const held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{disableDeadline:true,fetchImpl:async()=>({...response(bytes),arrayBuffer:()=>held.then(()=>bytes)})});
  remoteItem(f,'negative');const request=await proxyServer(t,f);let settled=false;
  const pending=request('negative').then(value=>{settled=true;return value;});
  await new Promise(resolve=>setTimeout(resolve,90));assert.equal(settled,false,'Disabled deadline must fail prompt502 oracle');
  release();assert.equal((await pending).status,200);assert(fs.existsSync(path.join(f.media,'negative.jpg')));
});

for(const kind of ['empty','body']){
 test(`final Picker content attempt rejects ${kind} without a byte cache write`,{timeout:5000},async t=>{
  let requests=0,release;const held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{fetchImpl:async url=>{
    if(url.startsWith('https://photospicker.googleapis.com/'))return {ok:true,json:async()=>({mediaItems:[{id:'final',baseUrl:'https://lh3.googleusercontent.com/refreshed'}]})};
    if(++requests===1)return {ok:false,status:403};
    return kind==='empty'?response(Buffer.alloc(0)):{...response(bytes),arrayBuffer:()=>held.then(()=>bytes)};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'final',googleBaseUrl:'https://lh3.googleusercontent.com/original',googleBaseUrlFetchedAt:Date.now(),googlePickerSessionId:'fixture-session'}]));
  const request=await proxyServer(t,f);const failed=await request('final');assert.equal(failed.status,502);
  assert.deepEqual(JSON.parse(failed.body),{error:'Failed to proxy Google Photos media item.'});release();await new Promise(setImmediate);
  assert(!fs.existsSync(path.join(f.media,'final.jpg')));assert.equal(requests,2);assert.equal(f.timers.size,0);
 });
}
test('negative control: disabled downloader deadline blocks next item until late bytes are released',{timeout:5000},async t=>{
 let release;const held=new Promise(resolve=>{release=resolve;});let attempts=0;
 const f=fixture(t,{disableDeadline:true,fetchImpl:async()=>++attempts===1?{...response(bytes),arrayBuffer:()=>held.then(()=>bytes)}:response(bytes)});
 const pending=f.downloadSyncMediaItems([{id:'blocked',googleBaseUrl:'https://lh3.googleusercontent.com/blocked'},{id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/later'}]);
 await new Promise(resolve=>setTimeout(resolve,90));assert.equal(attempts,1);assert(!fs.existsSync(path.join(f.media,'later.jpg')));
 release();await pending;assert.equal(attempts,2);assert(fs.existsSync(path.join(f.media,'blocked.jpg')));
});
test('negative control: removed empty-content guard makes HTTP succeed and caches zero bytes',{timeout:5000},async t=>{
 const noEmptyGuard=source.replace("if (!buffer.length) throw new Error('Empty Google Photos media content');",'');
 assert.notEqual(noEmptyGuard,source);
 const f=fixture(t,{serviceSource:noEmptyGuard,fetchImpl:async()=>response(Buffer.alloc(0))});remoteItem(f,'empty');
 const request=await proxyServer(t,f);assert.equal((await request('empty')).status,200);
 assert.equal(fs.statSync(path.join(f.media,'empty.jpg')).size,0);
});


// Real descriptor writes/rename faults, with durable artifacts as the oracle.
const noStages=f=>assert.deepEqual(fs.readdirSync(f.media).filter(name=>!name.endsWith('.jpg')),[]);
const partialWrite=(perform,fd,data)=>{
  if(typeof fd!=='number')return perform(); // Metadata JSON is a separate contract.
  fs.writeSync(fd,data.subarray(0,3));throw new Error('Fixture partial disk write');
};
for(const entry of ['proxy','downloader'])for(const failure of ['write','rename'])for(const initial of ['missing','empty']){
 test(`atomic ${entry} ${failure} failure preserves ${initial} target, cleans staging and identical retry recovers`,async t=>{
  let fail=true;
  const f=fixture(t,{ioEffects:{
    writeFileSync:(perform,...args)=>fail&&failure==='write'?partialWrite(perform,...args):perform(),
    renameSync:(perform,_from,to)=>{if(to.endsWith('.jpg')&&fail&&failure==='rename')throw new Error('Fixture rename failure');return perform();}
  }});
  remoteItem(f,'atomic');const target=path.join(f.media,'atomic.jpg');
  if(initial==='empty')fs.writeFileSync(target,'');
  const request=entry==='proxy'?await proxyServer(t,f):null;
  const items=[{id:'atomic',googleBaseUrl:'https://lh3.googleusercontent.com/content'}];
  if(request)assert.equal((await request('atomic')).status,502);
  else await f.downloadSyncMediaItems(items);
  assert.equal(fs.existsSync(target),initial==='empty');
  if(initial==='empty')assert.equal(fs.statSync(target).size,0);
  noStages(f);fail=false;
  if(request)assert.equal((await request('atomic')).status,200);else await f.downloadSyncMediaItems(items);
  assert.deepEqual(fs.readFileSync(target),bytes);noStages(f);
  assert.equal(f.calls.length,2);
 });
}
for(const failure of ['write','rename']){
 test(`atomic proxy replacement ${failure} failure preserves prior complete bytes and retries identically`,async t=>{
  let reads=0,fail=true;
  const f=fixture(t,{ioEffects:{
    readFileSync:(perform,fd)=>{if(typeof fd==='number'&&++reads<=2)throw new Error('Fixture local read unavailable');return perform();},
    writeFileSync:(perform,...args)=>fail&&failure==='write'?partialWrite(perform,...args):perform(),
    renameSync:(perform,_from,to)=>{if(to.endsWith('.jpg')&&fail&&failure==='rename')throw new Error('Fixture rename failure');return perform();}
  }});
  remoteItem(f,'replace');const target=path.join(f.media,'replace.jpg'),prior=Buffer.from('Prior complete cache');
  fs.writeFileSync(target,prior);const request=await proxyServer(t,f);
  assert.equal((await request('replace')).status,502);assert.deepEqual(fs.readFileSync(target),prior);noStages(f);
  fail=false;assert.equal((await request('replace')).status,200);assert.deepEqual(fs.readFileSync(target),bytes);
  assert.deepEqual((await request('replace')).body,bytes);assert.equal(f.calls.length,2);noStages(f);
 });
}
test('atomic downloader rename failure does not block later item or next existing trigger',async t=>{
 let fail=true;
 const f=fixture(t,{ioEffects:{renameSync:(perform,_from,to)=>{
  if(to.endsWith('/failed.jpg')&&fail)throw new Error('Fixture failed publication');return perform();
 }}});
 const items=[{id:'failed',googleBaseUrl:'https://lh3.googleusercontent.com/failed'},{id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/later'}];
 await f.downloadSyncMediaItems(items);
 assert(!fs.existsSync(path.join(f.media,'failed.jpg')));assert.deepEqual(fs.readFileSync(path.join(f.media,'later.jpg')),bytes);noStages(f);
 fail=false;await f.downloadSyncMediaItems(items);
 assert.deepEqual(fs.readFileSync(path.join(f.media,'failed.jpg')),bytes);assert.equal(f.calls.length,3);noStages(f);
});
test('atomic publication exposes only complete old/new bytes, retains open-reader inode and validates target again',async t=>{
 let f,priorFd,renames=0;
 f=fixture(t,{ioEffects:{renameSync:(perform,stage,target)=>{
  if(!target.endsWith('.jpg'))return perform();
  renames++;assert.deepEqual(fs.readFileSync(stage),bytes);
  assert.equal(fs.statSync(stage).mode&0o777,0o600);assert.equal(fs.statSync(stage).nlink,1);
  if(renames===1){
   assert(!fs.existsSync(target));return perform();
  }
  assert.equal(fs.readFileSync(target,'utf8'),'Concurrent complete bytes');
  priorFd=fs.openSync(target,'r');return perform();
 }},fetchImpl:async()=>{
  if(f.calls.length===2)fs.writeFileSync(path.join(f.media,'visible.jpg'),'Concurrent complete bytes');
  return response(bytes);
 }});
 remoteItem(f,'visible');const request=await proxyServer(t,f);
 assert.equal((await request('visible')).status,200);
 fs.unlinkSync(path.join(f.media,'visible.jpg')); // Simulate another miss before the await-time publisher.
 try{
  assert.equal((await request('visible')).status,200);assert.equal(renames,2);
  assert.equal(fs.readFileSync(priorFd,'utf8'),'Concurrent complete bytes');
  assert.deepEqual(fs.readFileSync(path.join(f.media,'visible.jpg')),bytes);noStages(f);
 }finally{if(priorFd!==undefined)fs.closeSync(priorFd);}
});
test('atomic exclusive staging collision is not truncated or cleaned as an owned file',async t=>{
 let planted;
 const f=fixture(t,{onOpen:(file,flags)=>{
  if(flags&fs.constants.O_EXCL){planted=file;fs.writeFileSync(file,'Other owner staging');}
 }});
 remoteItem(f,'collision');const request=await proxyServer(t,f);
 assert.equal((await request('collision')).status,502);assert(planted);
 assert.equal(fs.readFileSync(planted,'utf8'),'Other owner staging');
 assert(!fs.existsSync(path.join(f.media,'collision.jpg')));
});
test('atomic target planted after staged write is rejected without following outside link',async t=>{
 let f;
 const outsideBytes=Buffer.from('Outside protected sentinel');
 f=fixture(t,{ioEffects:{writeFileSync:(perform,fd)=>{
  const result=perform();
  if(typeof fd==='number')fs.symlinkSync(path.join(f.directory,'outside.jpg'),path.join(f.media,'late-stage.jpg'));
  return result;
 }}});
 fs.writeFileSync(path.join(f.directory,'outside.jpg'),outsideBytes);remoteItem(f,'late-stage');
 const request=await proxyServer(t,f);assert.equal((await request('late-stage')).status,502);
 assert.deepEqual(fs.readFileSync(path.join(f.directory,'outside.jpg')),outsideBytes);noStages(f);
});

for(const entry of ['proxy','downloader']){
 test(`atomic-disabled control: old ${entry} truncation publishes partial bytes that the next call accepts`,async t=>{
  // Deliberately restore the old in-place boundary, independent of Git HEAD.
  const oldWrite = `const writeLocalMediaFile = (filePath, buffer) => withLocalMediaFile(
    filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT,
    fd => { fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, buffer); }
  );
  `;
  const writeStart=source.indexOf('/**\n * Publish complete content');
  assert(writeStart>0);
  const noAtomic=source.slice(0,writeStart)+oldWrite
    +source.slice(source.indexOf('/**\n * Remove locally cached files',writeStart));
  let fail=true;
  const f=fixture(t,{serviceSource:noAtomic,ioEffects:{writeFileSync:(perform,...args)=>fail?partialWrite(perform,...args):perform()}});
  remoteItem(f,'negative-atomic');const target=path.join(f.media,'negative-atomic.jpg'),request=entry==='proxy'?await proxyServer(t,f):null;
  const items=[{id:'negative-atomic',googleBaseUrl:'https://lh3.googleusercontent.com/content'}];
  if(request)assert.equal((await request('negative-atomic')).status,502);else await f.downloadSyncMediaItems(items);
  assert.equal(fs.readFileSync(target,'utf8'),'Fix');fail=false;
  if(request)assert.equal((await request('negative-atomic')).body.toString(),'Fix');else await f.downloadSyncMediaItems(items);
  assert.equal(f.calls.length,1,'Partial old file incorrectly prevents healthy retry');
  assert.notDeepEqual(fs.readFileSync(target),bytes,'Disabled atomic publication must fail durable complete-byte oracle');
 });
}
test('atomic cleanup failure leaves only an unreachable staging orphan; retry and existing orphan cleanup recover',async t=>{
 let failWrite=true,failCleanup=true;
 const f=fixture(t,{ioEffects:{
  writeFileSync:(perform,...args)=>failWrite?partialWrite(perform,...args):perform(),
  rmSync:perform=>{if(failCleanup)throw new Error('Fixture cleanup denied');return perform();}
 }});
 remoteItem(f,'cleanup');const request=await proxyServer(t,f);
 assert.equal((await request('cleanup')).status,502);
 assert(!fs.existsSync(path.join(f.media,'cleanup.jpg')));
 const stages=fs.readdirSync(f.media);assert.equal(stages.length,1);
 assert(stages[0].endsWith('.tmp'));assert.equal(f.descriptors.size,0);
 assert.equal((await request(stages[0])).status,502);assert.equal(f.calls.length,1,'Stage cannot be a valid media-id hit');
 failWrite=false;failCleanup=false;
 assert.equal((await request('cleanup')).status,200);
 f.cleanOrphanedMediaFiles([{id:'cleanup'}]);noStages(f);
 assert.deepEqual(fs.readFileSync(path.join(f.media,'cleanup.jpg')),bytes);
});

test('atomic overlapping proxy completions publish complete files with distinct stages, last completion wins',async t=>{
 let releaseFirst,firstEntered;
 const firstBody=new Promise(resolve=>{releaseFirst=resolve;}),entered=new Promise(resolve=>{firstEntered=resolve;});
 const older=Buffer.from('Earlier request complete bytes'),newer=Buffer.from('Later request complete bytes');
 // This case proves atomic overlap, not expiry; leave time for two requests under a hard CPU quota.
 const f=fixture(t,{deadlineMs:1000,fetchImpl:async()=>{
  if(f.calls.length===1)return {...response(older),arrayBuffer:()=>{firstEntered();return firstBody;}};
  return response(newer);
 }});
 remoteItem(f,'overlap');const request=await proxyServer(t,f),pending=request('overlap');
 await entered;assert.deepEqual((await request('overlap')).body,newer);
 assert.deepEqual(fs.readFileSync(path.join(f.media,'overlap.jpg')),newer);
 releaseFirst(older);assert.deepEqual((await pending).body,older);
 assert.deepEqual(fs.readFileSync(path.join(f.media,'overlap.jpg')),older);noStages(f);
 const opened=f.io.filter(([method,file])=>method==='openSync'&&file.endsWith('.tmp')).map(([,file])=>file);
 assert.equal(opened.length,2);assert.equal(new Set(opened).size,2);
});

test('read-only gallery cache access normalizes legacy rows without repair writes or provider activity',t=>{
  const f=fixture(t);
  const legacy=[{id:'GALLERY',url:'legacy-url',loved:true,rating:1,isBroken:true}];
  fs.writeFileSync(f.cache,JSON.stringify(legacy));
  const before=fs.readFileSync(f.cache,'utf8'),ioBefore=f.io.length;
  const rows=f.getCachedMediaItems({readOnly:true,includeUnavailable:true});
  assert.equal(rows.length,1);assert.equal(rows[0].loved,true);assert.equal(rows[0].isBroken,true);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(f.calls.length,0);
  assert.equal(f.io.slice(ioBefore).filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
  f.getCachedMediaItems();
  assert.notEqual(fs.readFileSync(f.cache,'utf8'),before,'Default existing repair behavior remains enabled');
});


test('opt-in gallery membership preserves saved booleans/unknown without writes; ordinary playback remains normalized',t=>{
  const f=fixture(t),legacy=[true,false,undefined,null,'true',1,{}].map((loved,i)=>({id:'MEMBER'+i,loved,rating:i===6?'4':null,comment:'PRIVATE'}));
  fs.writeFileSync(f.cache,JSON.stringify(legacy));const before=fs.readFileSync(f.cache,'utf8'),ioBefore=f.io.length;
  const rows=f.getCachedMediaItems({readOnly:true,includeUnavailable:true,preserveMembership:true});
  assert.deepEqual(rows.map(p=>p.loved),legacy.map(p=>p.loved));
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(f.calls.length,0);
  assert.equal(f.io.slice(ioBefore).filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
  assert.deepEqual(f.getCachedMediaItems({readOnly:true,includeUnavailable:true}).map(p=>p.loved),[true,false,false,false,false,false,false]);
  f.getCachedMediaItems({includeUnavailable:true,preserveMembership:true});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')).map(p=>p.loved),[true,false,false,false,false,false,false]);
});


test('cache replacement preserves original bytes on partial stage or rename failure',t=>{
  for (const failure of ['writeFileSync','renameSync']) {
    let enabled=false;
    const f=fixture(t,{ioEffects:{[failure]:(perform,...args)=>{
      if(!enabled)return perform();
      if(failure==='writeFileSync')fs.writeFileSync(args[0],'{partial', {flag:'wx'});
      throw Object.assign(new Error('injected failure'),{code:'EIO'});
    }}});
    const original=JSON.stringify([{id:'CACHE',url:'legacy',loved:true}]);
    fs.writeFileSync(f.cache,original);enabled=true;
    assert.throws(()=>f.getCachedMediaItems(),/injected failure/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),original);
    assert.deepEqual(fs.readdirSync(f.directory).filter(name=>name.endsWith('.tmp')),[]);
    enabled=false;f.getCachedMediaItems();
    assert.notEqual(fs.readFileSync(f.cache,'utf8'),original);
  }
});


test('cache stage failures preserve nullish thrown values and prior bytes',t=>{
  for (const operation of ['writeFileSync', 'renameSync']) {
    for (const failure of [null, undefined]) {
      let enabled=false;
      const f=fixture(t,{ioEffects:{[operation]:(perform,...args)=>{
        if(!enabled)return perform();
        if(operation==='writeFileSync')fs.writeFileSync(args[0],'{partial',{flag:'wx'});
        throw failure;
      }}});
      const original=JSON.stringify([{id:'CACHE',url:'legacy',loved:true}]);
      fs.writeFileSync(f.cache,original);enabled=true;
      let caught=false;
      try { f.getCachedMediaItems(); } catch (error) { caught=true;assert.equal(error,failure); }
      assert.equal(caught,true);
      assert.equal(fs.readFileSync(f.cache,'utf8'),original);
      assert.deepEqual(fs.readdirSync(f.directory).filter(name=>name.endsWith('.tmp')),[]);
    }
  }
});

test('strict cache edits preserve raw unrelated rows and refuse ambiguous or corrupt input',t=>{
  const f=fixture(t);
  const rows=[{id:'EDIT',loved:false,legacy:'keep'},{id:'OTHER',url:'legacy',extra:42},{id:'OTHER',extra:43}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  f.commitCachedMediaItemMetadata('EDIT',{loved:true});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[{...rows[0],loved:true},...rows.slice(1)]);
  const before=fs.readFileSync(f.cache,'utf8'), {getMutationGeneration}=require('../config/atomicFile.js');
  const old=getMutationGeneration();f.commitCachedMediaItemMetadata('EDIT',{loved:true});
  assert.notEqual(getMutationGeneration(),old,'a strict same-value edit invalidates an earlier Undo');
  assert.equal(fs.readFileSync(f.cache,'utf8'),before,'the same-value edit does not rewrite the cache');
  const after=getMutationGeneration();f.updateCachedMediaItemMetadata('EDIT',{loved:true});
  assert.equal(getMutationGeneration(),after,'an automatic unchanged metadata observation does not invalidate Undo');
  assert.throws(()=>f.commitCachedMediaItemMetadata('OTHER',{loved:true}),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  fs.writeFileSync(f.cache,'{bad');
  assert.throws(()=>f.commitCachedMediaItemMetadata('EDIT',{loved:true}));
  assert.equal(fs.readFileSync(f.cache,'utf8'),'{bad');
});

for (const manualFeeds of [false,true]) {
  test(`metadata updates preserve unrelated ambiguous and unavailable rows (manual feeds=${manualFeeds})`,t=>{
    const f=fixture(t,{manualFeeds});
    const rows=[{id:'EDIT',rating:4,legacy:'keep'},{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'UNAVAILABLE',rating:2},42,'keep',[1,2],null];
    fs.writeFileSync(f.cache,JSON.stringify(rows));
    const updated=f.updateCachedMediaItemMetadata('EDIT',{rating:7});
    assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[{...rows[0],rating:7},...rows.slice(1)]);
    assert.equal(updated?.rating,7);
    const before=fs.readFileSync(f.cache,'utf8');
    assert.throws(()=>f.updateCachedMediaItemMetadata('DUP',{rating:5}),/ambiguous/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),before);
    assert.equal(f.updateCachedMediaItemMetadata('MISSING',{rating:5}),null);
    assert.equal(f.updateCachedMediaItemMetadata('EDIT',{}),null);
    assert.equal(fs.readFileSync(f.cache,'utf8'),before);
    const padded=JSON.stringify([{id:'DUP',rating:8},{id:' DUP ',rating:9}]);
    fs.writeFileSync(f.cache,padded);
    assert.throws(()=>f.updateCachedMediaItemMetadata('DUP',{rating:5}),/ambiguous/);
    assert.throws(()=>f.commitCachedMediaItemMetadata('DUP',{rating:5}),/ambiguous/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),padded);
  });
}

test('manual-feed refresh preserves unrelated rows and never guesses an ambiguous ID',t=>{
  const exposing=source.replace('module.exports = {','module.exports = { updateCachedMediaItem, findCachedMediaItem,');
  assert.notEqual(exposing,source);
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing});
  const rows=[{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'UNAVAILABLE',rating:4,loved:true}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  assert.throws(()=>f.findCachedMediaItem('DUP'),/ambiguous/);
  const recovered=f.findCachedMediaItem('UNAVAILABLE');
  assert.equal(recovered.rating,4);assert.equal(recovered.loved,true);
  f.updateCachedMediaItem({...recovered,googleBaseUrl:'https://lh3.googleusercontent.com/recovered'});
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.deepEqual(saved.slice(0,2),rows.slice(0,2));assert.equal(saved[2].rating,4);assert.equal(saved[2].loved,true);
  const before=fs.readFileSync(f.cache,'utf8');
  assert.throws(()=>f.updateCachedMediaItem({id:'DUP',rating:10}),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

test('manual-feed individual paths refuse padded-ID collisions without blocking unrelated edits',t=>{
  const exposing=source.replace('module.exports = {','module.exports = { updateCachedMediaItem, findCachedMediaItem,');
  assert.notEqual(exposing,source);
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing});
  const rows=[{id:'DUP',rating:8},{id:' DUP ',rating:9},{id:'OK',rating:4}];
  const before=JSON.stringify(rows), operations=[
    ()=>f.findCachedMediaItem('DUP'),
    ()=>f.updateCachedMediaItemMetadata('DUP',{rating:5}),
    ()=>f.updateCachedMediaItem({id:'DUP',rating:5})
  ];
  const observations=operations.map(operation=>{
    fs.writeFileSync(f.cache,before);
    let error;try{operation();}catch(caught){error=caught;}
    return {ambiguous:/ambiguous/.test(error?.message??''), unchanged:fs.readFileSync(f.cache,'utf8')===before};
  });
  assert.deepEqual(observations,operations.map(()=>({ambiguous:true,unchanged:true})));
  assert.equal(f.updateCachedMediaItemMetadata('OK',{rating:7}).rating,7);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[...rows.slice(0,2),{...rows[2],rating:7}]);
});

test('manual-feed metadata path respects test-mode write suppression',t=>{
  const f=fixture(t,{manualFeeds:true,nodeEnv:'test'});
  const before=JSON.stringify([{id:'EDIT',rating:4},{id:'DUP',rating:8},{id:'DUP',rating:9}]);
  fs.writeFileSync(f.cache,before);
  assert.equal(f.updateCachedMediaItemMetadata('EDIT',{rating:7}).rating,7);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

for (const manualFeeds of [false,true]) {
  test(`Google refresh preserves unrelated rows and refuses ambiguous targets (manual feeds=${manualFeeds})`,async t=>{
    const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
    assert.notEqual(exposing,source);
    const f=fixture(t,{manualFeeds,serviceSource:exposing,fetchImpl:async()=>({
      ok:true,json:async()=>({mediaItems:[
        {id:'DUP',baseUrl:'https://lh3.googleusercontent.com/duplicate'},
        {id:'REPAIR',baseUrl:'https://lh3.googleusercontent.com/repaired',mimeType:'image/jpeg'}]})
    })});
    const rows=[
      {id:'DUP',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/first',rating:8},
      {id:'DUP',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/second',rating:9},
      {id:'UNAVAILABLE',rating:5,custom:'retain unavailable'},
      {id:'REPAIR',rating:4,loved:true,isBroken:true,custom:'keep',googlePickerSessionId:'fixture-session'}
    ];
    const before=JSON.stringify(rows);fs.writeFileSync(f.cache,before);
    await assert.rejects(f.refreshCachedMediaItem('DUP'),/ambiguous/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),before,'an ambiguous target must not rewrite the cache');
    assert.equal(f.calls.length,0,'ambiguity is rejected before the provider request');
    const {row:repaired,superseded}=await f.refreshCachedMediaItem('REPAIR');assert.equal(superseded,false);
    assert.equal(repaired.rating,4);assert.equal(repaired.loved,true);
    const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
    assert.deepEqual(saved.slice(0,3),rows.slice(0,3),'unrelated raw rows remain');
    assert.equal(saved[3].rating,4);assert.equal(saved[3].loved,true);
    assert.equal(saved[3].isBroken,true);assert.equal(saved[3].custom,'keep');
    assert.equal(saved[3].googleBaseUrl,'https://lh3.googleusercontent.com/repaired');
    assert.equal(f.calls.length,1);
  });
}

test('unconfigured ambiguous automatic refresh never falls back to old image content',async t=>{
  const f=fixture(t,{fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
    ? {ok:true,json:async()=>({mediaItems:[{id:'DUP',baseUrl:'https://lh3.googleusercontent.com/duplicate'}]})}
    : {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes}});
  const rows=[{id:'DUP',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/first',googleBaseUrlFetchedAt:1},
    {id:'DUP',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/second',googleBaseUrlFetchedAt:1}];
  const before=JSON.stringify(rows);fs.writeFileSync(f.cache,before);
  await assert.rejects(f.fetchMediaItemBytes('DUP'),/ambiguous/);
  assert.equal(f.calls.length,0,'no provider or stale image content request');
  assert.equal(fs.existsSync(path.join(f.media,'DUP.jpg')),false);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

for (const [scenario,stamp] of [['provider failure',1],['fresh cached URL',Date.now()]]) {
  test(`unconfigured ambiguous ${scenario} never fetches remote bytes, but keeps local bytes available`,async t=>{
    const f=fixture(t,{fetchImpl:async url=>{
      if (String(url).startsWith('https://photospicker.googleapis.com/')) throw new Error('fixture Picker unavailable');
      return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
    }});
    const rows=[{id:'DUP',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/first',googleBaseUrlFetchedAt:stamp},
      {id:'DUP',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/second',googleBaseUrlFetchedAt:stamp}];
    const before=JSON.stringify(rows);fs.writeFileSync(f.cache,before);
    await assert.rejects(f.fetchMediaItemBytes('DUP'),/ambiguous/);
    assert.equal(f.calls.length,0,'no provider or cached-base request');
    assert.equal(fs.existsSync(path.join(f.media,'DUP.jpg')),false);
    assert.equal(fs.readFileSync(f.cache,'utf8'),before);
    fs.writeFileSync(path.join(f.media,'DUP.jpg'),bytes);
    assert.deepEqual((await f.fetchMediaItemBytes('DUP')).buffer,bytes,'pre-existing bytes remain readable');
    assert.equal(f.calls.length,0);assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  });
}

for (const manualFeeds of [false,true]) {
  test(`Google refresh rejects duplicate matching Picker IDs without applying a provider row (manual feeds=${manualFeeds})`,async t=>{
    const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
    assert.notEqual(exposing,source);
    const f=fixture(t,{manualFeeds,nodeEnv:'test',serviceSource:exposing,fetchImpl:async()=>({
      ok:true,json:async()=>({mediaItems:[
        {id:'OTHER',baseUrl:'https://lh3.googleusercontent.com/other'},
        {id:'ROW',baseUrl:'https://lh3.googleusercontent.com/first'},
        {id:'ROW',baseUrl:'https://lh3.googleusercontent.com/second'}
      ]})
    })});
    const before=JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',
      googleBaseUrl:'https://lh3.googleusercontent.com/old',rating:8,loved:true}]);
    fs.writeFileSync(f.cache,before);
    const writes=f.io.filter(([method])=>method==='writeFileSync'||method==='renameSync').length;
    await assert.rejects(f.refreshCachedMediaItem('ROW'),/Duplicate selected media identity/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),before,'no Picker row is applied');
    assert.equal(f.io.filter(([method])=>method==='writeFileSync'||method==='renameSync').length,writes);
    assert.equal(f.calls.length,1,'the actual isolated Picker listing was read');
  });
}

for (const manualFeeds of [false,true]) {
  test(`ambiguous Picker refresh cannot fall back to stale content (manual feeds=${manualFeeds})`,async t=>{
    const f=fixture(t,{manualFeeds,nodeEnv:'test',fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
      ? {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/first'},
        {id:'ROW',baseUrl:'https://lh3.googleusercontent.com/second'}]})}
      : {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes}});
    const before=JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',
      googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1,rating:8}]);
    fs.writeFileSync(f.cache,before);
    await assert.rejects(f.fetchMediaItemBytes('ROW'),/Duplicate selected media identity/);
    assert.equal(f.calls.length,1,'no cached-base or fallback content request');
    assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);
    assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  });
}

test('a malformed trailing Picker row fails the refresh without applying the earlier match',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  assert.notEqual(exposing,source);
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>({ok:true,json:async()=>({mediaItems:[
    {id:'ROW',baseUrl:'https://lh3.googleusercontent.com/first'},null
  ]})})});
  const before=JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',rating:8}]);
  fs.writeFileSync(f.cache,before);
  await assert.rejects(f.refreshCachedMediaItem('ROW'),/Invalid Picker media item/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

for (const manualFeeds of [false,true]) {
  for (const [shape,rows] of [
    ['null between duplicates',[{id:'ROW'},null,{id:'ROW'}]],
    ['null after duplicates',[{id:'ROW'},{id:'ROW'},null]],
    ['missing ID after match',[{id:'ROW'},{}]],
    ['null ID without match',[{id:null}]],
    ['numeric ID without match',[{id:42}]],
    ['empty ID without match',[{id:''}]],
    ['padded ID after match',[{id:'ROW'},{id:' ROW '}]]
  ]) {
    test(`malformed Picker rows cannot trigger content fallback (manual feeds=${manualFeeds}, ${shape})`,async t=>{
      const f=fixture(t,{manualFeeds,nodeEnv:'test',fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
        ? {ok:true,json:async()=>({mediaItems:rows})}
        : {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes}});
      const before=JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',
        googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1,rating:8}]);
      fs.writeFileSync(f.cache,before);
      await assert.rejects(f.fetchMediaItemBytes('ROW'),error=>error.code==='GOOGLE_PICKER_IDENTITY_UNCERTAIN');
      assert.equal(f.calls.length,1);assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);
      assert.equal(fs.readFileSync(f.cache,'utf8'),before);
    });
  }
}

test('a duplicate on final Picker retry rejects without a later content request',async t=>{
  const f=fixture(t,{manualFeeds:true,nodeEnv:'test',fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
    ? {ok:true,json:async()=>({mediaItems:[{id:'ROW'},{id:'ROW'}]})}
    : {ok:false,status:403}});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',
    googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
  await assert.rejects(f.fetchMediaItemBytes('ROW'),error=>error.code==='GOOGLE_PICKER_IDENTITY_UNCERTAIN');
  assert.equal(f.calls.length,2,'one failed old-content request and one Picker listing');
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);
});

test('legacy media does not fall back to an older source after observing a newer one',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;});const gate=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{nodeEnv:'test',fetchImpl:async url=>{
    if(String(url).startsWith('https://photospicker.googleapis.com/')){
      ready();await gate;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/ignored'}]})};
    }
    return String(url).includes('/new') ? {ok:false,status:404}
      : {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const old={id:'ROW',googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1};
  fs.writeFileSync(f.cache,JSON.stringify([old]));const pending=f.fetchMediaItemBytes('ROW');await started;
  const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,newer);release();
  await assert.rejects(pending,/fetch failed \(404\)/);
  assert.equal(f.calls.length,2);assert.ok(String(f.calls[1][0]).includes('/new'));
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

for(const manualFeeds of [false,true]) {
  test(`delayed Google refresh retains newer curation (manual feeds=${manualFeeds})`,async t=>{
    let release,ready;const started=new Promise(resolve=>{ready=resolve;});
    const gate=new Promise(resolve=>{release=resolve;});
    const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
    const f=fixture(t,{manualFeeds,serviceSource:exposing,fetchImpl:async()=>{
      ready();await gate;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/refreshed',mimeType:'image/jpeg'}]})};
    }});
    fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',
      googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1,
      rating:3,loved:false,width:640,height:360,isBroken:true,custom:'retain'}]));
    const pending=f.refreshCachedMediaItem('ROW');await started;
    f.updateCachedMediaItemMetadata('ROW',{rating:8,loved:true,width:1920,height:1080});
    release();const {row:result,superseded}=await pending;assert.equal(superseded,false);
    const saved=JSON.parse(fs.readFileSync(f.cache,'utf8')).find(item=>item.id==='ROW');
    assert.equal(saved.rating,8);assert.equal(saved.loved,true);assert.equal(saved.width,1920);assert.equal(saved.height,1080);
    assert.equal(saved.isBroken,true);assert.equal(saved.custom,'retain');
    assert.equal(saved.googleBaseUrl,'https://lh3.googleusercontent.com/refreshed');
    assert.equal(result.rating,8);assert.equal(result.loved,true);assert.equal(f.calls.length,1);
  });
}

for (const [initial,newer] of [[undefined,2560],[0,null]]) {
  test(`delayed Google refresh preserves a newer raw width (${initial} to ${newer})`,async t=>{
    let release,ready;const started=new Promise(resolve=>{ready=resolve;});const gate=new Promise(resolve=>{release=resolve;});
    const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
    const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>{
      ready();await gate;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mediaFileMetadata:{width:'4000',height:'3000'}}}]})};
    }});
    const row={id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',rating:8};
    if(initial!==undefined)row.width=initial;
    fs.writeFileSync(f.cache,JSON.stringify([row]));const pending=f.refreshCachedMediaItem('ROW');await started;
    f.updateCachedMediaItemMetadata('ROW',{width:newer});release();await pending;
    assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0].width,newer);
  });
}

for (const olderRows of [[],[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/a'},
  {id:'ROW',baseUrl:'https://lh3.googleusercontent.com/b'}]]) {
  test(`newer Google source wins over a ${olderRows.length ? 'duplicate' : 'missing'} older Picker response`,async t=>{
    let release,ready;const started=new Promise(resolve=>{ready=resolve;});const gate=new Promise(resolve=>{release=resolve;});
    const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
    const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>{ready();await gate;return {ok:true,json:async()=>({mediaItems:olderRows})};}});
    const old={id:'ROW',googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',rating:8};
    fs.writeFileSync(f.cache,JSON.stringify([old]));const pending=f.refreshCachedMediaItem('ROW');await started;
    const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
    fs.writeFileSync(f.cache,newer);release();const {row:result,superseded}=await pending;assert.equal(superseded,true);
    assert.equal(result.googleBaseUrl,'https://lh3.googleusercontent.com/new');assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
  });
}

test('delayed Google refresh does not recreate a removed cache row',async t=>{
  let release,ready;const started=new Promise(resolve=>{ready=resolve;});const gate=new Promise(resolve=>{release=resolve;});
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>{
    ready();await gate;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/stale'}]})};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old'}]));
  const pending=f.refreshCachedMediaItem('ROW');await started;
  fs.writeFileSync(f.cache,'[]');release();assert.deepEqual(await pending,{row:null,superseded:true,source:null});
  assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
});

test('older Google refresh does not replace a newer source observation',async t=>{
  let release,ready;const started=new Promise(resolve=>{ready=resolve;});const gate=new Promise(resolve=>{release=resolve;});
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>{
    ready();await gate;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/stale'}]})};
  }});
  const initial={id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1,rating:3};
  fs.writeFileSync(f.cache,JSON.stringify([initial]));const pending=f.refreshCachedMediaItem('ROW');await started;
  const newer=JSON.stringify([{...initial,googleBaseUrl:'https://lh3.googleusercontent.com/newer',googleBaseUrlFetchedAt:2,rating:8}]);
  fs.writeFileSync(f.cache,newer);release();const {row:result,superseded}=await pending;assert.equal(superseded,true);
  assert.equal(result.googleBaseUrl,'https://lh3.googleusercontent.com/newer');assert.equal(result.rating,8);
  assert.equal(fs.readFileSync(f.cache,'utf8'),newer,'no stale source write');
});

test('out-of-order Google refreshes retain the newer response',async t=>{
  const releases=[],started=[];const ready=()=>new Promise(resolve=>started.push(resolve));
  const firstStarted=ready(),secondStarted=ready();let count=0;
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>{
    const index=count++;started[index]();await new Promise(resolve=>{releases[index]=resolve;});
    return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/'+(index?'newer':'older')}]})};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1,rating:8}]));
  const first=f.refreshCachedMediaItem('ROW');await firstStarted;const second=f.refreshCachedMediaItem('ROW');await secondStarted;
  releases[1]();assert.equal((await second).row.googleBaseUrl,'https://lh3.googleusercontent.com/newer');
  const afterNewer=fs.readFileSync(f.cache,'utf8');releases[0]();
  const firstResult=await first;assert.equal(firstResult.superseded,true);assert.equal(firstResult.row.googleBaseUrl,'https://lh3.googleusercontent.com/newer');
  assert.equal(fs.readFileSync(f.cache,'utf8'),afterNewer);assert.equal(f.calls.length,2);
});

test('manual-feed refresh does not normalize an unknown saved permanent value',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>({ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/refreshed'}]})})});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',loved:'unknown',rating:4}]));
  await f.refreshCachedMediaItem('ROW');
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'))[0];assert.equal(saved.loved,'unknown');assert.equal(saved.rating,4);
});

// Repeated incoming identities are ambiguous, even if the rows look identical.
for (const shape of ['identical-flat','conflicting-flat','conflicting-nested']) {
  test('manual Picker rejects incoming duplicate IDs without writes ('+shape+')',async t=>{
    const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
    const {initializeManualFeedStore}=require('./manualFeedStore.js');
    const {createManualFeedService}=require('./manualFeedService.js');
    const f=fixture(t,{manualFeeds:true}),db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const store=initializeManualFeedStore(db),reference={source:'google',id:'DUPLICATE'};
    const created=store.create({requestId:randomUUID(),name:'Fixture',members:[reference]},()=>true);
    const service=createManualFeedService({store,observeOwners:()=>({local:{status:'available',collections:{}},
      google:{status:'available',items:f.getCachedMediaItemsForIdentity()}})});
    const original={id:'DUPLICATE',googleBaseUrl:'https://lh3.googleusercontent.com/original',
      googlePickerSessionId:'fixture-session',rating:8,loved:true,custom:'retained'};
    fs.writeFileSync(f.cache,JSON.stringify([original]));
    const media=path.join(f.media,'DUPLICATE.jpg');fs.writeFileSync(media,bytes);
    const item=(baseUrl,createTime,width,height)=>{
      const file={baseUrl,mimeType:'image/jpeg',mediaFileMetadata:{width,height}};
      return shape==='conflicting-nested' ? {id:'DUPLICATE',createTime,mediaFile:file} : {id:'DUPLICATE',createTime,...file};
    };
    const first=item('https://lh3.googleusercontent.com/first','2010-01-01T00:00:00Z','640','480');
    const second=shape==='identical-flat'?structuredClone(first)
      :item('https://lh3.googleusercontent.com/second','2020-01-01T00:00:00Z','480','640');
    const beforeChanges=db.prepare('SELECT total_changes() AS n').get().n;
    const beforeCache=fs.readFileSync(f.cache,'utf8');
    const beforeIo=f.io.length;let inventories=0,downloads=0;
    await assert.rejects(f.syncGoogleAlbum('fixture-session',{
      withReferenceInventory:callback=>{inventories++;return store.withReferenceInventory(callback);},
      listMediaItems:async()=>({mediaItems:[{id:'UNIQUE',baseUrl:'https://lh3.googleusercontent.com/unique'},first,second]}),
      downloadMediaItems:async()=>{downloads++;}
    }),/Duplicate selected media identity/);
    assert.equal(inventories,0,'reject before entering the writer admission');
    assert.equal(downloads,0,'reject before starting a downloader');
    assert.equal(f.io.length,beforeIo,'reject before cache or media I/O');
    assert.equal(fs.readFileSync(f.cache,'utf8'),beforeCache);
    assert.deepEqual(store.read(created.id).members,[reference]);
    assert.equal(service.read(created.id).members[0].status,'resolved');
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n,beforeChanges);
    assert.deepEqual(fs.readFileSync(media),bytes);assert.equal(f.calls.length,0);
  });
}

test('manual Picker detects duplicate IDs across provider pages before cache or media effects',async t=>{
  let page=0,downloads=0,inventories=0;
  const f=fixture(t,{manualFeeds:true,fetchImpl:async()=>({ok:true,json:async()=>++page===1
    ? {mediaItems:[{id:'PAGED',baseUrl:'https://lh3.googleusercontent.com/first'}],nextPageToken:'next'}
    : {mediaItems:[{id:'PAGED',baseUrl:'https://lh3.googleusercontent.com/second'}]}})});
  const before=JSON.stringify([{id:'PAGED',rating:8,googlePickerSessionId:'original-session'}]);
  fs.writeFileSync(f.cache,before);const beforeIo=f.io.length;
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{
    withReferenceInventory:()=>{inventories++;},downloadMediaItems:async()=>{downloads++;}
  }),/Duplicate selected media identity/);
  assert.equal(f.calls.length,2);assert.match(f.calls[1][0],/pageToken=next/);
  assert.equal(inventories,0);assert.equal(downloads,0);assert.equal(f.io.length,beforeIo);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

test('a unique refresh is not blocked by duplicate unrelated Picker items',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  assert.notEqual(exposing,source);
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>({ok:true,json:async()=>({mediaItems:[
    {id:'ROW',baseUrl:'https://lh3.googleusercontent.com/fresh'},
    {id:'OTHER',baseUrl:'https://lh3.googleusercontent.com/a'},
    {id:'OTHER',baseUrl:'https://lh3.googleusercontent.com/b'}
  ]})})});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',rating:8}]));
  const {row,superseded}=await f.refreshCachedMediaItem('ROW');
  assert.equal(superseded,false);assert.equal(row.googleBaseUrl,'https://lh3.googleusercontent.com/fresh');
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0].rating,8);
});

test('manual-feed Picker sync preserves ambiguous rows while repairing a unique photo',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const rows=[{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'REPAIR',rating:4,loved:true,custom:'keep'},
    {id:'UNAVAILABLE',rating:2},{malformed:'retain'}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  let cleaned=0,downloaded;
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
    now:new Date('2026-12-04T00:00:00Z'),
    listMediaItems:async()=>({mediaItems:[
      {id:'REPAIR',baseUrl:'https://lh3.googleusercontent.com/repaired',mimeType:'image/jpeg'},
      {id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}]}),
    cleanMediaFiles:()=>{cleaned++;},downloadMediaItems:async items=>{downloaded=items;}
  });
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.deepEqual(saved.filter(row=>row?.id==='DUP'),rows.slice(0,2));
  assert.deepEqual(saved.find(row=>row?.id==='UNAVAILABLE'),rows[3]);
  assert.deepEqual(saved.find(row=>row?.malformed),rows[4]);
  const repaired=saved.find(row=>row?.id==='REPAIR');
  assert.equal(repaired.rating,4);assert.equal(repaired.loved,true);assert.equal(repaired.custom,'keep');
  assert.equal(repaired.googleBaseUrl,'https://lh3.googleusercontent.com/repaired');
  assert.ok(saved.some(row=>row?.id==='NEW'));
  assert.equal(cleaned,0,'unknown raw rows cannot authorize orphan deletion');
  assert.deepEqual(downloaded.map(row=>row.id).sort(),['NEW','REPAIR']);assert.equal(f.calls.length,0);
});

test('manual-feed Picker sync refuses a selected ambiguous ID without changing the cache',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const before=JSON.stringify([{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'OTHER',rating:4}]);
  fs.writeFileSync(f.cache,before);
  let effects=0;
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
    listMediaItems:async()=>({mediaItems:[{id:'DUP',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    cleanMediaFiles:()=>{effects++;},downloadMediaItems:async()=>{effects++;}
  }),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(effects,0);
});

for (const manualFeeds of [false,true]) {
  test(`pending reviewed source survives ordinary cache retention (manual feeds=${manualFeeds})`,async t=>{
    const {associateReviewedGoogleSource,undoReviewedGoogleSource,GOOGLE_SOURCE_UNDO}=require('../domain/googleSourceReview.js');
    const f=fixture(t,{manualFeeds});
    const old={id:'PENDING',source:'google_photos',url:f.buildGooglePhotoProxyUrl('PENDING'),
      googleBaseUrl:'https://lh3.googleusercontent.com/old',googlePickerSessionId:'old-session',
      googleBaseUrlFetchedAt:1,addedAt:'2020-01-01T00:00:00.000Z',rating:7};
    const pending=associateReviewedGoogleSource(old,{googleBaseUrl:'https://lh3.googleusercontent.com/new',
      googlePickerSessionId:'new-session',googleBaseUrlFetchedAt:2},digestOf('old-photo'));
    const ordinary=Array.from({length:13},(_,i)=>({id:`OTHER_${i}`,googleBaseUrl:`https://lh3.googleusercontent.com/${i}`,
      addedAt:'2026-12-01T00:00:00.000Z'}));
    fs.writeFileSync(f.cache,JSON.stringify([pending,...ordinary]));
    fs.writeFileSync(path.join(f.media,'PENDING.jpg'),'old-photo');
    await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
      now:new Date('2026-12-12T00:00:00Z'),poolPolicy:{maxPhotos:12,retentionDays:30},
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}});
    const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
    const kept=saved.find(item=>item.id==='PENDING');
    assert.deepEqual(kept?.[GOOGLE_SOURCE_UNDO],pending[GOOGLE_SOURCE_UNDO]);
    assert.equal(undoReviewedGoogleSource(kept)?.googleBaseUrl,old.googleBaseUrl);
    assert.equal(fs.readFileSync(path.join(f.media,'PENDING.jpg'),'utf8'),'old-photo');
    assert.ok(saved.some(item=>item.id.startsWith('OTHER_')),'ordinary retention still operates');
  });
}

test('manual-feed sync applies retention to ordinary photos and retains unresolved evidence',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const ordinary=Array.from({length:14},(_,i)=>({id:'PHOTO_'+i,googleBaseUrl:'https://lh3.googleusercontent.com/'+i}));
  const anomalies=[{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'UNAVAILABLE',rating:4}];
  fs.writeFileSync(f.cache,JSON.stringify([...ordinary,...anomalies]));
  let cleaned=0,downloaded;
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
    now:new Date('2026-12-04T00:00:00Z'),poolPolicy:{maxPhotos:12},
    listMediaItems:async()=>({mediaItems:[{id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    cleanMediaFiles:()=>{cleaned++;},downloadMediaItems:async items=>{downloaded=items;}
  });
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.equal(saved.filter(row=>row?.id?.startsWith('PHOTO_')||row?.id==='NEW').length,12);
  assert.deepEqual(saved.filter(row=>row?.id==='DUP'),anomalies.slice(0,2));
  assert.deepEqual(saved.find(row=>row?.id==='UNAVAILABLE'),anomalies[2]);
  assert.equal(cleaned,0,'unresolved rows defer orphan cleanup');assert.equal(downloaded.length,12);
  // An explicit fixture repair clears the condition; no failure latch survives.
  fs.writeFileSync(f.cache,JSON.stringify(saved.filter(row=>!['DUP','UNAVAILABLE'].includes(row.id))));
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
    now:new Date('2026-12-04T00:00:00Z'),poolPolicy:{maxPhotos:12},
    listMediaItems:async()=>({mediaItems:[]}),
    cleanMediaFiles:()=>{cleaned++;},downloadMediaItems:async()=>{}
  });
  assert.equal(cleaned,1,'cleanup resumes after the underlying anomalies are repaired');
});

for (const loved of [false,true]) {
  test(`manual-feed Google reference under cache retention (permanent=${loved})`,async t=>{
    const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
    const {initializeManualFeedStore}=require('./manualFeedStore.js');
    const {createManualFeedService}=require('./manualFeedService.js');
    const f=fixture(t,{manualFeeds:true}),db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const store=initializeManualFeedStore(db),reference={source:'google',id:'REF_TARGET'};
    const created=store.create({requestId:randomUUID(),name:'Fixture',members:[reference]},()=>true);
    const service=createManualFeedService({store,observeOwners:()=>({local:{status:'available',collections:{}},
      google:{status:'available',items:f.getCachedMediaItemsForIdentity()}})});
    const row=(id,extra={})=>({id,googleBaseUrl:'https://lh3.googleusercontent.com/'+id,
      addedAt:'2026-12-01T00:00:00.000Z',rating:7,loved:false,...extra});
    const initial=[row('REF_TARGET',{loved}),...Array.from({length:12},(_,i)=>row('OTHER_'+i))];
    fs.writeFileSync(f.cache,JSON.stringify(initial));
    const mediaFile=path.join(f.media,'REF_TARGET.jpg');fs.writeFileSync(mediaFile,bytes);
    assert.equal(service.read(created.id).members[0].status,'resolved');
    const sync=items=>f.syncGoogleAlbum('fixture-session',{withReferenceInventory:store.withReferenceInventory,now:new Date('2026-12-10T00:00:00.000Z'),
      poolPolicy:{maxPhotos:12,retentionDays:365},listMediaItems:async()=>({mediaItems:items}),downloadMediaItems:async()=>{}});
    await sync([]);
    const after=JSON.parse(fs.readFileSync(f.cache,'utf8'));
    assert.deepEqual(store.read(created.id).members,[reference],'feed membership is not removed');
    assert.equal(service.read(created.id).members[0].status,'resolved');
    assert.equal(after.find(item=>item.id==='REF_TARGET').rating,7);
    assert.equal(after.find(item=>item.id==='REF_TARGET').loved,loved, 'protection does not set permanent');
    assert.equal(fs.existsSync(mediaFile),true,'referenced local media survives cleanup');
    const revision=store.readPlaybackControl(created.id).revision;
    store.deleteFeed(created.id,revision,()=>true);
    await sync([{id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}]);
    const later=JSON.parse(fs.readFileSync(f.cache,'utf8'));
    assert.equal(later.some(item=>item.id==='REF_TARGET'),loved, 'last-reference removal permits normal policy');
    assert.equal(fs.existsSync(mediaFile),loved);
    assert.equal(f.calls.length,0,'no provider transport in the fixture');
  });
}

test('Google sync observes a reference added during the held Picker request',async t=>{
  const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const f=fixture(t,{manualFeeds:true}),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db),reference={source:'google',id:'HELD'};
  const row=id=>({id,googleBaseUrl:'https://lh3.googleusercontent.com/'+id,addedAt:'2026-12-01T00:00:00Z',rating:8});
  fs.writeFileSync(f.cache,JSON.stringify([row('HELD'),...Array.from({length:12},(_,i)=>row('OTHER_'+i))]));
  fs.writeFileSync(path.join(f.media,'HELD.jpg'),bytes);
  let release,started;const pending=new Promise(resolve=>{release=resolve;});
  const waiting=new Promise(resolve=>{started=resolve;});
  const run=f.syncGoogleAlbum('fixture-session',{withReferenceInventory:store.withReferenceInventory,
    now:new Date('2026-12-10T00:00:00Z'),poolPolicy:{maxPhotos:12,retentionDays:365},
    listMediaItems:()=>{started();return pending;},downloadMediaItems:async()=>{}});
  await waiting;
  store.create({requestId:randomUUID(),name:'Fixture feed',members:[reference]},()=>true);
  release({mediaItems:[]});await run;
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.equal(saved.find(item=>item.id==='HELD').rating,8);
  assert.equal(fs.existsSync(path.join(f.media,'HELD.jpg')),true);
  assert.equal(f.calls.length,0);
});

for (const manualFeeds of [false,true]) {
  test(`cache index custody preserves unindexed files through consecutive syncs (manual feeds=${manualFeeds})`,async t=>{
    const f=fixture(t,{manualFeeds}),orphan=path.join(f.media,'ORPHAN.jpg');
    fs.unlinkSync(f.cache);fs.writeFileSync(orphan,bytes);
    let downloads=0;
    const options={withReferenceInventory:emptyReferenceInventory,
      ...(manualFeeds?{readReviewProtectedIds:()=>new Set()}:{}),
      listMediaItems:async()=>({mediaItems:[{id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}]}),
      downloadMediaItems:async()=>{downloads++;}};
    await f.syncGoogleAlbum('fixture-session',options);
    assert.equal(fs.existsSync(orphan),true,'an unindexed local image must not be deleted');
    assert.deepEqual(fs.readFileSync(orphan),bytes);
    assert.ok(JSON.parse(fs.readFileSync(f.cache,'utf8')).some(row=>row.id==='NEW'));
    await f.syncGoogleAlbum('fixture-session',{...options,listMediaItems:async()=>({mediaItems:[]})});
    assert.deepEqual(fs.readFileSync(orphan),bytes,'a newly created partial index must not authorize later deletion');
    assert.equal(downloads,2);assert.equal(f.calls.length,0);
  });
}

for (const manualFeeds of [false,true]) for (const replacement of ['malformed','valid','missing']) {
  test(`cache index custody detects changed observation before publication (${replacement}, manual feeds=${manualFeeds})`,async t=>{
    const changed=replacement==='missing' ? null : Buffer.from(replacement==='malformed' ? '{synthetic concurrent replacement'
      : JSON.stringify([{id:'LATER',rating:9,googleBaseUrl:'https://lh3.googleusercontent.com/later'}]));
    let cacheStats=0,injected=false,downloads=0;
    const f=fixture(t,{manualFeeds,ioEffects:{lstatSync:(perform,file)=>{
      const stat=perform();
      if(file.endsWith('/google_photos_cache.json') && ++cacheStats===3) {
        // Another writer acts just after the initial observation's final stat.
        if(changed===null) fs.unlinkSync(file); else fs.writeFileSync(file,changed);
        injected=true;
      }
      return stat;
    }}});
    fs.writeFileSync(f.cache,JSON.stringify([{id:'KEEP',rating:8,googleBaseUrl:'https://lh3.googleusercontent.com/keep'}]));
    fs.writeFileSync(path.join(f.media,'KEEP.jpg'),bytes);
    const failure=await f.syncGoogleAlbum('fixture-session',{
      withReferenceInventory:emptyReferenceInventory,
      ...(manualFeeds?{readReviewProtectedIds:()=>new Set()}:{}),
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{downloads++;}
    }).then(()=>null,error=>error);
    assert.equal(injected,true,'the fixture changed the file after the observed stat');
    assert.ok(failure,'the changed observation must be rejected');
    if(changed===null) assert.equal(fs.existsSync(f.cache),false,'the removed cache must not be recreated');
    else assert.deepEqual(fs.readFileSync(f.cache),changed,'the later cache must not be replaced');
    assert.deepEqual(fs.readFileSync(path.join(f.media,'KEEP.jpg')),bytes);
    assert.equal(downloads,0);assert.equal(f.calls.length,0);
    assert.equal(f.io.filter(([op])=>op==='renameSync').length,0,'no cache publication occurred');
  });
}

for (const manualFeeds of [false,true]) {
  test(`cache index custody detects a newly created index before publication (manual feeds=${manualFeeds})`,async t=>{
    const created=Buffer.from(JSON.stringify([{id:'LATER',rating:9,googleBaseUrl:'https://lh3.googleusercontent.com/later'}]));
    let missingStats=0,target='',armed=false,injected=false,downloads=0;
    const f=fixture(t,{manualFeeds,ioEffects:{lstatSync:(perform,file)=>{
      if(armed && file===path.dirname(target)) {
        const parent=perform();fs.writeFileSync(target,created);armed=false;injected=true;return parent;
      }
      try {return perform();} catch(error) {
        if(file.endsWith('/google_photos_cache.json') && error.code==='ENOENT') {
          target=file;if(++missingStats===2) armed=true;
        }
        throw error;
      }
    }}});
    fs.unlinkSync(f.cache);fs.writeFileSync(path.join(f.media,'ORPHAN.jpg'),bytes);
    const failure=await f.syncGoogleAlbum('fixture-session',{
      withReferenceInventory:emptyReferenceInventory,
      ...(manualFeeds?{readReviewProtectedIds:()=>new Set()}:{}),
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{downloads++;}
    }).then(()=>null,error=>error);
    assert.equal(injected,true,'the fixture created an index after the missing observation');
    assert.ok(failure,'the new index must be rejected before publication');
    assert.deepEqual(fs.readFileSync(f.cache),created);
    assert.deepEqual(fs.readFileSync(path.join(f.media,'ORPHAN.jpg')),bytes);
    assert.equal(downloads,0);assert.equal(f.calls.length,0);
    assert.equal(f.io.filter(([op])=>op==='renameSync').length,0,'no cache publication occurred');
  });
}

test('cache index custody refuses malformed legacy cache before writing or cleanup',async t=>{
  for (const bad of [Buffer.from('{malformed'),Buffer.from('{}'),Buffer.from('["\xff"]','binary')]) {
    const f=fixture(t),orphan=path.join(f.media,'ORPHAN.jpg');
    fs.writeFileSync(f.cache,bad);fs.writeFileSync(orphan,bytes);
    let downloads=0;
    await assert.rejects(f.syncGoogleAlbum('fixture-session',{
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{downloads++;}
    }));
    assert.deepEqual(fs.readFileSync(f.cache),bad);
    assert.deepEqual(fs.readFileSync(orphan),bytes);
    assert.equal(downloads,0);assert.equal(f.calls.length,0);
  }
});

test('cache index custody preserves unindexed bytes after reviewed partial-index creation',async t=>{
  const f=fixture(t,{manualFeeds:true}),orphan=path.join(f.media,'ORPHAN.jpg');
  fs.unlinkSync(f.cache);fs.writeFileSync(orphan,bytes);
  const item={id:'NEW',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const result=f.appendReviewedNewMediaItems([item],'fixture-session',f.getGoogleAuthorizationEpoch(),new Set());
  assert.equal(result.rows.length,1);
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,readReviewProtectedIds:()=>new Set(),
    listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}});
  assert.deepEqual(fs.readFileSync(orphan),bytes);assert.equal(f.calls.length,0);
});

for (const manualFeeds of [false,true]) {
  test(`cache index custody permits normal first import (manual feeds=${manualFeeds})`,async t=>{
    const f=fixture(t,{manualFeeds});fs.unlinkSync(f.cache);let downloads=0;
    await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
      ...(manualFeeds?{readReviewProtectedIds:()=>new Set()}:{}),
      listMediaItems:async()=>({mediaItems:[{id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}]}),
      downloadMediaItems:async()=>{downloads++;}});
    assert.ok(JSON.parse(fs.readFileSync(f.cache,'utf8')).some(row=>row.id==='NEW'));
    assert.equal(downloads,1);assert.equal(f.calls.length,0);
  });
}

for (const manualFeeds of [false,true]) {
  test(`cache index custody cleans an indexed expired item but keeps an unindexed file (manual feeds=${manualFeeds})`,async t=>{
    const f=fixture(t,{manualFeeds}),old=path.join(f.media,'OLD.jpg'),orphan=path.join(f.media,'ORPHAN.jpg');
    fs.writeFileSync(f.cache,JSON.stringify([{id:'OLD',googleBaseUrl:'https://lh3.googleusercontent.com/old',addedAt:'2020-01-01T00:00:00.000Z'}]));
    fs.writeFileSync(old,bytes);fs.writeFileSync(orphan,bytes);
    await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,
      now:new Date('2026-12-16T00:00:00.000Z'),poolPolicy:{retentionDays:30},
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}});
    assert.equal(fs.existsSync(old),false,'a known indexed row removed by policy may still be cleaned');
    assert.deepEqual(fs.readFileSync(orphan),bytes,'an unindexed image is not authorized for cleanup');
    assert.equal(f.calls.length,0);
  });
}

test('cache index custody treats unreadable cache as unavailable',async t=>{
  const denied=Object.assign(new Error('fixture access denied'),{code:'EACCES'});
  const f=fixture(t,{onOpen:file=>{if(file.endsWith('google_photos_cache.json'))throw denied;}});
  const before=Buffer.from('[]');fs.writeFileSync(f.cache,before);fs.writeFileSync(path.join(f.media,'ORPHAN.jpg'),bytes);
  let downloads=0;
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{listMediaItems:async()=>({mediaItems:[]}),
    downloadMediaItems:async()=>{downloads++;}}));
  assert.deepEqual(fs.readFileSync(f.cache),before);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'ORPHAN.jpg')),bytes);assert.equal(downloads,0);
});

test('cache index custody accepts a valid index larger than the review bound',async t=>{
  const f=fixture(t);fs.writeFileSync(f.cache,'['+' '.repeat(8*1024*1024)+']');
  await f.syncGoogleAlbum('fixture-session',{listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[]);assert.equal(f.calls.length,0);
});

test('cache index custody refuses cleanup with a malformed retained inventory',t=>{
  const f=fixture(t),orphan=path.join(f.media,'ORPHAN.jpg');
  fs.writeFileSync(orphan,bytes);
  for(const invalid of [null,{id:42},{id:''}]) {
    assert.doesNotThrow(()=>f.cleanOrphanedMediaFiles([invalid],new Set(['ORPHAN'])));
    assert.deepEqual(fs.readFileSync(orphan),bytes);
  }
  assert.equal(f.calls.length,0);
});

test('cache index custody refuses a symlinked cache without touching its target',async t=>{
  const f=fixture(t),outside=path.join(f.directory,'other-cache.json'),orphan=path.join(f.media,'ORPHAN.jpg');
  fs.unlinkSync(f.cache);fs.writeFileSync(outside,'[]');fs.symlinkSync(outside,f.cache);fs.writeFileSync(orphan,bytes);
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}}));
  assert.equal(fs.readFileSync(outside,'utf8'),'[]');assert.deepEqual(fs.readFileSync(orphan),bytes);assert.equal(f.calls.length,0);
});

test('Google sync preserves a referenced dangling local file without inventing a row',async t=>{
  const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const f=fixture(t,{manualFeeds:true}),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db);
  store.create({requestId:randomUUID(),name:'Fixture feed',members:[{source:'google',id:'MISSING'}]},()=>true);
  fs.writeFileSync(f.cache,JSON.stringify([{id:'KEEP',googleBaseUrl:'https://lh3.googleusercontent.com/keep'}]));
  fs.writeFileSync(path.join(f.media,'MISSING.jpg'),bytes);fs.writeFileSync(path.join(f.media,'UNREFERENCED.jpg'),bytes);
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:store.withReferenceInventory,
    listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}});
  assert.equal(fs.existsSync(path.join(f.media,'MISSING.jpg')),true);
  assert.equal(fs.existsSync(path.join(f.media,'UNREFERENCED.jpg')),true,'unindexed media is preserved for deliberate recovery');
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8')).some(item=>item.id==='MISSING'),false);
  assert.equal(f.calls.length,0);
});

for (const inventory of [undefined,()=>undefined,()=>{throw new Error('owner unavailable');},callback=>callback({status:'available',complete:true,googleIds:[{}]})]) {
  test('Google sync refuses unavailable or malformed feed inventory before effects',async t=>{
    const f=fixture(t,{manualFeeds:true}),before=JSON.stringify([{id:'KEEP',rating:8,googleBaseUrl:'https://lh3.googleusercontent.com/keep'}]);
    fs.writeFileSync(f.cache,before);fs.writeFileSync(path.join(f.media,'orphan.jpg'),bytes);let downloads=0;
    await assert.rejects(f.syncGoogleAlbum('fixture-session',{withReferenceInventory:inventory,
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{downloads++;}}));
    assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(fs.existsSync(path.join(f.media,'orphan.jpg')),true);
    assert.equal(downloads,0);assert.equal(f.calls.length,0);
  });
}

test('Google sync contains a late asynchronous inventory callback without source writes',async t=>{
  const f=fixture(t,{manualFeeds:true}),before=JSON.stringify([{id:'KEEP',rating:8,googleBaseUrl:'https://lh3.googleusercontent.com/keep'}]);
  fs.writeFileSync(f.cache,before);let late;
  const asyncInventory=callback=>new Promise(resolve=>{late=()=>resolve(callback({status:'available',complete:true,googleIds:[]}));});
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{withReferenceInventory:asyncInventory,
    listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}}),/not confirmed/);
  assert.throws(()=>late(),/admission ended/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(f.calls.length,0);
});

test('Google cache publication occurs under manual-feed SQLite writer admission',async t=>{
  const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');let other,observed=false;
  const f=fixture(t,{manualFeeds:true,ioEffects:{renameSync:perform=>{
    assert.throws(()=>other.exec('BEGIN IMMEDIATE'),/locked|busy/i);observed=true;return perform();
  }}});
  const file=path.join(f.directory,'feed-fixture.sqlite3'),db=new DatabaseSync(file);other=new DatabaseSync(file);
  try {
    other.exec('PRAGMA busy_timeout=0');const store=initializeManualFeedStore(db);
    store.create({requestId:randomUUID(),name:'Fixture feed',members:[{source:'google',id:'KEEP'}]},()=>true);
    fs.writeFileSync(f.cache,JSON.stringify([{id:'KEEP',googleBaseUrl:'https://lh3.googleusercontent.com/keep'}]));
    await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:store.withReferenceInventory,
      listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}});
    assert.equal(observed,true);other.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally { other.close();db.close(); }
});

test('Google sync reports an uncertain result after a cache write without replay',async t=>{
  const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const f=fixture(t,{manualFeeds:true}),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db);
  store.create({requestId:randomUUID(),name:'Fixture feed',members:[{source:'google',id:'KEEP'}]},()=>true);
  fs.writeFileSync(f.cache,JSON.stringify([{id:'KEEP',rating:8,googleBaseUrl:'https://lh3.googleusercontent.com/keep'}]));
  const loseAck=callback=>{store.withReferenceInventory(callback);throw new Error('fixture lost acknowledgement');};
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{withReferenceInventory:loseAck,
    listMediaItems:async()=>({mediaItems:[]}),downloadMediaItems:async()=>{}}),/lost acknowledgement/);
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8')).find(item=>item.id==='KEEP').rating,8);
  assert.equal(f.io.filter(([method])=>method==='renameSync').length,1, 'an uncertain result is not replayed');
});

test('manual-feed sync refuses a padded-ID collision and preserves corrupt cache bytes',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const before=JSON.stringify([{id:' DUP ',rating:8}]);fs.writeFileSync(f.cache,before);
  const options={withReferenceInventory:emptyReferenceInventory,listMediaItems:async()=>({mediaItems:[{id:'DUP',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    cleanMediaFiles:()=>assert.fail('unexpected cleanup'),downloadMediaItems:async()=>assert.fail('unexpected download')};
  await assert.rejects(f.syncGoogleAlbum('fixture-session',options),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  fs.writeFileSync(f.cache,'{bad');
  await assert.rejects(f.syncGoogleAlbum('fixture-session',options));
  assert.equal(fs.readFileSync(f.cache,'utf8'),'{bad');
});

 test('strict cache edit leaves raw bytes intact on failed replacement',t=>{
  let fail=false;
  const f=fixture(t,{ioEffects:{renameSync:(perform)=>{if(fail)throw new Error('rename failed');return perform();}}});
  const before=JSON.stringify([{id:'EDIT',loved:false},{id:'OTHER',url:'legacy'}]);
  fs.writeFileSync(f.cache,before);fail=true;
  assert.throws(()=>f.commitCachedMediaItemMetadata('EDIT',{loved:true}),/rename failed/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  fail=false;f.commitCachedMediaItemMetadata('EDIT',{loved:true});
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0].loved,true);
});


for (const mode of ['retain','unavailable','overlap','missing-index','invalid-index']) {
  test(`actual Picker route, Google cache and SQLite ${mode==='retain'?'retain referenced data':mode==='unavailable'?'refuse unavailable inventory':mode==='overlap'?'defer existing overlap':mode==='missing-index'?'preserve unindexed files':'reject invalid cache'}`,async t=>{
    const admitted=mode!=='unavailable';
    const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
    const {initializeManualFeedStore}=require('./manualFeedStore.js');
    const f=fixture(t,{manualFeeds:true,envValues:{GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:'fixture-secret'},
      tokensState:{accessToken:'fixture-access',refreshToken:'fixture-refresh',expiry:Number.MAX_SAFE_INTEGER},fetchImpl:async(url,options={})=>{
      if(url==='https://photospicker.googleapis.com/v1/sessions' && options.method==='POST')
        return {ok:true,json:async()=>({id:'fixture-session',pickerUri:'https://photos.google.com/picker/fixture'})};
      if(url==='https://photospicker.googleapis.com/v1/sessions/fixture-session')
        return {ok:true,json:async()=>({mediaItemsSet:true})};
      if(url.startsWith('https://photospicker.googleapis.com/v1/mediaItems?'))
        return {ok:true,json:async()=>({mediaItems:mode==='overlap'?[{id:'TARGET',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}}]:[]})};
      throw new Error('Unexpected fixture transport');
    }});
    const db=new DatabaseSync(':memory:'),store=initializeManualFeedStore(db);
    const reference={source:'google',id:'TARGET'};
    store.create({requestId:randomUUID(),name:'Fixture feed',members:[reference]},()=>true);
    const ids=['TARGET',...Array.from({length:12},(_,i)=>'PHOTO_'+i)];
    const before=JSON.stringify(ids.map(id=>({id,googleBaseUrl:'https://lh3.googleusercontent.com/'+id,
      addedAt:'2026-12-01T00:00:00Z',rating:8,loved:false})));
    fs.writeFileSync(f.cache,mode==='invalid-index'?'{bad':before);ids.forEach(id=>fs.writeFileSync(path.join(f.media,id+'.jpg'),bytes));
    if(mode==='missing-index')fs.unlinkSync(f.cache);
    const routeFile=path.join(__dirname,'../routes.js'), routeModule={exports:{}}, nativeRequire=createRequire(routeFile);
    compileFunction(fs.readFileSync(routeFile,'utf8'),['module','require'],{filename:routeFile})(routeModule,
      name=>name==='./services/googlePhotos.js'?f:name==='./services/weather.js'?{}:nativeRequire(name));
    const app=require('express')(),events=[],io={on(){},emit(event,payload){if(event==='google-photos-import-result')events.push(payload);}};
    const state={currentCategory:'Scenic Nature',photosList:[],widgets:{},searchKeywords:{},feedConfigs:{},
      poolPolicies:{'Google Photos':{maxPhotos:12,retentionDays:3650}},excludedKeywords:[],manualLocation:{}};
    routeModule.exports({app,io,state,collections:{},getWeatherData:()=>null,setWeatherData(){},port:0,
      withManualReferenceInventory:admitted?store.withReferenceInventory:()=>{throw new Error('fixture busy owner');},
      readLocalGoogleIdsForReview:()=>new Set(),readPhotoCommentKeysForReview:()=>new Set()});
    const server=http.createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const nativeSet=global.setInterval,nativeClear=global.clearInterval;let tick;
    global.setInterval=callback=>{tick=callback;return {fixture:true};};global.clearInterval=()=>{};
    try {
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/auth/google/picker',{method:'POST',redirect:'manual'});
      assert.equal(response.status,303);assert.equal(typeof tick,'function');await tick();
      assert.deepEqual(events,[mode==='overlap'?{ok:false,reviewRequired:true}:{ok:admitted&&mode!=='invalid-index'}]);
      if(mode==='missing-index'){
        assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[]);
        ids.forEach(id=>assert.deepEqual(fs.readFileSync(path.join(f.media,id+'.jpg')),bytes));
      } else if(mode==='invalid-index'){
        assert.equal(fs.readFileSync(f.cache,'utf8'),'{bad');
        ids.forEach(id=>assert.deepEqual(fs.readFileSync(path.join(f.media,id+'.jpg')),bytes));
      } else if(mode==='retain'){
        const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
        assert.equal(saved.find(item=>item.id==='TARGET').rating,8);
        assert.equal(saved.find(item=>item.id==='TARGET').loved,false);
        assert.equal(fs.existsSync(path.join(f.media,'TARGET.jpg')),true);
        assert.equal(saved.length,12);
      } else {
        assert.equal(fs.readFileSync(f.cache,'utf8'),before,'refusal occurs before source publication');
        assert.equal(fs.existsSync(path.join(f.media,'TARGET.jpg')),true);
      }
      assert.equal(store.list().feeds[0].memberCount,1);
      assert(f.calls.every(([url])=>url.startsWith('https://photospicker.googleapis.com/')),'all provider transport is injected');
    } finally {
      global.setInterval=nativeSet;global.clearInterval=nativeClear;
      server.closeAllConnections();await new Promise(resolve=>server.close(resolve));db.close();
    }
  });
}

test('prefetch sends a bearer only to trusted Google media and rejects redirects',async t=>{
  const f=fixture(t,{fetchImpl:async (url,options)=>{
    assert.match(url,/^https:\/\/lh3\.googleusercontent\.com\//);
    assert.equal(options.headers.Authorization,'Bearer fixture-access');
    assert.equal(options.redirect,'error');
    return response(bytes);
  }});
  await f.downloadSyncMediaItems([{id:'safe',googleBaseUrl:'https://lh3.googleusercontent.com/image'}]);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'safe.jpg')),bytes);
});

test('untrusted media URLs never receive a bearer or create a cached file',async t=>{
  const f=fixture(t);
  const bad=['http://lh3.googleusercontent.com/image','https://lh3.googleusercontent.com.evil.test/image',
    'https://lh3.googleusercontent.com@evil.test/image','https://evil.test/image','https://lh3.googleusercontent.com:8443/image'];
  for (const [i,url] of bad.entries()) {
    await f.downloadSyncMediaItems([{id:`bad_${i}`,googleBaseUrl:url}]);
    fs.writeFileSync(f.cache,JSON.stringify([{id:`proxy_${i}`,googleBaseUrl:url,googleBaseUrlFetchedAt:Date.now()}]));
    await assert.rejects(f.fetchMediaItemBytes(`proxy_${i}`),/Untrusted Google Photos media host/);
  }
  assert.equal(f.calls.length,0);
  assert.equal(fs.readdirSync(f.media).length,0);
});

test('mock prefetch remains unauthenticated',async t=>{
  const f=fixture(t,{fetchImpl:async (url,options)=>{
    assert.match(url,/^https:\/\/picsum\.photos\//);
    assert.equal(options.headers.Authorization,undefined);
    return response(bytes);
  }});
  await f.downloadSyncMediaItems([{id:'MOCK_MEDIA_ITEM_1',googleBaseUrl:'https://picsum.photos/image/1'}]);
  assert.equal(f.calls.length,1);
});


test('prefetch attempts fresh selected media before retained expired rows',async t=>{
  const f=fixture(t,{fetchImpl:async url=>response(Buffer.from(url.includes('/fresh')?'fresh':'old'))});
  await f.downloadSyncMediaItems([{id:'old',googleBaseUrl:'https://lh3.googleusercontent.com/old'},
    {id:'fresh',googleBaseUrl:'https://lh3.googleusercontent.com/fresh'}],new Set(['fresh']));
  assert.match(f.calls[0][0],/\/fresh/);
  assert.match(f.calls[1][0],/\/old/);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'fresh.jpg')),Buffer.from('fresh'));
});


test('selected-media recovery preserves the raw library and downloads only selected rows',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { recoverSelectedGooglePhotosMedia,');
  const selected=[{id:'recover_me',title:'Kept title',author:'Kept author',width:777,height:555,rating:8,loved:true,custom:{keep:'yes'},googleBaseUrl:'https://lh3.googleusercontent.com/old'}];
  const unrelated={id:'unrelated',rating:2,custom:'untouched'};
  const f=fixture(t,{serviceSource:exposing});
  fs.writeFileSync(f.cache,JSON.stringify([unrelated,...selected]));
  fs.writeFileSync(path.join(f.media,'unrelated.jpg'),'keep existing bytes');
  let downloaded;
  const result=await f.recoverSelectedGooglePhotosMedia('fresh-session',{
    listMediaItems:async()=>({mediaItems:[{id:'recover_me',mediaFile:{filename:'selected.jpg',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}}]}),
    downloadMediaItems:async(rows,ids,options)=>{downloaded=rows;assert.deepEqual(options,{preserveExisting:true});assert.deepEqual([...ids],['recover_me']);fs.writeFileSync(path.join(f.media,'recover_me.jpg'),bytes);}
  });
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.deepEqual(saved[0],unrelated);assert.equal(saved[1].title,'Kept title');assert.equal(saved[1].author,'Kept author');assert.equal(saved[1].width,777);assert.equal(saved[1].height,555);assert.equal(saved[1].rating,8);assert.equal(saved[1].loved,true);
  assert.deepEqual(saved[1].custom,{keep:'yes'});assert.equal(saved[1].googleBaseUrl,'https://lh3.googleusercontent.com/new');
  assert.deepEqual(downloaded.map(row=>row.id),['recover_me']);assert.deepEqual(result,[{id:'recover_me',filename:'selected.jpg',localStatus:'nonempty'}]);
  assert.equal(fs.readFileSync(path.join(f.media,'unrelated.jpg'),'utf8'),'keep existing bytes');
  assert.equal(f.io.some(([method])=>method==='unlinkSync'),false);
});

test('preservation download never replaces concurrently created or empty files',async t=>{
  let f;
  f=fixture(t,{fetchImpl:async()=>({ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>{
    fs.writeFileSync(path.join(f.media,'race.jpg'),'other-writer-bytes'); return bytes;
  }})});
  fs.writeFileSync(path.join(f.media,'empty.jpg'),'');
  const rows=[{id:'race',googleBaseUrl:'https://lh3.googleusercontent.com/race'},
    {id:'empty',googleBaseUrl:'https://lh3.googleusercontent.com/empty'}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  await f.downloadSyncMediaItems(rows,new Set(),{preserveExisting:true});
  assert.equal(fs.readFileSync(path.join(f.media,'race.jpg'),'utf8'),'other-writer-bytes');
  assert.equal(fs.statSync(path.join(f.media,'empty.jpg')).size,0);assert.equal(f.calls.length,1);
  const stages=fs.readdirSync(f.media).filter(name=>name.startsWith('.lumina-media-'));
  assert.equal(stages.length,0,'the changed target is noticed before staging');
  f.cleanOrphanedMediaFiles([{id:'race'},{id:'empty'}]);
  assert.equal(fs.readdirSync(f.media).some(name=>name.startsWith('.lumina-media-')),false,'a fresh cleanup removes the orphan');
  assert.equal(fs.readFileSync(path.join(f.media,'race.jpg'),'utf8'),'other-writer-bytes');
  assert.equal(fs.statSync(path.join(f.media,'empty.jpg')).size,0);
});

test('selected-media recovery refuses a padded existing identity without writes',async t=>{
  const f=fixture(t), before=JSON.stringify([{id:' padded ',title:'keep'}]);fs.writeFileSync(f.cache,before);
  let downloaded=false;
  await assert.rejects(f.recoverSelectedGooglePhotosMedia('fixture',{
    listMediaItems:async()=>({mediaItems:[{id:'padded',mimeType:'image/jpeg'}]}),
    downloadMediaItems:async()=>{downloaded=true;}
  }),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(downloaded,false);
});

test('selected-media recovery rejects ambiguous identities before any cache write or download',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { recoverSelectedGooglePhotosMedia,');
  const f=fixture(t,{serviceSource:exposing});
  const before=JSON.stringify([{id:'DUP',rating:1},{id:'DUP',rating:2}]);fs.writeFileSync(f.cache,before);
  let downloads=0;
  await assert.rejects(f.recoverSelectedGooglePhotosMedia('fresh-session',{
    listMediaItems:async()=>({mediaItems:[{id:'DUP',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    downloadMediaItems:async()=>{downloads++;}
  }),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(downloads,0);assert.equal(f.calls.length,0);
});

test('selected-media recovery refuses a stale cache snapshot without overwriting it',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { recoverSelectedGooglePhotosMedia,');
  let cacheReads=0;const f=fixture(t,{serviceSource:exposing,ioEffects:{readFileSync:perform=>{
    cacheReads++;
    if(cacheReads===2)fs.writeFileSync(f.cache,JSON.stringify([{id:'concurrent',rating:7}]));
    return perform();
  }}});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'keep',rating:3}]));
  let downloads=0;
  await assert.rejects(f.recoverSelectedGooglePhotosMedia('fresh-session',{
    listMediaItems:async()=>({mediaItems:[{id:'recover',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    downloadMediaItems:async()=>{downloads++;}
  }),/changed during recovery/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[{id:'concurrent',rating:7}]);
  assert.equal(downloads,0);
});

test('selected-media recovery leaves cache bytes intact and skips download when atomic write fails',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { recoverSelectedGooglePhotosMedia,');
  const before=JSON.stringify([{id:'keep',rating:3}]);let failRename=true;
  const f=fixture(t,{serviceSource:exposing,ioEffects:{renameSync:perform=>{
    if(failRename)throw new Error('fixture rename failure');return perform();
  }}});
  fs.writeFileSync(f.cache,before);let downloads=0;
  await assert.rejects(f.recoverSelectedGooglePhotosMedia('fresh-session',{
    listMediaItems:async()=>({mediaItems:[{id:'recover',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    downloadMediaItems:async()=>{downloads++;}
  }),/fixture rename failure/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(downloads,0);
  failRename=false;
});

test('Picker sync passes fresh IDs to the existing retained-union downloader',async t=>{
  const f=fixture(t);let retained,priority;
  await f.syncGoogleAlbum('fixture-session',{
    listMediaItems:async()=>({mediaItems:[{id:'fresh',baseUrl:'https://lh3.googleusercontent.com/fresh'}]}),
    readCache:()=>[{id:'old',googleBaseUrl:'https://lh3.googleusercontent.com/old'}],
    writeCache:items=>{retained=items;},cleanMediaFiles:()=>{},
    downloadMediaItems:async (items,ids)=>{assert.equal(items,retained);priority=ids;}
  });
  assert.equal(priority.has('fresh'),true);assert.equal(priority.has('old'),false);
});


test('saved authorization refreshes access in memory and creates Picker without writing credentials',async t=>{
  const f=fixture(t,{tokensState:{accessToken:'',refreshToken:'fixture-refresh',expiry:0},fetchImpl:async (url,options)=>{
    if (url==='https://oauth2.googleapis.com/token') return {ok:true,json:async()=>({access_token:'fixture-refreshed',expires_in:3600})};
    assert.equal(url,'https://photospicker.googleapis.com/v1/sessions');
    assert.equal(options.headers.Authorization,'Bearer fixture-refreshed');
    return {ok:true,json:async()=>({id:'fixture-session',pickerUri:'https://photos.google.com/picker/fixture'})};
  }});
  assert.equal((await f.createPickerSessionUsingSavedAuthorization()).id,'fixture-session');
  assert.equal(f.calls.length,2);
});

test('saved authorization without a refresh credential does not contact Google',async t=>{
  const f=fixture(t,{tokensState:{accessToken:'',refreshToken:'',expiry:0}});
  await assert.rejects(f.createPickerSessionUsingSavedAuthorization(),/Not authenticated/);
  assert.equal(f.calls.length,0);
});

test('strict identity observations retain duplicates and fail closed without cache repair',t=>{
  const f=fixture(t),{createManualFeedService}=require('./manualFeedService.js');
  const items=[{id:'DUP',url:'old-a',loved:true},{id:'DUP',url:'old-b',loved:false},{id:'UNIQUE',url:'old-c=w200',googleBaseUrl:'new-base'}];
  fs.writeFileSync(f.cache,JSON.stringify(items));
  const before=fs.readFileSync(f.cache,'utf8'),ioBefore=f.io.length;
  const rows=f.getCachedMediaItemsForIdentity();
  assert.deepEqual(f.getCachedMediaItemsForIdentity({includeSourceAliases:true}).map(row=>row.identitySourceUrls),[['old-a'],['old-b'],['old-c=w200','new-base']]);
  assert.equal(Object.hasOwn(rows[0],'identitySourceUrls'),false,'legacy consumers do not receive recovery aliases');
  assert.deepEqual(rows.map(row=>row.id),['DUP','DUP','UNIQUE']);
  assert.equal(f.getCachedMediaItems({readOnly:true,includeUnavailable:true}).length,2,'legacy gallery projection hides duplicate');
  const service=createManualFeedService({store:{},observeOwners:()=>({google:{status:'available',items:f.getCachedMediaItemsForIdentity()}})});
  const observation=id=>({observations:[{scope:'google-cache',url:rows.find(row=>row.id===id).url}]});
  assert.throws(()=>service.resolveGoogleSelection(observation('DUP')),{code:'unresolved-members'});
  assert.deepEqual(service.resolveGoogleSelection(observation('UNIQUE')),[{source:'google',id:'UNIQUE'}]);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(f.calls.length,0);
  assert.equal(f.io.slice(ioBefore).filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
  for(const invalid of ['{bad','{}','[null]']) {
    fs.writeFileSync(f.cache,invalid);
    assert.throws(()=>f.getCachedMediaItemsForIdentity());
    assert.equal(fs.readFileSync(f.cache,'utf8'),invalid);
  }
  fs.unlinkSync(f.cache);
  assert.throws(()=>f.getCachedMediaItemsForIdentity(),{code:'ENOENT'});
  assert.equal(f.calls.length,0);
});

test('strict identity aliases retain every saved source base without cache writes',t=>{
  const f=fixture(t), items=[
    {id:'RENDERED',googleBaseUrl:'https://fixture.invalid/a=w200'},
    {id:'FLAT',baseUrl:'https://fixture.invalid/b=w200'},
    {id:'NESTED',mediaFile:{baseUrl:'https://fixture.invalid/c=w200'}}
  ];
  fs.writeFileSync(f.cache,JSON.stringify(items));
  const before=fs.readFileSync(f.cache,'utf8'),ioBefore=f.io.length;
  const rows=f.getCachedMediaItemsForIdentity({includeSourceAliases:true});
  ['a','b','c'].forEach((id,index)=>assert(rows[index].identitySourceUrls.includes('https://fixture.invalid/'+id+'=w200')));
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  assert.equal(f.io.slice(ioBefore).filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
  for(const row of [{id:'BAD',baseUrl:{unexpected:true}},{id:'BAD',mediaFile:'unexpected'}]) {
    fs.writeFileSync(f.cache,JSON.stringify([row]));
    assert.throws(()=>f.getCachedMediaItemsForIdentity({includeSourceAliases:true}),/cache unavailable/);
  }
  fs.writeFileSync(f.cache,JSON.stringify([{id:'BAD',googleBaseUrl:'valid',url:{toString:null}}]));
  assert.throws(()=>f.getCachedMediaItemsForIdentity(),TypeError,'non-recovery strict-reader behavior remains unchanged');
});

test('selected Gallery observation reaches strict Google owner and persists through the private API fixture',async t=>{
  const f=fixture(t),express=require('express'),{randomUUID}=require('node:crypto');
  const {pathToFileURL}=require('node:url'),{DatabaseSync}=require('node:sqlite');
  const {createAccessBoundary}=require('../accessBoundary.js'),{createManualFeedRouter}=require('../manualFeedRoutes.js');
  const {createManualFeedService}=require('./manualFeedService.js'),{initializeManualFeedStore}=require('./manualFeedStore.js');
  const {emptyGallerySelection,updateGallerySelection}=await import(pathToFileURL(path.join(__dirname,'../../client/src/state/permanentGallery.js')));
  fs.writeFileSync(f.cache,JSON.stringify([{id:'FIXTURE',url:'legacy'}]));
  const [row]=f.getCachedMediaItemsForIdentity();
  const selected=updateGallerySelection(emptyGallerySelection(),{type:'add',scope:'Google Photos · retained cache',scopeId:'google-cache',
    photos:[{url:row.url,title:'Fixture',pool:'Google Photos',exclusions:[]}]});
  const db=new DatabaseSync(':memory:'),app=express(),server=http.createServer(app);
  const access=createAccessBoundary({getPort:()=>server.address().port});
  const service=createManualFeedService({store:initializeManualFeedStore(db),
    observeOwners:()=>({local:{status:'available',collections:{}},google:{status:'available',items:f.getCachedMediaItemsForIdentity()}})});
  app.use(access.middleware);app.use(express.json());app.use('/api/admin/manual-feeds',createManualFeedRouter({accessMiddleware:access.middleware,service}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));db.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=async (suffix,body)=>fetch(origin+'/api/admin/manual-feeds'+suffix,{method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const observations=selected.items.map(item=>({scope:item.observedScopeId,url:item.url}));
  const resolved=await post('/resolve-google-selection',{observations});
  assert.equal(resolved.status,200);const {members}=await resolved.json();
  assert.deepEqual(members,[{source:'google',id:'FIXTURE'}]);
  const input={requestId:randomUUID(),name:'Fixture set',members};
  const preview=await post('/preview',input);assert.equal(preview.status,200);const reviewed=await preview.json();assert.equal(reviewed.canCreate,true);
  const created=await post('',{...input,expected:reviewed.revision});assert.equal(created.status,201);const saved=await created.json();
  assert.equal(saved.playbackEnabled,false);
  const read=await fetch(origin+'/api/admin/manual-feeds/'+saved.id);
  assert.equal(read.status,200);assert.equal((await read.json()).members[0].status,'resolved');
  fs.writeFileSync(f.cache,JSON.stringify([{id:'FIXTURE'},{id:'FIXTURE'}]));
  assert.equal((await post('/resolve-google-selection',{observations})).status,409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_feeds').get().n,1);
  assert.equal(f.calls.length,0);
});

test('quiescent synthetic backup restores mixed membership, private notes and Google bytes',async t=>{
  const {DatabaseSync,backup}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const {createManualFeedService}=require('./manualFeedService.js');
  const {createPhotoCommentStore}=require('./photoComments.js');
  const {buildGooglePhotoProxyUrl,mergeSyncedMediaItems}=require('./googlePhotosCache.js');
  const source=fixture(t),restored=fixture(t);
  const rows=[
    {id:'fixture_first',googleBaseUrl:'https://lh3.googleusercontent.com/fixture-first',rating:7,loved:true,cropPercent:35,mimeType:'image/jpeg'},
    {id:'fixture_second',googleBaseUrl:'https://lh3.googleusercontent.com/fixture-second',rating:4,loved:false,mimeType:'image/jpeg'}
  ];
  const local={localReferenceId:randomUUID(),url:'https://images.example.test/local',title:'Fixture',rating:9,loved:true};
  const collectionPath=owner=>path.join(owner.directory,'collections.json');
  const googleUrl=buildGooglePhotoProxyUrl(rows[0].id),localNote='Private local fixture',googleNote='Private Google fixture';
  const originals=[Buffer.from('synthetic first bytes'),Buffer.from('synthetic second bytes')];
  fs.writeFileSync(source.cache,JSON.stringify(rows));
  fs.writeFileSync(collectionPath(source),JSON.stringify({feeds:{Scenic:[local]}}));
  rows.forEach((row,index)=>fs.writeFileSync(path.join(source.media,row.id+'.jpg'),originals[index]));
  const comments=createPhotoCommentStore({jsonPath:collectionPath(source)});
  comments.write(local,localNote,'');comments.write({url:googleUrl},googleNote,'');
  const observe=owner=>()=>({
    local:{status:'available',collections:JSON.parse(fs.readFileSync(collectionPath(owner),'utf8')).feeds},
    google:{status:'available',items:owner.getCachedMediaItemsForIdentity()}
  });
  const live=new DatabaseSync(path.join(source.directory,'feeds.sqlite'));
  let recovered;
  try{
    live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    const store=initializeManualFeedStore(live);
    const owner=createManualFeedService({store,observeOwners:observe(source),confirmLocalCollection:()=>true});
    const members=[{source:'google',id:rows[0].id},{source:'local',id:local.localReferenceId},{source:'google',id:rows[1].id}];
    const input={requestId:randomUUID(),name:'Recovery fixture',members};
    const created=owner.create({...input,expected:owner.preview(input).revision});
    owner.setPlaybackControl(created.id,true,owner.readPlaybackControl(created.id).revision);
    const snapshot=path.join(source.directory,'snapshot');fs.mkdirSync(snapshot,{mode:0o700});
    const savedDb=path.join(snapshot,'feeds.sqlite');fs.closeSync(fs.openSync(savedDb,'wx',0o600));
    // No fixture writer runs while these source files, media and SQLite are captured.
    ['google_photos_cache.json','collections.json'].forEach(name=>fs.copyFileSync(path.join(source.directory,name),path.join(snapshot,name)));
    rows.forEach(row=>fs.copyFileSync(path.join(source.media,row.id+'.jpg'),path.join(snapshot,row.id+'.jpg')));
    await backup(live,savedDb);
    rows[0].rating=2;fs.writeFileSync(source.cache,JSON.stringify(rows));
    comments.write(local,'Later local fixture',localNote);
    fs.writeFileSync(path.join(source.media,rows[0].id+'.jpg'),'later original bytes');
    const next={requestId:randomUUID(),name:'Later feed',members:[{source:'google',id:rows[1].id}]};
    const later=owner.create({...next,expected:owner.preview(next).revision});

    ['google_photos_cache.json','collections.json'].forEach(name=>fs.copyFileSync(path.join(snapshot,name),path.join(restored.directory,name)));
    rows.forEach(row=>fs.copyFileSync(path.join(snapshot,row.id+'.jpg'),path.join(restored.media,row.id+'.jpg')));
    const restoredDb=path.join(restored.directory,'feeds.sqlite');fs.copyFileSync(savedDb,restoredDb);
    recovered=new DatabaseSync(restoredDb);
    const restoreStore=initializeManualFeedStore(recovered);
    const restoreOwner=createManualFeedService({store:restoreStore,observeOwners:observe(restored)});
    const restoredComments=createPhotoCommentStore({jsonPath:collectionPath(restored)});
    assert.equal(recovered.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(restoreStore.read(later.id),null);
    assert.equal(store.read(later.id).name,'Later feed');
    assert.deepEqual(restoreStore.read(created.id).members,members);
    const snapshotRows=JSON.parse(fs.readFileSync(restored.cache,'utf8'));
    const fresh={...snapshotRows[0],googleBaseUrl:'https://lh3.googleusercontent.com/refreshed-fixture'};
    fs.writeFileSync(restored.cache,JSON.stringify(mergeSyncedMediaItems([fresh],snapshotRows)));
    const projection=restoreOwner.playbackSnapshot([created.id]);
    const photos=projection.collections['manual:'+created.id];
    assert.equal(projection.availability['manual:'+created.id],'resolved');
    assert.deepEqual(photos.map(row=>row.localReferenceId??row.id),[rows[0].id,local.localReferenceId,rows[1].id]);
    assert.deepEqual(photos.map(row=>row.rating),[7,9,4]);
    assert.equal(photos[0].googleBaseUrl,fresh.googleBaseUrl);
    assert.equal(photos[0].loved,true);assert.equal(photos[0].cropPercent,35);
    assert.equal(restoredComments.read(local).comment,localNote);
    assert.equal(restoredComments.read({url:buildGooglePhotoProxyUrl(rows[0].id,{width:400})}).comment,googleNote);
    const inspection=restoreOwner.read(created.id);
    assert.deepEqual(inspection.members.map(member=>member.status),['resolved','resolved','resolved']);
    assert(!JSON.stringify(inspection).includes(localNote) && !JSON.stringify(inspection).includes(googleNote));
    assert.deepEqual((await restored.fetchMediaItemBytes(rows[0].id)).buffer,originals[0]);
    assert.deepEqual((await restored.fetchMediaItemBytes(rows[1].id)).buffer,originals[1]);
    // An identical URL without the assigned local reference is not the saved member.
    const missing=JSON.parse(fs.readFileSync(collectionPath(restored),'utf8'));
    delete missing.feeds.Scenic[0].localReferenceId;
    fs.writeFileSync(collectionPath(restored),JSON.stringify(missing));
    const unavailable=restoreOwner.playbackSnapshot([created.id]);
    assert.equal(unavailable.availability['manual:'+created.id],'unavailable');
    assert.deepEqual(unavailable.collections['manual:'+created.id],[]);
    assert.equal(restoredComments.read(local).comment,localNote);
    assert.equal(restored.calls.length,0);assert.equal(source.calls.length,0);
    assert.equal(JSON.parse(fs.readFileSync(source.cache,'utf8'))[0].rating,2);
    assert.equal(comments.read(local).comment,'Later local fixture');
    assert.equal(fs.readFileSync(path.join(source.media,rows[0].id+'.jpg'),'utf8'),'later original bytes');
  }finally{recovered?.close();live.close();}
});

test('cooperating crash recovery fences a coherent synthetic SQLite and media backup', {timeout:30000}, async t=>{
  const {spawn,spawnSync}=require('node:child_process'),{once}=require('node:events');
  const {DatabaseSync}=require('node:sqlite');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const {createManualFeedService}=require('./manualFeedService.js');
  let writer,backupProcess;
  t.after(async()=>{
    for(const child of [writer,backupProcess])if(child && child.exitCode===null && child.signalCode===null){child.kill('SIGKILL');await once(child,'exit');}
  });
  const input=fixture(t),recovered=fixture(t),lock=path.join(input.directory,'writer.lock');
  fs.chmodSync(input.cache,0o600);fs.chmodSync(recovered.cache,0o600);
  const database=path.join(input.directory,'feeds.sqlite'),history=path.join(input.directory,'sensor_history.db'),snapshot=path.join(input.directory,'snapshot');
  const ownerModule=path.join(__dirname,'../runtime/writerOwnership.js'),storeModule=path.join(__dirname,'manualFeedStore.js');
  const historyModule=path.join(__dirname,'sensorHistory.js');
  const originals=['first fixture bytes','second fixture bytes'];
  const fixtureFiles={
    'curated_collections.json':JSON.stringify({feeds:{Fixture:[{url:'fixture-local',rating:7}]},privatePhotoComments:{'url:fixture-local':'fixture comment'}}),
    'active_categories.json':JSON.stringify({categories:['Fixture']}),
    'config.json':JSON.stringify({fixture:true}),
    'analysis_cache.json':JSON.stringify({fixture:'prior'}),
    '.env':'FIXTURE_TOKEN=synthetic-only\n'
  };
  const childOptions={stdio:['pipe','pipe','pipe']};
  const start=(script,args)=>spawn(process.execPath,['-e',script,...args],childOptions);
  const line=async child=>(await once(child.stdout,'data'))[0].toString().trim();
  const tryWriter=`const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
    const [owner,lock,marker,store,dbPath,cache,media,historyModule,historyPath,root]=process.argv.slice(1);
    try{require(owner).acquireWriterOwnership(lock);}catch(e){process.exit(73)};
    const db=new DatabaseSync(dbPath),feeds=require(store).initializeManualFeedStore(db);
    const later=feeds.create({requestId:'1d850243-3496-41ed-872b-33845b0980e2',name:'Later feed',
      members:[{source:'google',id:'fixture_second'}]},()=>true);
    const rows=JSON.parse(fs.readFileSync(cache,'utf8'));rows[0].rating=2;fs.writeFileSync(cache,JSON.stringify(rows));
    fs.writeFileSync(path.join(media,'fixture_first.jpg'),'later bytes');fs.writeFileSync(marker,'later');
    for(const name of Object.keys(${JSON.stringify(fixtureFiles)}))fs.writeFileSync(path.join(root,name),'later fixture state');
    const historyDb=new DatabaseSync(historyPath),hist=require(historyModule).createSensorHistoryStore({database:historyDb});
    hist.record({environment:{observedAt:'2026-12-04T11:30:00.000Z',indoor:{temperatureC:31}}});
    historyDb.close();db.close();console.log(later.id);`;
  const marker=path.join(input.directory,'later');
  const attempt=()=>spawnSync(process.execPath,['-e',tryWriter,ownerModule,lock,marker,storeModule,database,input.cache,input.media,historyModule,history,input.directory],{timeout:5000,encoding:'utf8'});
  const writerScript=`const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
    const [owner,store,pathLock,dbPath,cache,media,historyModule,historyPath,root]=process.argv.slice(1);
    require(owner).acquireWriterOwnership(pathLock);
    const db=new DatabaseSync(dbPath);db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const feeds=require(store).initializeManualFeedStore(db);
    const rows=[{id:'fixture_first',googleBaseUrl:'https://lh3.googleusercontent.com/one',rating:7,loved:true,mimeType:'image/jpeg'},
      {id:'fixture_second',googleBaseUrl:'https://lh3.googleusercontent.com/two',rating:4,mimeType:'image/jpeg'}];
    fs.writeFileSync(cache,JSON.stringify(rows));
    rows.forEach((row,i)=>fs.writeFileSync(path.join(media,row.id+'.jpg'),['first fixture bytes','second fixture bytes'][i]));
    const created=feeds.create({requestId:'75f2a975-826c-4cb2-8813-f30c94ff7031',name:'Recovery fixture',
      members:rows.map(({id})=>({source:'google',id}))},()=>true);
    feeds.setPlaybackControl(created.id,true,feeds.readPlaybackControl(created.id).revision,()=>true);
    for(const [name,data] of Object.entries(${JSON.stringify(fixtureFiles)}))fs.writeFileSync(path.join(root,name),data,{mode:0o600});
    const historyDb=new DatabaseSync(historyPath);historyDb.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const hist=require(historyModule).createSensorHistoryStore({database:historyDb});
    hist.record({environment:{observedAt:'2026-12-04T10:30:00.000Z',indoor:{temperatureC:21}}});
    console.log(created.id);process.stdin.resume();`;
  writer=start(writerScript,[ownerModule,storeModule,lock,database,input.cache,input.media,historyModule,history,input.directory]);
  const id=await line(writer);
  assert.match(id,/^[a-f0-9-]{36}$/);
  assert.equal(attempt().status,73);assert.equal(fs.existsSync(marker),false);
  const backupMarker=path.join(input.directory,'backup-must-not-start');
  const denied=spawnSync('/usr/bin/flock',['--nonblock',lock,process.execPath,'-e',
    "require('node:fs').writeFileSync(process.argv[1],'unexpected')",backupMarker],{timeout:5000});
  assert.equal(denied.status,1);assert.equal(fs.existsSync(backupMarker),false);
  writer.kill('SIGKILL');await once(writer,'exit');writer=null;
  assert.equal(fs.existsSync(database+'-wal'),true,'crashed fixture retains its manual-feed WAL');
  assert.equal(fs.existsSync(history+'-wal'),true,'crashed fixture retains its history WAL');
  fs.mkdirSync(snapshot,{mode:0o700});
  const backupScript=`const fs=require('node:fs'),path=require('node:path'),{DatabaseSync,backup}=require('node:sqlite');
    const [owner,lock,source,cache,media,out,history,root]=process.argv.slice(1);require(owner).acquireWriterOwnership(lock);
    fs.copyFileSync(cache,path.join(out,'google_photos_cache.json'));
    for(const id of ['fixture_first','fixture_second'])fs.copyFileSync(path.join(media,id+'.jpg'),path.join(out,id+'.jpg'));
    for(const name of Object.keys(${JSON.stringify(fixtureFiles)}))fs.copyFileSync(path.join(root,name),path.join(out,name));
    console.log('copied');process.stdin.once('data',async()=>{
      for(const [sourcePath,name] of [[source,'feeds.sqlite'],[history,'sensor_history.db']]){
        const db=new DatabaseSync(sourcePath,{readOnly:true}),dest=path.join(out,name);
        fs.closeSync(fs.openSync(dest,'wx',0o600));await backup(db,dest);db.close();
      }
      console.log('done');process.stdin.resume();
    });`;
  backupProcess=start(backupScript,[ownerModule,lock,database,input.cache,input.media,snapshot,history,input.directory]);
  assert.equal(await line(backupProcess),'copied');
  assert.equal(attempt().status,73,'writer cannot begin during multi-file backup');
  assert.equal(fs.existsSync(marker),false);
  const done=line(backupProcess);backupProcess.stdin.write('go\n');assert.equal(await done,'done');
  backupProcess.stdin.end();await once(backupProcess,'exit');assert.equal(backupProcess.exitCode,0);backupProcess=null;
  const failingBackup=`require(process.argv[1]).acquireWriterOwnership(process.argv[2]);
    require('node:fs').copyFileSync(process.argv[3],process.argv[4]);`;
  const failed=spawnSync(process.execPath,['-e',failingBackup,ownerModule,lock,
    path.join(input.directory,'missing-fixture'),path.join(input.directory,'failed-copy')],{timeout:5000});
  assert.equal(failed.status,1);assert.match(failed.stderr.toString(),/ENOENT/);
  assert.equal(fs.existsSync(path.join(input.directory,'failed-copy')),false);
  // Both success and failure release the lock on exit, admitting a later writer.
  const later=attempt();assert.equal(later.status,0,later.stderr);assert.equal(fs.existsSync(marker),true);
  const laterId=later.stdout.trim();assert.match(laterId,/^[a-f0-9-]{36}$/);
  const laterHistory=new DatabaseSync(history,{readOnly:true});
  try{assert.equal(laterHistory.prepare('SELECT count(*) AS n FROM sensor_history').get().n,2);}finally{laterHistory.close();}
  assert.equal(fs.statSync(snapshot).mode & 0o077,0);
  assert.equal(fs.statSync(path.join(snapshot,'google_photos_cache.json')).mode & 0o077,0);
  assert.equal(JSON.parse(fs.readFileSync(input.cache,'utf8'))[0].rating,2);
  assert.equal(fs.readFileSync(path.join(input.media,'fixture_first.jpg'),'utf8'),'later bytes');
  for(const [name,contents] of Object.entries(fixtureFiles)){
    assert.equal(fs.readFileSync(path.join(input.directory,name),'utf8'),'later fixture state');
    fs.copyFileSync(path.join(snapshot,name),path.join(recovered.directory,name));
    assert.equal(fs.readFileSync(path.join(recovered.directory,name),'utf8'),contents);
  }
  assert.equal(fs.statSync(path.join(recovered.directory,'.env')).mode & 0o077,0);
  const restoredHistoryPath=path.join(recovered.directory,'sensor_history.db');
  fs.copyFileSync(path.join(snapshot,'sensor_history.db'),restoredHistoryPath);
  const restoredHistory=new DatabaseSync(restoredHistoryPath);
  try{
    assert.equal(restoredHistory.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const hist=require('./sensorHistory.js').createSensorHistoryStore({database:restoredHistory});
    const rows=hist.history();assert.equal(rows.length,1);assert.equal(rows[0].indoor_temperature_c,21);
  }finally{restoredHistory.close();}
  fs.copyFileSync(path.join(snapshot,'google_photos_cache.json'),recovered.cache);
  for(const mediaId of ['fixture_first','fixture_second'])fs.copyFileSync(path.join(snapshot,mediaId+'.jpg'),path.join(recovered.media,mediaId+'.jpg'));
  const restoredPath=path.join(recovered.directory,'feeds.sqlite');
  fs.copyFileSync(path.join(snapshot,'feeds.sqlite'),restoredPath);
  const restored=new DatabaseSync(restoredPath);
  try{
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const store=initializeManualFeedStore(restored),service=createManualFeedService({store,observeOwners:()=>({
      local:{status:'available',collections:{}},google:{status:'available',items:recovered.getCachedMediaItemsForIdentity()}
    })});
    assert.equal(store.read(laterId),null,'later source feed is not present in the backup');
    const projection=service.playbackSnapshot([id]),photos=projection.collections['manual:'+id];
    assert.equal(projection.availability['manual:'+id],'resolved');
    assert.deepEqual(photos.map(row=>row.id),['fixture_first','fixture_second']);
    assert.deepEqual(photos.map(row=>row.rating),[7,4]);assert.equal(photos[0].loved,true);
    for(const [index,photo] of photos.entries())assert.equal((await recovered.fetchMediaItemBytes(photo.id)).buffer.toString(),originals[index]);
    assert.equal(recovered.calls.length,0);
  }finally{restored.close();}
});

test('strict identity gallery option preserves raw membership without changing playback defaults or duplicate evidence',t=>{
  const f=fixture(t), values=[true,false,undefined,null,'true',1,{}];
  const items=values.map((loved,i)=>({id:'MEM'+i,loved})).concat([{id:'MEM0',loved:false}]);
  fs.writeFileSync(f.cache,JSON.stringify(items));const before=fs.readFileSync(f.cache,'utf8');
  const identity=f.getCachedMediaItemsForIdentity({preserveMembership:true});
  assert.deepEqual(identity.map(row=>row.loved),items.map(row=>row.loved));
  assert.equal(identity.filter(row=>row.id==='MEM0').length,2);
  assert.deepEqual(f.getCachedMediaItemsForIdentity().map(row=>row.loved),[true,false,false,false,false,false,false,false]);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(f.calls.length,0);
});

test('manual Gallery and Google-cache scope agree on recorded membership',t=>{
  const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js'),{createManualFeedService}=require('./manualFeedService.js');
  const {projectPermanentGallery}=require('../domain/permanentGallery.js');
  const f=fixture(t),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const values=[true,false,undefined,null,'invalid'];
  const rows=values.map((loved,i)=>({id:'MEMPARITY'+i,loved}));
  fs.writeFileSync(f.cache,JSON.stringify(rows));const before=fs.readFileSync(f.cache,'utf8');
  const store=initializeManualFeedStore(db);
  const service=createManualFeedService({store,observeOwners:({preserveMembership=false}={})=>({
    local:{status:'available',collections:{}},
    google:{status:'available',items:f.getCachedMediaItemsForIdentity({preserveMembership})}
  })});
  const input={requestId:randomUUID(),name:'Gallery parity',
    members:rows.map(row=>({source:'google',id:row.id}))};
  const feed=service.create({...input,expected:service.preview(input).revision});
  const manualScope='manual:'+feed.id;
  const common={collections:{},googlePhotos:f.getCachedMediaItems({readOnly:true,includeUnavailable:true,preserveMembership:true}),
    manualGallery:service.gallerySnapshot(manualScope),page:1,pageSize:24};
  const manual=projectPermanentGallery({...common,scope:manualScope});
  const original=projectPermanentGallery({...common,scope:'google-cache'});
  assert.deepEqual(manual.photos.map(row=>row.membership),['true','false','unknown','unknown','unknown']);
  assert.deepEqual(manual.photos.map(row=>row.membership),original.photos.map(row=>row.membership));
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(f.calls.length,0);
});

test('local media inspection distinguishes safe nonempty, missing and unavailable without provider or writes',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.media,'nonempty.jpg'),bytes);
  fs.writeFileSync(path.join(f.media,'empty.jpg'),'');
  const outside=path.join(f.directory,'outside.jpg');fs.writeFileSync(outside,bytes);
  fs.symlinkSync(outside,path.join(f.media,'linked.jpg'));
  fs.linkSync(outside,path.join(f.media,'hardlinked.jpg'));
  f.io.length=0;
  assert.equal(f.inspectLocalMedia('nonempty'),'nonempty');
  assert.equal(f.inspectLocalMedia('absent'),'missing');
  assert.equal(f.inspectLocalMedia('empty'),'missing');
  assert.equal(f.inspectLocalMedia('linked'),'unavailable');
  assert.equal(f.inspectLocalMedia('hardlinked'),'unavailable');
  assert.equal(f.inspectLocalMedia('../unsafe'),'unavailable');
  assert.equal(f.calls.length,0);
  assert.equal(f.io.some(([method])=>['writeFileSync','unlinkSync','renameSync','mkdirSync'].includes(method)),false);
});

test('local media inspection treats read errors as unavailable',t=>{
  const f=fixture(t,{ioEffects:{openSync:()=>{throw Object.assign(new Error('blocked'),{code:'EACCES'});}}});
  fs.writeFileSync(path.join(f.media,'blocked.jpg'),bytes);
  assert.equal(f.inspectLocalMedia('blocked'),'unavailable');
  assert.equal(f.calls.length,0);
});


test('a missing cache directory is unavailable rather than a missing photo',t=>{
  const f=fixture(t);fs.rmdirSync(f.media);
  assert.equal(f.inspectLocalMedia('absent'),'unavailable');
  assert.equal(f.calls.length,0);
});

const previewSource=source.replace('module.exports = {','module.exports = { fetchPickerPreview, listPickerReviewMediaItems,');

test('Picker review listing keeps ordered pages private and performs no cache I/O',async t=>{
  let page=0;
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response(JSON.stringify(++page===1
    ? {mediaItems:[{id:'A',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/private-a'}}],nextPageToken:'next'}
    : {mediaItems:[{id:'B',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/private-b'}}]}))});
  const before=f.io.length,{mediaItems}=await f.listPickerReviewMediaItems('fixture-session');
  assert.deepEqual(mediaItems.map(item=>item.id),['A','B']);assert.equal(f.calls.length,2);
  assert.match(f.calls[0][0],/pageSize=100/);assert.match(f.calls[1][0],/pageToken=next/);
  assert.equal(f.calls[0][1].redirect,'error');assert.equal(f.calls[0][1].headers.Authorization,'Bearer fixture-access');
  assert.equal(f.io.length,before);
});

test('Picker review listing continues after an omitted empty page',async t=>{
  let page=0;
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response(JSON.stringify(++page===1
    ? {nextPageToken:'next'} : {mediaItems:[{id:'B'}]}))});
  const before=f.io.length,{mediaItems}=await f.listPickerReviewMediaItems('fixture-session');
  assert.deepEqual(mediaItems.map(item=>item.id),['B']);assert.equal(f.calls.length,2);assert.equal(f.io.length,before);
});

test('Picker review listing rejects cyclic or malformed pages without returning partial data',async t=>{
  for (const mode of ['cycle','malformed']) {
    let page=0;
    const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response(JSON.stringify(++page===1
      ? {mediaItems:[{id:'A'}],nextPageToken:'again'}
      : mode==='cycle' ? {mediaItems:[{id:'B'}],nextPageToken:'again'} : {mediaItems:null}))});
    const before=f.io.length;
    await assert.rejects(f.listPickerReviewMediaItems('fixture-session'),/Google review unavailable/);
    assert.equal(f.calls.length,2);assert.equal(f.io.length,before);
  }
});

test('Picker review listing rejects excessive page bytes or selected items',async t=>{
  for (const body of [' '.repeat(1024*1024+1),JSON.stringify({mediaItems:Array.from({length:2001},(_,i)=>({id:String(i)}))})]) {
    const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response(body)}),before=f.io.length;
    await assert.rejects(f.listPickerReviewMediaItems('fixture-session'),/Google review unavailable/);
    assert.equal(f.calls.length,1);assert.equal(f.io.length,before);
  }
});

test('Picker review listing refuses invalid session identifiers before provider access',async t=>{
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true}),before=f.io.length;
  for (const session of ['', 'x'.repeat(1025), String.fromCharCode(0xd800)]) {
    await assert.rejects(f.listPickerReviewMediaItems(session),/Google review unavailable/);
  }
  assert.equal(f.calls.length,0);assert.equal(f.io.length,before);
});

for (const interruption of ['cancel','authorization']) {
  test(`Picker review listing discards a delayed page after ${interruption}`,async t=>{
    let ready,release;const started=new Promise(resolve=>{ready=resolve;}),response=new Promise(resolve=>{release=resolve;});
    const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,persistImpl:()=>{},fetchImpl:async()=>{ready();return response;}});
    const before=f.io.length,controller=new AbortController(),pending=f.listPickerReviewMediaItems('fixture-session',{signal:controller.signal});
    await started;
    if(interruption==='cancel') {
      controller.abort();await assert.rejects(pending,/Google review unavailable/);
      release(new Response(JSON.stringify({mediaItems:[{id:'A'}]})));
    } else {
      f.saveGoogleCredentials('fixture-new-id','fixture-new-secret');
      release(new Response(JSON.stringify({mediaItems:[{id:'A'}]})));await assert.rejects(pending,/Google review unavailable/);
    }
    assert.equal(f.calls.length,1);assert.equal(f.io.length,before);
  });
}

test('Picker review listing times out even when the transport ignores abort',async t=>{
  const f=fixture(t,{serviceSource:previewSource,fetchImpl:async()=>new Promise(()=>{})}),before=f.io.length;
  await assert.rejects(f.listPickerReviewMediaItems('fixture-session'),/Google review unavailable/);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0][1].signal.aborted,true);assert.equal(f.io.length,before);
});

test('Picker review selected preview uses provider order without returning IDs or private URLs',async t=>{
  const sharp=require('sharp'),incoming=await sharp({create:{width:800,height:600,channels:3,background:'#426889'}}).jpeg().toBuffer();
  const item={id:'PRIVATE_ID',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/private-base',mimeType:'image/jpeg'}};
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
    ? new Response(JSON.stringify({mediaItems:[item]})) : new Response(incoming)}),before=f.io.length;
  const observed=[];
  const result=await f.getPickerReviewPreview('fixture-session',0,{observeSelected:receipt=>observed.push(receipt)});
  const hash=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
  assert.deepEqual(observed,[{id:'PRIVATE_ID',providerDigest:hash(JSON.stringify(item)),previewDigest:hash(result.preview)}]);
  assert.deepEqual(Object.keys(result).sort(),['index','preview','total']);assert.equal(result.index,0);assert.equal(result.total,1);
  assert.equal((await sharp(result.preview).metadata()).format,'jpeg');assert.equal(f.calls.length,2);assert.equal(f.io.length,before);
  assert.doesNotMatch(JSON.stringify({index:result.index,total:result.total}),/PRIVATE_ID|private-base|fixture-access/);
});

test('Picker review selected preview rejects ambiguous or non-photo selection before content fetch',async t=>{
  for (const items of [
    [{id:'A',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/a'}},{id:'A',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/b'}}],
    [{id:'A',type:'VIDEO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/a',mimeType:'video/mp4'}}],
    [{id:'A',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/a',mimeType:'image/jpeg'}}],
    [{id:'A',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/a',mimeType:'image/jpeg'}},{}],
    [{id:'A',mimeType:'image/jpeg',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/a',mimeType:'image/png'}}]
  ]) {
    const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response(JSON.stringify({mediaItems:items}))}),before=f.io.length;
    await assert.rejects(f.getPickerReviewPreview('fixture-session',0),/Google review unavailable/);
    assert.equal(f.calls.length,1);assert.equal(f.io.length,before);
  }
});

test('Picker review selected preview refuses invalid indexes before provider access',async t=>{
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true}),before=f.io.length;
  for(const index of [-1,0.5,2000,NaN,'0']) await assert.rejects(f.getPickerReviewPreview('fixture-session',index),/Google review unavailable/);
  assert.equal(f.calls.length,0);assert.equal(f.io.length,before);
});

test('Picker review preview returns a small JPEG from provider bytes without reading or writing the cache',async t=>{
  assert.notEqual(previewSource,source);
  const sharp=require('sharp');
  const incoming=await sharp({create:{width:1200,height:800,channels:3,background:'#426889'}}).png().toBuffer();
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response(incoming,{headers:{'content-type':'image/png'}})});
  const before=f.io.length, preview=await f.fetchPickerPreview('https://lh3.googleusercontent.com/synthetic');
  const meta=await sharp(preview).metadata();
  assert.equal(meta.format,'jpeg');assert.equal(meta.width,512);assert.equal(meta.height,341);
  assert.equal(f.io.length,before,'no media-cache or photo-store I/O');
  assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'https://lh3.googleusercontent.com/synthetic=w512-h512');
  assert.equal(f.calls[0][1].redirect,'error');assert.equal(f.calls[0][1].headers.Authorization,'Bearer fixture-access');
});

test('Picker review preview never sends credentials to an untrusted host',async t=>{
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true}),before=f.io.length;
  for(const url of ['http://lh3.googleusercontent.com/a','https://example.invalid/a',
    'https://lh3.googleusercontent.com.example.invalid/a','https://user@lh3.googleusercontent.com/a',
    'https://lh3.googleusercontent.com:444/a','https://lh3.googleusercontent.com/a#fragment',
    'https://lh3.googleusercontent.com/'+'x'.repeat(8192)]) {
    await assert.rejects(f.fetchPickerPreview(url),/Google preview unavailable/);
  }
  assert.equal(f.calls.length,0);assert.equal(f.io.length,before);
});

test('Picker review preview rejects an oversized stream and cancels its reader',async t=>{
  let cancelled=0,released=0;
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>({ok:true,body:{getReader:()=>({
    read:async()=>({done:false,value:new Uint8Array(2*1024*1024+1)}),
    cancel:()=>{cancelled++;return Promise.resolve();},releaseLock:()=>{released++;}
  })}})});
  const before=f.io.length;
  await assert.rejects(f.fetchPickerPreview('https://lh3.googleusercontent.com/synthetic'),/Google preview unavailable/);
  assert.equal(cancelled,1);assert.equal(released,1);assert.equal(f.calls.length,1);assert.equal(f.io.length,before);
});

test('Picker review preview rejects non-raster bytes without cache effects',async t=>{
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async()=>new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>')}),before=f.io.length;
  await assert.rejects(f.fetchPickerPreview('https://lh3.googleusercontent.com/synthetic'),/Google preview unavailable/);
  assert.equal(f.calls.length,1);assert.equal(f.io.length,before);
});

for (const interruption of ['cancel','authorization']) {
  test(`Picker review preview discards a delayed response after ${interruption}`,async t=>{
    let ready,release;const started=new Promise(resolve=>{ready=resolve;});
    const response=new Promise(resolve=>{release=resolve;});
    const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,persistImpl:()=>{},fetchImpl:async()=>{ready();return response;}});
    const before=f.io.length,controller=new AbortController(),pending=f.fetchPickerPreview('https://lh3.googleusercontent.com/synthetic',{signal:controller.signal});
    await started;
    if(interruption==='cancel') {
      controller.abort();
      await assert.rejects(pending,/Google preview unavailable/);
      release(new Response(Buffer.from('late synthetic bytes')));
    } else {
      f.saveGoogleCredentials('fixture-new-id','fixture-new-secret');
      release(new Response(Buffer.from('late synthetic bytes')));
      await assert.rejects(pending,/Google preview unavailable/);
    }
    assert.equal(f.calls.length,1);assert.equal(f.io.length,before);
  });
}

test('Picker review preview times out even when the transport ignores abort',async t=>{
  const f=fixture(t,{serviceSource:previewSource,fetchImpl:async()=>new Promise(()=>{})}),before=f.io.length;
  await assert.rejects(f.fetchPickerPreview('https://lh3.googleusercontent.com/synthetic'),/Google preview unavailable/);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0][1].signal.aborted,true);assert.equal(f.io.length,before);
});

test('local gallery thumbnail is resized from cached bytes without touching original or provider', async t => {
  const sharp = require('sharp'), f = fixture(t);
  const original = await sharp({create:{width:1200,height:800,channels:3,background:'#426889'}}).jpeg().toBuffer();
  const filename = path.join(f.media, 'thumb_fixture.jpg');
  fs.writeFileSync(filename, original);
  const before = fs.readFileSync(filename);
  const thumb = await f.fetchLocalThumbnail('thumb_fixture');
  const meta = await sharp(thumb).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 512);
  assert.equal(meta.height, 341);
  assert.deepEqual(fs.readFileSync(filename), before);
  assert.equal(f.calls.length, 0, 'thumbnail must not contact a provider');
  assert.equal(f.io.filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length, 0);
});

test('local gallery thumbnail refuses missing, invalid and unsafe cached files without provider fetch', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.media, 'invalid.jpg'), 'not an image');
  const outside = path.join(f.directory, 'outside.jpg');
  fs.writeFileSync(outside, 'private fixture');
  fs.symlinkSync(outside, path.join(f.media, 'linked.jpg'));
  const large = path.join(f.media, 'large.jpg');
  const fd = fs.openSync(large, 'w');
  try { fs.ftruncateSync(fd, 20 * 1024 * 1024 + 1); } finally { fs.closeSync(fd); }
  for (const id of ['missing', 'invalid', 'linked', 'large', '../outside']) {
    await assert.rejects(f.fetchLocalThumbnail(id));
  }
  assert.equal(f.calls.length, 0);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'private fixture');
});

test('actual thumbnail HTTP serves small cached image and misses fail without provider access', async t => {
  const sharp=require('sharp'), f=fixture(t);
  const original=await sharp({create:{width:1000,height:600,channels:3,background:'#345678'}}).jpeg().toBuffer();
  fs.writeFileSync(path.join(f.media,'httpthumb.jpg'),original);
  const routesFile=path.resolve(__dirname,'../routes.js'),nativeRequire=createRequire(routesFile),moduleFixture={exports:{}};
  compileFunction(fs.readFileSync(routesFile,'utf8'),['module','require'],{filename:routesFile})(
    moduleFixture,name=>name==='./services/googlePhotos.js'?f:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')();
  moduleFixture.exports({app,state:{},collections:{},getWeatherData:()=>null,setWeatherData(){}});
  const server=http.createServer(app);
  t.after(async()=>{const stopped=new Promise(resolve=>server.close(resolve));server.closeAllConnections();await stopped;});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const response=await fetch(base+'/api/google-photos/thumbnail/httpthumb');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'image/jpeg');
  assert.equal(response.headers.get('cache-control'),'private, max-age=300');
  assert.equal((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).width,512);
  const missing=await fetch(base+'/api/google-photos/thumbnail/missing');
  assert.equal(missing.status,404);
  assert.equal(missing.headers.get('cache-control'),'no-store');
  const gif=await sharp({create:{width:16,height:16,channels:3,background:'#345678'}}).gif().toBuffer();
  fs.writeFileSync(f.cache,JSON.stringify([{id:'MOCK_httpgif',mimeType:'image/gif'}]));
  fs.writeFileSync(path.join(f.media,'MOCK_httpgif.jpg'),gif);
  const unsupported=await fetch(base+'/api/google-photos/thumbnail/MOCK_httpgif');
  assert.equal(unsupported.status,404);
  assert.equal(unsupported.headers.get('cache-control'),'no-store');
  const fallback=await fetch(base+'/api/google-photos/media/MOCK_httpgif');
  assert.equal(fallback.headers.get('content-type'),'image/gif');
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()),gif);
  const full=await fetch(base+'/api/google-photos/media/httpthumb');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()),original);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'httpthumb.jpg')),original);
  assert.equal(f.calls.length,0);
});

test('thumbnail preserves non-JPEG formats by falling back to their original cached bytes', async t => {
  const sharp=require('sharp'), f=fixture(t);
  const png=await sharp({create:{width:16,height:16,channels:4,background:'#22558880'}}).png().toBuffer();
  const gif=await sharp({create:{width:16,height:16,channels:3,background:'#225588'}}).gif().toBuffer();
  fs.writeFileSync(f.cache,JSON.stringify([{id:'MOCK_png',mimeType:'image/png'},{id:'MOCK_gif',mimeType:'image/gif'}]));
  for (const [id,original,type] of [['MOCK_png',png,'image/png'],['MOCK_gif',gif,'image/gif']]) {
    const filename=path.join(f.media,id+'.jpg');
    fs.writeFileSync(filename,original);
    await assert.rejects(f.fetchLocalThumbnail(id));
    const full=await f.fetchMediaItemBytes(id);
    assert.equal(full.contentType,type);
    assert.deepEqual(full.buffer,original);
    assert.deepEqual(fs.readFileSync(filename),original);
  }
  assert.equal(f.calls.length,0);
});

test('delayed Picker sync cannot publish after uncertain credentials or account change',async t=>{
  for(const mode of ['uncertain','exchange']){
    let fail=false, release;
    const f=fixture(t,{persistImpl:()=>{if(fail){const e=new Error('uncertain');e.code='PUBLICATION_UNCERTAIN';throw e;}}});
    const effects=[];
    const sync=f.syncGoogleAlbum('fixture-session',{
      listMediaItems:()=>new Promise(resolve=>{release=resolve;}),
      readCache:()=>{effects.push('read');return [];},
      writeCache:()=>effects.push('write'),cleanMediaFiles:()=>effects.push('clean'),
      downloadMediaItems:async()=>{effects.push('download');}
    });
    if(mode==='uncertain'){
      fail=true;assert.throws(()=>f.saveGoogleCredentials('new','secret'),/uncertain/);
      fail=false;assert.equal(f.saveGoogleCredentials('new','secret'),true);
    }else{
      await f.exchangeGoogleCode('fixture-code','http://localhost/callback');
    }
    release({mediaItems:[{id:'fixture',mimeType:'image/jpeg'}]});
    await assert.rejects(sync,/authorization changed/);
    assert.deepEqual(effects,[]);
    assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
    assert.deepEqual(fs.readdirSync(f.media),[]);
  }
});

test('login launch refuses in-flight request and retained grant with actionable recovery',async t=>{
  let release, fail=false;
  const f=fixture(t,{
    persistImpl:()=>{if(fail)throw new Error('fixture write failed');},
    fetchImpl:()=>new Promise(resolve=>{release=resolve;})
  });
  f.saveGoogleCredentials('client','secret');
  const exchange=f.exchangeGoogleCode('code','http://localhost/callback');
  assert.throws(()=>f.getGoogleAuthUrl('http://localhost/callback','state'),/Wait for the request/);
  fail=true;
  release({ok:true,json:async()=>({access_token:'a',refresh_token:'r',expires_in:3600})});
  await assert.rejects(exchange,/saving it was not confirmed/);
  assert.throws(()=>f.getGoogleAuthUrl('http://localhost/callback','state'),/retry saving the retained authorization/);
  fail=false;f.retryGoogleRefreshTokenSave();
  assert.match(f.getGoogleAuthUrl('http://localhost/callback','state'),/^https:\/\/accounts\.google\.com/);
});

for (const mode of ['lazy', 'download']) {
  test(`in-flight ${mode} media is discarded after credential replacement`, async t => {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const body = new Promise(resolve => { release = resolve; });
    const f = fixture(t, {disableDeadline:true, persistImpl:()=>{},
      fetchImpl:async()=>({ok:true, headers:{get:()=> 'image/jpeg'}, arrayBuffer:async()=>{started();return body;}})});
    fs.writeFileSync(f.cache,JSON.stringify([{id:'old',googleBaseUrl:'https://lh3.googleusercontent.com/old'}]));
    const pending = mode === 'lazy' ? f.fetchMediaItemBytes('old') :
      f.downloadSyncMediaItems([{id:'old',googleBaseUrl:'https://lh3.googleusercontent.com/old'},
        {id:'later',googleBaseUrl:'https://lh3.googleusercontent.com/later'}]);
    await ready;
    assert.equal(f.saveGoogleCredentials('new-id','new-secret'),true);
    release(bytes);
    if (mode === 'lazy') await assert.rejects(pending,/authorization changed/);
    else await pending;
    assert.equal(fs.existsSync(path.join(f.media,'old.jpg')),false);
    assert.equal(fs.existsSync(path.join(f.media,'later.jpg')),false);
    assert.equal(f.calls.length,1);
  });
}

for (const change of ['uncertain-save', 'exchange']) {
  test(`in-flight media is discarded after ${change}`, async t => {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const body = new Promise(resolve => { release = resolve; });
    const f = fixture(t, {disableDeadline:true,
      persistImpl:()=>{throw Object.assign(new Error('synthetic'),{code:'PUBLICATION_UNCERTAIN'});},
      fetchImpl:async()=>({ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>{started();return body;}})});
    fs.writeFileSync(f.cache,JSON.stringify([{id:'old',googleBaseUrl:'https://lh3.googleusercontent.com/old'}]));
    const pending=f.fetchMediaItemBytes('old'); await ready;
    if (change === 'uncertain-save') {
      assert.throws(()=>f.saveGoogleCredentials('id','secret'),{code:'PUBLICATION_UNCERTAIN'});
      assert.throws(()=>f.getGoogleAuthUrl('callback', 'state'),{code:'GOOGLE_CREDENTIALS_UNCERTAIN'});
    }
    else await f.exchangeGoogleCode('synthetic','callback');
    release(bytes); await assert.rejects(pending,/authorization changed/);
    assert.equal(fs.existsSync(path.join(f.media,'old.jpg')),false);
  });
}

test('media cannot start under old token during an in-flight account exchange', async t => {
  let release, started;
  const ready=new Promise(resolve=>{started=resolve;});
  const pendingProvider=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{envValues:{GOOGLE_CLIENT_ID:'id',GOOGLE_CLIENT_SECRET:'secret'},persistImpl:()=>{},
    fetchImpl:async()=>{started();return pendingProvider;}});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'old',googleBaseUrl:'https://lh3.googleusercontent.com/old'}]));
  const exchange=f.exchangeGoogleCode('synthetic','callback'); await ready;
  await assert.rejects(f.fetchMediaItemBytes('old'),/requires recovery/);
  assert.equal(f.calls.length,1);
  release({ok:true,json:async()=>({access_token:'new',refresh_token:'new',expires_in:60})});
  await exchange;
  assert.equal(fs.existsSync(path.join(f.media,'old.jpg')),false);
});

test('stale Picker metadata is not persisted after credential replacement',async t=>{
  let release,ready; const started=new Promise(r=>ready=r); const gate=new Promise(r=>release=r);
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  const f=fixture(t,{serviceSource:exposing,persistImpl:()=>{},fetchImpl:async()=>{ready();await gate;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/stale',mimeType:'image/jpeg'}]})};}});
  const before=JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture',googleBaseUrl:'old'}]);fs.writeFileSync(f.cache,before);
  const pending=f.refreshCachedMediaItem('ROW'); await started; const beforeCompletion=fs.readFileSync(f.cache,'utf8'); f.saveGoogleCredentials('new-id','new-secret');release();
  await assert.rejects(pending,/authorization changed/);assert.equal(fs.readFileSync(f.cache,'utf8'),beforeCompletion);
});

test('delayed Picker creation rejects when authorization changes before response or JSON', async t => {
  for (const delayAt of ['response', 'json']) {
    let release, ready;
    const started = new Promise(resolve => { ready = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const wait = async () => { ready(); await gate; };
    const f = fixture(t, { persistImpl: () => {}, fetchImpl: async () => {
      if (delayAt === 'response') await wait();
      return { ok: true, json: async () => {
        if (delayAt === 'json') await wait();
        return { id:'stale', pickerUri:'https://photos.google.com/picker/stale' };
      }};
    }});
    const pending = f.createPickerSession();
    await started; f.saveGoogleCredentials('new-id', 'new-secret'); release();
    await assert.rejects(pending, /authorization changed/);
  }
});

test('credential replacement retains deployed token state without blocking a new client ID', t => {
  const writes = [];
  const exposing = source + "\nmodule.exports.fixtureTokens=()=>tokens;";
  const tokensState = {accessToken:'access', refreshToken:'refresh', expiry:9999999999999};
  const f = fixture(t, {serviceSource:exposing, envValues:{GOOGLE_CLIENT_ID:'old', GOOGLE_CLIENT_SECRET:'old-secret'}, tokensState, persistImpl:v=>writes.push(v)});
  assert.equal(f.saveGoogleCredentials('new', 'new-secret'), true);
  assert.deepEqual(writes, [{GOOGLE_CLIENT_ID:'new', GOOGLE_CLIENT_SECRET:'new-secret'}]);
  assert.deepEqual(f.fixtureTokens(), tokensState);
});

test("review: Picker waits for an ordinary in-flight token refresh", async t => {
  let start,release;
  const started=new Promise(r=>start=r), gate=new Promise(r=>release=r);
  const exposing=source+"\nmodule.exports.fixtureRefresh=refreshAccessToken;";
  const f=fixture(t,{serviceSource:exposing,envValues:{GOOGLE_CLIENT_ID:"id",GOOGLE_CLIENT_SECRET:"secret"},tokensState:{accessToken:"",refreshToken:"refresh",expiry:0},fetchImpl:async url=>{
    if(url==="https://oauth2.googleapis.com/token"){start(); await gate; return {ok:true,json:async()=>({access_token:"fresh",expires_in:3600})};}
    return {ok:true,json:async()=>({id:"fixture-session"})};
  }});
  const refresh=f.fixtureRefresh(); await started;
  const picker=f.createPickerSessionUsingSavedAuthorization();
  release(); await refresh;
  assert.equal((await picker).id,"fixture-session");
});

test("unchanged client and changed client preserve existing tokens", async t => {
  const writes=[];
  const f=fixture(t,{envValues:{GOOGLE_CLIENT_ID:"id",GOOGLE_CLIENT_SECRET:"secret"},tokensState:{accessToken:"access",refreshToken:"refresh",expiry:9999999999999},persistImpl:v=>writes.push(v)});
  assert.equal(f.saveGoogleCredentials("id","secret"),true);
  assert.equal(writes.length,1);
  const exposing=source+"\nmodule.exports.fixtureTokens=()=>tokens;";
  const g=fixture(t,{serviceSource:exposing,envValues:{GOOGLE_CLIENT_ID:"id",GOOGLE_CLIENT_SECRET:"secret"},tokensState:{accessToken:"access",refreshToken:"",expiry:9999999999999},persistImpl:()=>{}});
  assert.equal(g.saveGoogleCredentials("other","secret"),true);
  assert.equal(g.fixtureTokens().accessToken,"access");
  assert.equal(g.fixtureTokens().expiry,9999999999999);
});

test('Picker recovery tolerates an unrelated in-flight ordinary refresh', async t => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, {serviceSource: source + '\nmodule.exports.fixtureRefresh=refreshAccessToken;',
    envValues: {GOOGLE_CLIENT_ID:'id', GOOGLE_CLIENT_SECRET:'secret'},
    tokensState: {accessToken:'access', refreshToken:'refresh', expiry:0},
    fetchImpl: async () => { entered(); await gate; return {ok:true,json:async()=>({access_token:'fresh',expires_in:3600})}; }});
  const refresh = f.fixtureRefresh(); await started;
  assert.deepEqual(await f.recoverSelectedGooglePhotosMedia('fixture', {listMediaItems:async()=>({mediaItems:[]})}), []);
  release(); await refresh;
});

for (const sameUrl of [false,true]) test("Picker retry uses current token after refresh, same URL: "+sameUrl,async t=>{
  const exposed=source.replace("module.exports = {","module.exports = { refreshAccessToken,");
  assert.notEqual(exposed,source);
  let mediaRequests=0;
  const f=fixture(t,{
    serviceSource:exposed,
    tokensState:{accessToken:"old-access",refreshToken:"fixture-refresh",expiry:Number.MAX_SAFE_INTEGER},
    fetchImpl:async (url,options)=>{
      if(url==="https://oauth2.googleapis.com/token") return {ok:true,json:async()=>({access_token:"new-access",expires_in:3600})};
      if(url.startsWith("https://photospicker.googleapis.com/")) return {ok:true,json:async()=>({mediaItems:[{id:"token-retry",baseUrl:sameUrl ? "https://lh3.googleusercontent.com/old" : "https://lh3.googleusercontent.com/new"}]})};
      if(++mediaRequests===1){assert.equal(options.headers.Authorization,"Bearer old-access");await f.refreshAccessToken();return {ok:false,status:403};}
      assert.equal(options.headers.Authorization,"Bearer new-access");return response(bytes);
    }
  });
  fs.writeFileSync(f.cache,JSON.stringify([{id:"token-retry",googleBaseUrl:"https://lh3.googleusercontent.com/old",googleBaseUrlFetchedAt:Date.now(),googlePickerSessionId:"fixture-session"}]));
  assert.deepEqual((await f.fetchMediaItemBytes("token-retry")).buffer,bytes);
  assert.equal(mediaRequests,2);
});

test("Picker retry waits for an in-flight token refresh",async t=>{
  const exposed=source.replace("module.exports = {","module.exports = { refreshAccessToken,");
  let startRefresh,releaseRefresh,mediaRequests=0,refreshPromise;
  const started=new Promise(resolve=>{startRefresh=resolve;});
  const held=new Promise(resolve=>{releaseRefresh=resolve;});
  const f=fixture(t,{
    serviceSource:exposed,
    tokensState:{accessToken:"old-access",refreshToken:"fixture-refresh",expiry:Number.MAX_SAFE_INTEGER},
    fetchImpl:async (url,options)=>{
      if(url==="https://oauth2.googleapis.com/token"){startRefresh();await held;return {ok:true,json:async()=>({access_token:"new-access",expires_in:3600})};}
      if(url.startsWith("https://photospicker.googleapis.com/")) return {ok:true,json:async()=>({mediaItems:[{id:"inflight",baseUrl:"https://lh3.googleusercontent.com/new"}]})};
      if(++mediaRequests===1){refreshPromise=f.refreshAccessToken();return {ok:false,status:403};}
      assert.equal(options.headers.Authorization,"Bearer new-access");return response(bytes);
    }
  });
  fs.writeFileSync(f.cache,JSON.stringify([{id:"inflight",googleBaseUrl:"https://lh3.googleusercontent.com/old",googleBaseUrlFetchedAt:Date.now(),googlePickerSessionId:"fixture-session"}]));
  const request=f.fetchMediaItemBytes("inflight");await started;await new Promise(setImmediate);
  assert.equal(mediaRequests,1);releaseRefresh();await refreshPromise;
  assert.deepEqual((await request).buffer,bytes);assert.equal(mediaRequests,2);
});

test('manual media request stops stale fallback after its cached row is removed during Picker refresh',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photospicker.googleapis.com/')){ready();await held;return {ok:true,json:async()=>({mediaItems:[{id:'REMOVED',baseUrl:'https://lh3.googleusercontent.com/new'}]})};}
    return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'REMOVED',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1}]));
  const request=f.fetchMediaItemBytes('REMOVED'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;fs.writeFileSync(f.cache,'[]');release();await rejected;
  assert.equal(f.calls.length,1,'old content URL was never requested');
  assert.equal(fs.existsSync(path.join(f.media,'REMOVED.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
});

test('manual media request discards in-flight content after its cached row is removed',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>{
    ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'REMOVED',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
  const request=f.fetchMediaItemBytes('REMOVED'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;fs.writeFileSync(f.cache,'[]');release();await rejected;
  assert.equal(fs.existsSync(path.join(f.media,'REMOVED.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
});

test('manual media request retains the established initially-absent on-demand path',async t=>{
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>String(url).startsWith('https://photoslibrary.googleapis.com/')
    ? {ok:true,json:async()=>({baseUrl:'https://lh3.googleusercontent.com/on-demand'})}
    : {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes}});
  assert.deepEqual((await f.fetchMediaItemBytes('INITIAL_ABSENT')).buffer,bytes);
  assert.equal(fs.readFileSync(path.join(f.media,'INITIAL_ABSENT.jpg')).compare(bytes),0);
  assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
});

for(const [label,replacement] of [['unavailable','not-json'],['ambiguous',JSON.stringify([{id:'ROW'},{id:'ROW'}])]]) {
  test(`manual media request refuses an ${label} cache owner before publishing content`,async t=>{
    let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
    const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>{
      ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
    }});
    fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
    const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
    await started;fs.writeFileSync(f.cache,replacement);release();await rejected;
    assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),replacement);
  });
}

test('manual media request allows a newer score edit without replacing its metadata',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>{
    ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',rating:3,googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
  const request=f.fetchMediaItemBytes('ROW');await started;
  f.updateCachedMediaItemMetadata('ROW',{rating:8});release();assert.deepEqual((await request).buffer,bytes);
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0].rating,8);
  assert.deepEqual(fs.readFileSync(path.join(f.media,'ROW.jpg')),bytes);
});

test('manual media request discards in-flight bytes when its saved source changes',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>{
    ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const old={id:'ROW',rating:3,googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()};
  fs.writeFileSync(f.cache,JSON.stringify([old]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,newer);release();await rejected;
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media final Picker retry stops after its cached row is removed',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photospicker.googleapis.com/')){ready();await held;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/new'}]})};}
    return {ok:false,status:404,headers:{get:()=>null},arrayBuffer:async()=>Buffer.alloc(0)};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;fs.writeFileSync(f.cache,'[]');release();await rejected;
  assert.equal(f.calls.length,2,'no content request follows the refused final refresh');
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
});

test('manual media preserves the existing old-base fallback after its own normal refresh',async t=>{
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    const address=String(url);
    if(address.startsWith('https://photospicker.googleapis.com/'))return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/new'}]})};
    if(address.includes('/new='))return {ok:false,status:404,headers:{get:()=>null},arrayBuffer:async()=>Buffer.alloc(0)};
    assert.match(address,/\/old=/);return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',rating:7,googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1}]));
  assert.deepEqual((await f.fetchMediaItemBytes('ROW')).buffer,bytes);
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'))[0];assert.equal(saved.rating,7);assert.equal(saved.googleBaseUrl,'https://lh3.googleusercontent.com/new');
  assert.deepEqual(fs.readFileSync(path.join(f.media,'ROW.jpg')),bytes);
});

test('media HTTP reports a removed in-flight source as no-store failure, not stale bytes',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>{
    ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
  const get=await proxyServer(t,f),pending=get('ROW');await started;
  fs.writeFileSync(f.cache,'[]');release();const response=await pending;
  assert.equal(response.status,502);assert.equal(response.headers['cache-control'],'no-store');
  assert.deepEqual(JSON.parse(response.body),{error:'Failed to proxy Google Photos media item.'});
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),'[]');
});

for(const mode of ['http-body','network-error']) test(`Picker media failure excludes signed URLs from errors and logs (${mode})`,async t=>{
  const secret='https://lh3.googleusercontent.com/signed?token=secret-fixture';let cancelled=0,bodyReads=0;
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photospicker.googleapis.com/')){
      if(mode==='network-error')throw new Error(`network failed for ${secret}`);
      return {ok:false,status:403,body:{cancel:async()=>{cancelled++;}},text:async()=>{bodyReads++;return `fixture denied ${secret}`;}};
    }
    return {ok:false,status:404,headers:{get:()=>null},arrayBuffer:async()=>Buffer.alloc(0)};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1}]));
  const before=fs.readFileSync(f.cache,'utf8');
  let thrown;try{await f.fetchMediaItemBytes('ROW');}catch(error){thrown=error;}
  assert(thrown,'the failed request must reject');
  const outputs=JSON.stringify({message:thrown.message,warnings:f.warnings,errors:f.errors});
  assert.equal(outputs.includes(secret),false,'neither logs nor propagated errors include provider-controlled URL');
  assert.equal(bodyReads,0);assert.equal(cancelled,mode==='http-body'?2:0);
  if(mode==='http-body')assert.match(outputs,/HTTP 403/);
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

test('Picker listing error does not wait for a stalled error-body cancellation',{timeout:1500},async t=>{
  const f=fixture(t,{manualFeeds:true,fetchImpl:async()=>({ok:false,status:403,body:{cancel:()=>new Promise(()=>{})}})});
  await assert.rejects(f.listPickerMediaItems('fixture-session'),/HTTP 403/);
});

for(const mode of ['reject','throw']) test(`Picker listing contains a ${mode} error-body cancellation without leaking details`,async t=>{
  const secret='https://example.test/signed?token=secret-fixture';
  const cancel=()=>{if(mode==='throw')throw new Error(secret);return Promise.reject(new Error(secret));};
  const f=fixture(t,{manualFeeds:true,fetchImpl:async()=>({ok:false,status:503,body:{cancel}})});
  await assert.rejects(f.listPickerMediaItems('fixture-session'),/HTTP 503/);
  await new Promise(setImmediate);assert.equal(JSON.stringify(f.errors).includes(secret),false);
});

for(const operation of ['sync','recovery']) test(`Picker later-page failure leaves ${operation} cache and media unchanged`,async t=>{
  const secret='https://example.test/signed?token=secret-fixture';let calls=0;
  const f=fixture(t,{manualFeeds:true,fetchImpl:async()=>++calls===1
    ? {ok:true,json:async()=>({mediaItems:[{id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new'}],nextPageToken:'next'})}
    : {ok:false,status:403,body:{cancel:async()=>{}},text:async()=>secret}});
  const original=JSON.stringify([{id:'EXISTING',rating:8,googleBaseUrl:'https://lh3.googleusercontent.com/old'}]);
  const local=path.join(f.media,'EXISTING.jpg');fs.writeFileSync(f.cache,original);fs.writeFileSync(local,bytes);
  const request=operation==='sync' ? f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory})
    : f.recoverSelectedGooglePhotosMedia('fixture-session');
  await assert.rejects(request,/Google Picker media listing failed \(HTTP 403\)/);
  assert.equal(calls,2);assert.equal(fs.readFileSync(f.cache,'utf8'),original);assert.deepEqual(fs.readFileSync(local),bytes);
  assert.equal(fs.existsSync(path.join(f.media,'NEW.jpg')),false);
  assert.equal(JSON.stringify({errors:f.errors,warnings:f.warnings}).includes(secret),false);
});

test('manual media refuses an old source changed while authentication is in flight',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,tokensState:{accessToken:'old',refreshToken:'fixture',expiry:0},fetchImpl:async url=>{
    if(String(url)==='https://oauth2.googleapis.com/token'){ready();await held;return {ok:true,json:async()=>({access_token:'new',expires_in:3600})};}
    return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const old={id:'ROW',googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()};
  fs.writeFileSync(f.cache,JSON.stringify([old]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,newer);release();await rejected;
  assert.equal(f.calls.length,1,'no content or Picker request uses the stale source');
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media never falls back to an old source superseded during Picker refresh',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});const content=[];
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    const value=String(url);
    if(value.startsWith('https://photospicker.googleapis.com/')){
      if(value.includes('old-session')){ready();await held;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/older-refresh'}]})};}
      return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/new'}]})};
    }
    content.push(value);
    if(value.includes('/new='))return {ok:false,status:404,headers:{get:()=>null},arrayBuffer:async()=>Buffer.alloc(0)};
    return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const old={id:'ROW',googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1};
  fs.writeFileSync(f.cache,JSON.stringify([old]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/media fetch failed/);
  await started;const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new',googleBaseUrlFetchedAt:Date.now()}]);
  fs.writeFileSync(f.cache,newer);release();await rejected;
  assert(content.length>0);assert(content.every(url=>!url.includes('/old=')),'superseded old base must not be requested');
  assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media refuses old fallback when the source changes during a failed Picker request',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photospicker.googleapis.com/')){ready();await held;throw new Error('fixture provider failure');}
    assert.fail('no content should be fetched after a source change');
  }});
  const old={id:'ROW',googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1};
  fs.writeFileSync(f.cache,JSON.stringify([old]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,newer);release();await rejected;
  assert.equal(f.calls.length,1);assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media refuses stale content when source changes during the later token refresh',async t=>{
  let pickerReady,pickerRelease,authReady,authRelease;
  const pickerStarted=new Promise(resolve=>{pickerReady=resolve;}),pickerHeld=new Promise(resolve=>{pickerRelease=resolve;});
  const authStarted=new Promise(resolve=>{authReady=resolve;}),authHeld=new Promise(resolve=>{authRelease=resolve;});
  const exposing=source+'\nmodule.exports.fixtureExpire=()=>{ tokens.expiry=0; };';
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,serviceSource:exposing,
    tokensState:{accessToken:'old',refreshToken:'fixture',expiry:Number.MAX_SAFE_INTEGER},fetchImpl:async url=>{
      const value=String(url);
      if(value.startsWith('https://photospicker.googleapis.com/')){pickerReady();await pickerHeld;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/own-refresh'}]})};}
      if(value==='https://oauth2.googleapis.com/token'){authReady();await authHeld;return {ok:true,json:async()=>({access_token:'new',expires_in:3600})};}
      assert.fail('no content should be fetched after a source change');
    }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',rating:7,googlePickerSessionId:'fixture-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1}]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await pickerStarted;f.fixtureExpire();pickerRelease();await authStarted;
  const current=JSON.parse(fs.readFileSync(f.cache,'utf8'))[0];
  const newer=JSON.stringify([{...current,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,newer);authRelease();await rejected;
  assert.equal(f.calls.length,2);assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media refuses on-demand URL resolved after its saved source changes',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photoslibrary.googleapis.com/')){ready();await held;return {ok:true,json:async()=>({baseUrl:'https://lh3.googleusercontent.com/old'})};}
    assert.fail('no stale content should be requested');
  }});
  const old={id:'ROW',rating:7};fs.writeFileSync(f.cache,JSON.stringify([old]));
  const request=f.fetchMediaItemBytes('ROW'),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;const newer=JSON.stringify([{...old,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,newer);release();await rejected;
  assert.equal(f.calls.length,1);assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media can use a newer source observed during Picker refresh',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    const value=String(url);
    if(value.startsWith('https://photospicker.googleapis.com/')){ready();await held;return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/obsolete'}]})};}
    assert.match(value,/\/new=/);return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const old={id:'ROW',rating:7,googlePickerSessionId:'old-session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1};
  fs.writeFileSync(f.cache,JSON.stringify([old]));const request=f.fetchMediaItemBytes('ROW');await started;
  const newer=JSON.stringify([{...old,rating:9,googlePickerSessionId:'new-session',googleBaseUrl:'https://lh3.googleusercontent.com/new',googleBaseUrlFetchedAt:Date.now()}]);
  fs.writeFileSync(f.cache,newer);release();assert.deepEqual((await request).buffer,bytes);
  assert.equal(fs.readFileSync(f.cache,'utf8'),newer);assert.deepEqual(fs.readFileSync(path.join(f.media,'ROW.jpg')),bytes);
  assert.equal(f.calls.length,2);
});

for(const phase of ['initial','final']) test(`manual media rejects a newer source saved after ${phase} refresh resolves`,async t=>{
  let content=0;const newer=JSON.stringify([{id:'ROW',rating:9,googlePickerSessionId:'newer-session',googleBaseUrl:'https://lh3.googleusercontent.com/newer',googleBaseUrlFetchedAt:20}]);
  let f;f=fixture(t,{manualFeeds:true,disableDeadline:true,ioEffects:{renameSync:(perform,_from,to)=>{
    const value=perform();if(to===f.cache)queueMicrotask(()=>fs.writeFileSync(f.cache,newer));return value;
  }},fetchImpl:async url=>{
    const value=String(url);
    if(value.startsWith('https://photospicker.googleapis.com/'))return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/refresh'}]})};
    content++;if(phase==='final'&&content===1)return {ok:false,status:404,headers:{get:()=>null},arrayBuffer:async()=>Buffer.alloc(0)};
    return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',rating:7,googlePickerSessionId:'session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:phase==='final'?Date.now():1}]));
  await assert.rejects(f.fetchMediaItemBytes('ROW'),/source.*(changed|unavailable)/i);
  assert.equal(content,phase==='final'?1:0);assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media keeps ordinary old-base fallback after an own-refresh projection error',async t=>{
  let reads=0;
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    const value=String(url);
    if(value.startsWith('https://photospicker.googleapis.com/'))return {ok:true,json:async()=>({mediaItems:[{id:'ROW',baseUrl:'https://lh3.googleusercontent.com/new'}]})};
    assert.match(value,/\/old=/);return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',rating:7,googlePickerSessionId:'session',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1}]));
  const options={get width(){if(++reads===1)throw new Error('fixture projection failure');return 640;},height:480};
  assert.deepEqual((await f.fetchMediaItemBytes('ROW',options)).buffer,bytes);
  assert.equal(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0].rating,7);assert.equal(f.warnings.length,1);
});

test('manual refresh returns a row and raw source from the same cache observation',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  const newer=JSON.stringify([{id:'ROW',googleBaseUrl:'https://lh3.googleusercontent.com/new',googleBaseUrlFetchedAt:2}]);
  let armed=false,reads=0,f;f=fixture(t,{manualFeeds:true,serviceSource:exposing,ioEffects:{readFileSync:(perform,file)=>{
    const value=perform();if(armed&&file===f.cache&&++reads===1)fs.writeFileSync(f.cache,newer);return value;
  }}});
  fs.writeFileSync(f.cache,JSON.stringify([{id:'ROW',googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:1}]));
  armed=true;const result=await f.refreshCachedMediaItem('ROW');
  assert.equal(result.row.googleBaseUrl,result.source.googleBaseUrl,'row and source must describe the same read');
  assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

test('manual media refuses a stale candidate when source changes during URL projection',async t=>{
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>assert.fail('stale content must not be fetched')});
  const old={id:'ROW',rating:7,googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()};
  const newer=JSON.stringify([{...old,googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);
  fs.writeFileSync(f.cache,JSON.stringify([old]));let changed=false;
  const options={get width(){if(!changed){changed=true;fs.writeFileSync(f.cache,newer);}return 640;},height:480};
  await assert.rejects(f.fetchMediaItemBytes('ROW',options),/source.*(changed|unavailable)/i);
  assert.equal(changed,true);assert.equal(f.calls.length,0);assert.equal(fs.existsSync(path.join(f.media,'ROW.jpg')),false);assert.equal(fs.readFileSync(f.cache,'utf8'),newer);
});

// Characterizes the current bare-ID association; it is not an ownership guarantee.
test('Picker same-ID observations can attach orphaned legacy owners without a cache row',async t=>{
  const {DatabaseSync}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const {createManualFeedService}=require('./manualFeedService.js');
  const {createPhotoCommentStore}=require('./photoComments.js');
  const f=fixture(t,{manualFeeds:true}),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=initializeManualFeedStore(db),reference={source:'google',id:'FEED_ONLY'};
  const feeds=['First fixture','Second fixture'].map(name=>store.create({
    requestId:randomUUID(),name,members:[reference]},()=>true));
  const unselected=store.create({requestId:randomUUID(),name:'Unselected fixture',
    members:[{source:'google',id:'NOT_SELECTED'}]},()=>true);
  const service=createManualFeedService({store,observeOwners:()=>({local:{status:'available',collections:{}},
    google:{status:'available',items:f.getCachedMediaItemsForIdentity()}})});
  const commentsFile=path.join(f.directory,'comments.json');
  const commentsDoc={privatePhotoComments:{version:1,entries:{'google:COMMENT_ONLY':'fixture note'}}};
  fs.writeFileSync(commentsFile,JSON.stringify(commentsDoc));
  const comments=createPhotoCommentStore({jsonPath:commentsFile});
  const oldBytes=Buffer.from('old orphan fixture bytes');
  fs.writeFileSync(path.join(f.media,'FILE_ONLY.jpg'),oldBytes);
  fs.writeFileSync(f.cache,JSON.stringify([{id:'OCCUPIED',googleBaseUrl:'https://lh3.googleusercontent.com/old',
    rating:7,loved:true,custom:'fixture metadata'}]));
  const beforeChanges=db.prepare('SELECT total_changes() AS n').get().n;
  assert.deepEqual(feeds.map(feed=>service.read(feed.id).members[0].status),['missing','missing']);
  assert.equal(service.read(unselected.id).members[0].status,'missing');
  assert.deepEqual(feeds.map(feed=>store.read(feed.id).playbackEnabled),[false,false]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')).map(row=>row.id),['OCCUPIED']);

  const ids=['OCCUPIED','FEED_ONLY','COMMENT_ONLY','FILE_ONLY','CLEAN'];
  let download=Promise.resolve(),downloadIds=[];
  try {
    await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:store.withReferenceInventory,
      listMediaItems:async()=>({mediaItems:ids.map(id=>({id,
        baseUrl:'https://lh3.googleusercontent.com/fixture-'+id,mimeType:'image/jpeg'}))}),
      downloadMediaItems:(items,priority)=>{
        downloadIds=items.map(item=>item.id);download=f.downloadSyncMediaItems(items,priority);return download;
      }});
  } catch (error) { await download.catch(()=>{});throw error; }
  await download;
  assert.deepEqual(new Set(downloadIds),new Set(ids));assert.equal(downloadIds.length,ids.length);
  assert.equal(f.calls.length,4,'the real downloader skips the existing nonempty file');
  assert.deepEqual(new Set(f.calls.map(([url])=>new URL(url).pathname.split('=')[0])),
    new Set(['OCCUPIED','FEED_ONLY','COMMENT_ONLY','CLEAN'].map(id=>'/fixture-'+id)));
  assert.deepEqual(fs.readFileSync(path.join(f.media,'CLEAN.jpg')),bytes);
  const rows=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.deepEqual(new Set(rows.map(row=>row.id)),new Set(ids));assert.equal(rows.length,ids.length);
  const occupied=rows.find(row=>row.id==='OCCUPIED');
  assert.equal(occupied.googleBaseUrl,'https://lh3.googleusercontent.com/fixture-OCCUPIED');
  assert.equal(occupied.googlePickerSessionId,'fixture-session');
  assert.equal(occupied.rating,7);assert.equal(occupied.loved,true);assert.equal(occupied.custom,'fixture metadata');
  assert.deepEqual(feeds.map(feed=>service.read(feed.id).members[0].status),['resolved','resolved']);
  assert.equal(service.read(unselected.id).members[0].status,'missing');
  assert.deepEqual(feeds.map(feed=>store.read(feed.id).members),[[reference],[reference]]);
  assert.deepEqual(feeds.map(feed=>store.read(feed.id).playbackEnabled),[false,false]);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,beforeChanges);
  const commentPhoto=rows.find(row=>row.id==='COMMENT_ONLY');
  assert.equal(comments.read(commentPhoto).comment,'fixture note');
  assert.equal(comments.read(rows.find(row=>row.id==='CLEAN')).comment,'');
  assert.deepEqual(JSON.parse(fs.readFileSync(commentsFile,'utf8')),commentsDoc);
  const request=await proxyServer(t,f),response=await request('FILE_ONLY');
  assert.equal(response.status,200);assert.deepEqual(response.body,oldBytes);
  const cleanResponse=await request('CLEAN');
  assert.equal(cleanResponse.status,200);assert.deepEqual(cleanResponse.body,bytes);
  assert.equal(f.calls.length,4,'both proxy reads use local fixture files, not provider fetch');
});


// Synthetic downloader custody controls: actual service, private fixture files.
const custodySafe = require('@openclaw/fs-safe');
const custodyRow = id => ({ id, url: `/api/google-photos/media/${id}`,
  googleBaseUrl: 'https://lh3.googleusercontent.com/old', googlePickerSessionId: 'session-a', googleBaseUrlFetchedAt: 1 });
const custodyStages = f => fs.readdirSync(f.media).filter(name => name.startsWith('.lumina-media-'));
const custodyTarget = f => path.join(f.media, 'held.jpg');
const custodyMove = intercept => ({
  configureFsSafeNative: custodySafe.configureFsSafeNative,
  root: async (dir, options) => {
    const root = await custodySafe.root(dir, options);
    return { move: (from, to, moveOptions) => intercept(root, dir, from, to, moveOptions) };
  }
});
const heldCustodyMove = () => {
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  return { ready, release: () => release(), adapter: custodyMove(async (root, dir, from, to, options) => {
    entered({ dir, from }); await wait; return root.move(from, to, options);
  }) };
};

test('reviewed preservation download checks a changed source without manual feeds', {timeout:15000}, async t => {
  for (const changed of [false,true]) {
    const gate=heldCustodyMove(),row=custodyRow('held'),f=fixture(t,{fsSafeImpl:gate.adapter});
    fs.writeFileSync(f.cache,JSON.stringify([row]));
    const pending=f.downloadSyncMediaItems([row],new Set(),{preserveExisting:true});
    try {
      await gate.ready;
      if (changed) fs.writeFileSync(f.cache,JSON.stringify([{...row,googleBaseUrl:'https://lh3.googleusercontent.com/new'}]));
      gate.release();await pending;
      assert.equal(f.calls.length,1);
      if (changed) assert.equal(fs.existsSync(custodyTarget(f)),false,'stale bytes are not published');
      else assert.deepEqual(fs.readFileSync(custodyTarget(f)),bytes);
    } finally {gate.release();await pending;}
  }
});

test('custody: fresh unique source publishes complete single-link bytes', async t => {
  const f = fixture(t, { manualFeeds: true }), row = custodyRow('held');
  fs.writeFileSync(f.cache, JSON.stringify([null, row]));
  await f.downloadSyncMediaItems([row]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
  assert.equal(fs.statSync(custodyTarget(f)).nlink, 1);
  assert.deepEqual(custodyStages(f), []);
  assert.deepEqual(f.warnings, []);
});

for (const change of ['source', 'grant', 'unrelated rating']) {
  test(`custody: ${change} while move waits is handled at final admission`, {timeout: 15000}, async t => {
    const gate = heldCustodyMove(), row = custodyRow('held');
    const f = fixture(t, { manualFeeds: true, fsSafeImpl: gate.adapter, persistImpl: () => {} });
    fs.writeFileSync(f.cache, JSON.stringify([row]));
    const pending = f.downloadSyncMediaItems([row]);
    try {
      const held = await gate.ready;
      assert.deepEqual(fs.readFileSync(path.join(held.dir, held.from)), bytes, 'complete stage exists');
      if (change === 'source') fs.writeFileSync(f.cache, JSON.stringify([{ ...row, googleBaseUrl: 'https://lh3.googleusercontent.com/new' }]));
      if (change === 'grant') assert.equal(f.saveGoogleCredentials('synthetic-id', 'synthetic-secret'), true);
      if (change === 'unrelated rating') fs.writeFileSync(f.cache, JSON.stringify([{ ...row, rating: 4 }]));
      gate.release(); await pending;
      assert.equal(f.calls.length, 1);
      assert.match(f.calls[0][0], /\/old=/, 'bytes were requested from the observed source');
      if (change === 'unrelated rating') {
        assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
        assert.equal(fs.statSync(custodyTarget(f)).nlink, 1);
        assert.deepEqual(f.warnings, []);
      } else {
        assert.equal(fs.existsSync(custodyTarget(f)), false, 'stale bytes must not publish');
        assert.equal(f.warnings.length, 1);
        assert.equal(custodyStages(f).length, 1, 'uncertain stage remains separate');
        f.cleanOrphanedMediaFiles([row]);
        assert.deepEqual(custodyStages(f), [], 'a later fresh cleanup removes the orphan');
      }
    } finally { gate.release(); await pending; }
  });
}

test('custody: late winning file is not overwritten', async t => {
  let installed = false, completeStage = false;
  const adapter = custodyMove((root, dir, from, to, options) => root.move(from, to, {
    ...options, assertBeforeMutation: () => {
      options.assertBeforeMutation();
      completeStage = fs.readFileSync(path.join(dir, from)).equals(bytes);
      if (!installed) { fs.writeFileSync(path.join(dir, to), 'late winner', {flag:'wx'}); installed = true; }
    }
  }));
  const f = fixture(t, { manualFeeds: true, fsSafeImpl: adapter }), row = custodyRow('held');
  fs.writeFileSync(f.cache, JSON.stringify([row]));
  await f.downloadSyncMediaItems([row]);
  assert.equal(installed, true); assert.equal(completeStage, true);
  assert.equal(fs.readFileSync(custodyTarget(f), 'utf8'), 'late winner');
  assert.equal(fs.statSync(custodyTarget(f)).nlink, 1);
  f.cleanOrphanedMediaFiles([row]);
  assert.equal(fs.readFileSync(custodyTarget(f), 'utf8'), 'late winner');
});

test('custody: a replaced stage is neither published nor deleted', {timeout:15000}, async t => {
  const gate = heldCustodyMove(), row = custodyRow('held');
  const f = fixture(t, {manualFeeds:true, fsSafeImpl:gate.adapter});
  fs.writeFileSync(f.cache, JSON.stringify([row]));
  const pending = f.downloadSyncMediaItems([row]);
  try {
    const held = await gate.ready, original = path.join(held.dir, held.from), saved = path.join(held.dir, 'detached-stage');
    fs.renameSync(original, saved); fs.writeFileSync(original, 'replacement', {flag:'wx'});
    gate.release(); await pending;
    assert.equal(fs.existsSync(custodyTarget(f)), false);
    assert.equal(fs.readFileSync(original, 'utf8'), 'replacement');
    assert.deepEqual(fs.readFileSync(saved), bytes);
    assert.equal(f.warnings.length, 1);
  } finally { gate.release(); await pending; }
});

test('custody: old cleanup is skipped while a stage is owned, not replayed', {timeout:15000}, async t => {
  const gate = heldCustodyMove(), row = custodyRow('held');
  const f = fixture(t, {manualFeeds:true, fsSafeImpl:gate.adapter});
  fs.writeFileSync(f.cache, JSON.stringify([row]));
  const stale = path.join(f.media, 'stale.jpg'); fs.writeFileSync(stale, 'stale');
  const pending = f.downloadSyncMediaItems([row]);
  try {
    const held = await gate.ready;
    f.cleanOrphanedMediaFiles([]);
    assert.equal(fs.existsSync(path.join(held.dir, held.from)), true);
    assert.equal(fs.existsSync(stale), true);
    gate.release(); await pending;
    assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
    assert.equal(fs.existsSync(stale), true, 'the skipped inventory was not replayed');
    f.cleanOrphanedMediaFiles([row]);
    assert.equal(fs.existsSync(stale), false);
    assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
  } finally { gate.release(); await pending; }
});

test('custody: unavailable native move fails closed without leaking details or linking', async t => {
  const adapter = { configureFsSafeNative: ({mode}) => assert.equal(mode, 'require'),
    root: async () => { throw Object.assign(new Error('private fixture diagnostic'), {code:'helper-unavailable'}); } };
  const f = fixture(t, {manualFeeds:true, fsSafeImpl:adapter}), row = custodyRow('held');
  fs.writeFileSync(f.cache, JSON.stringify([row]));
  await f.downloadSyncMediaItems([row]);
  assert.equal(fs.existsSync(custodyTarget(f)), false);
  assert.equal(f.io.some(([method]) => method === 'linkSync'), false);
  assert.equal(f.warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(f.warnings), /private fixture diagnostic/);
});

test('custody: duplicate or unreadable source fails closed without exposing cache text', async t => {
  const f = fixture(t, {manualFeeds:true}), row = custodyRow('held');
  fs.writeFileSync(f.cache, JSON.stringify([row, {...row}]));
  await f.downloadSyncMediaItems([row]);
  assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(custodyTarget(f)), false);
  fs.writeFileSync(f.cache, '{"private-fixture-marker":');
  await f.downloadSyncMediaItems([row]);
  assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(custodyTarget(f)), false);
  assert.doesNotMatch(JSON.stringify(f.warnings), /private-fixture-marker/);
});


for (const mode of ['native', 'yielding negative control']) {
  test(`custody upgrade: ${mode} checks the microtask gap after final assertion`, async t => {
    let callbacks = 0; const observed = [];
    const adapter = custodyMove(async (root, dir, from, to, options) => {
      const observe = () => { options.assertBeforeMutation(); callbacks++; queueMicrotask(() => observed.push(fs.existsSync(path.join(dir, to)))); };
      if (mode === 'yielding negative control') {
        observe(); await Promise.resolve();
        return root.move(from, to, {...options, assertBeforeMutation: () => {}});
      }
      return root.move(from, to, {...options, assertBeforeMutation: observe});
    });
    const f = fixture(t, {manualFeeds:true, fsSafeImpl:adapter}), row = custodyRow('held');
    fs.writeFileSync(f.cache, JSON.stringify([row]));
    await f.downloadSyncMediaItems([row]);
    assert.equal(callbacks, 1, 'final authority assertion ran exactly once');
    assert.deepEqual(observed, [mode === 'native'], 'the negative control detects an intervening microtask');
    assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
    assert.equal(fs.statSync(custodyTarget(f)).nlink, 1);
  });
}

test('custody upgrade: post-publication error preserves the target', async t => {
  let published = false;
  const adapter = custodyMove(async (root, dir, from, to, options) => {
    await root.move(from, to, options); published = true;
    throw new Error('synthetic post-publication error');
  });
  const f = fixture(t, {manualFeeds:true, fsSafeImpl:adapter}), row = custodyRow('held');
  fs.writeFileSync(f.cache, JSON.stringify([row]));
  await f.downloadSyncMediaItems([row]);
  assert.equal(published, true);
  assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
  assert.equal(fs.statSync(custodyTarget(f)).nlink, 1);
  assert.deepEqual(custodyStages(f), []);
  assert.equal(f.warnings.length, 1);
  f.cleanOrphanedMediaFiles([row]);
  assert.deepEqual(fs.readFileSync(custodyTarget(f)), bytes);
});

test('Picker review selected preview refuses an asynchronous owner observation',async t=>{
  const sharp=require('sharp'),incoming=await sharp({create:{width:4,height:4,channels:3,background:'#426889'}}).jpeg().toBuffer();
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
    ? new Response(JSON.stringify({mediaItems:[{id:'FIXTURE',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/fixture'}}]}))
    : new Response(incoming)});
  await assert.rejects(f.getPickerReviewPreview('fixture-session',0,{observeSelected:()=>Promise.reject(new Error('private'))}),/Google review unavailable/);
});

test('private Google review observes a selected raw row and orphan media without writes', t=>{
  const f=fixture(t),id='FIXTURE',media=path.join(f.media,id+'.jpg');
  const before=f.io.length;
  assert.deepEqual(f.observeGoogleReviewOwners(id),{cache:null,media:{status:'absent'}});
  const row={id,googleBaseUrl:'https://lh3.googleusercontent.com/private',rating:7};
  fs.writeFileSync(f.cache,JSON.stringify([row]));fs.writeFileSync(media,bytes);
  const observed=f.observeGoogleReviewOwners(id);
  assert.deepEqual(observed.cache,row);assert.equal(observed.media.status,'nonempty');assert.equal(observed.media.stamp.length,5);
  fs.truncateSync(media,0);assert.equal(f.observeGoogleReviewOwners(id).media.status,'empty');
  fs.writeFileSync(f.cache,'[]');assert.equal(f.observeGoogleReviewOwners(id).cache,null);
  assert.equal(f.calls.length,0);
  assert.equal(f.io.slice(before).some(([method])=>['writeFileSync','unlinkSync','renameSync','mkdirSync'].includes(method)),false);
});

test('private Google review rejects malformed, unsafe or ambiguous cache observations', t=>{
  const f=fixture(t),row={id:'FIXTURE',googleBaseUrl:'https://lh3.googleusercontent.com/private'};
  for(const value of ['{}','{',Buffer.from('{"x":"\xff"}','binary'),JSON.stringify([row,row])]) {
    fs.writeFileSync(f.cache,value);assert.throws(()=>f.observeGoogleReviewOwners('FIXTURE'));
  }
  fs.truncateSync(f.cache,8*1024*1024+1);assert.throws(()=>f.observeGoogleReviewOwners('FIXTURE'),/unavailable/);
  fs.unlinkSync(f.cache);const outside=path.join(f.directory,'outside.json');fs.writeFileSync(outside,'[]');fs.symlinkSync(outside,f.cache);
  assert.throws(()=>f.observeGoogleReviewOwners('FIXTURE'),/unavailable/);assert.equal(fs.readFileSync(outside,'utf8'),'[]');
  assert.equal(f.calls.length,0);
});

test('private Google review refuses unsafe media instead of claiming absence',t=>{
  const f=fixture(t),outside=path.join(f.directory,'outside.jpg'),media=path.join(f.media,'FIXTURE.jpg');
  fs.writeFileSync(outside,'outside');fs.symlinkSync(outside,media);
  assert.throws(()=>f.observeGoogleReviewOwners('FIXTURE'),/unavailable/);
  assert.equal(fs.readFileSync(outside,'utf8'),'outside');assert.equal(f.calls.length,0);
});

test('private local review previews common formats without changing originals',async t=>{
  const sharp=require('sharp'),f=fixture(t,{disableDeadline:true});
  const input=sharp({create:{width:16,height:8,channels:4,background:'#22558880'}});
  const images=await Promise.all([input.clone().png().toBuffer(),input.clone().webp().toBuffer(),input.clone().gif().toBuffer()]);
  for (const [index,original] of images.entries()) {
    const id=`FORMAT_${index}`, filename=path.join(f.media,id+'.jpg');
    fs.writeFileSync(filename,original);
    await assert.rejects(f.fetchLocalThumbnail(id),/Cached JPEG unavailable/);
    let observed;
    const preview=await f.fetchLocalReviewThumbnail(id,{observeInput:digest=>{observed=digest;}}), meta=await sharp(preview).metadata();
    assert.equal(observed,digestOf(original));assert.equal(meta.format,'jpeg');assert.equal(meta.width,16);assert.equal(meta.height,8);
    assert.deepEqual(fs.readFileSync(filename),original);
  }
  const jpeg=await input.clone().jpeg().toBuffer();
  fs.writeFileSync(path.join(f.media,'JPEG.jpg'),jpeg);
  assert.equal((await sharp(await f.fetchLocalReviewThumbnail('JPEG')).metadata()).format,'jpeg');
  assert.deepEqual(fs.readFileSync(path.join(f.media,'JPEG.jpg')),jpeg);
  fs.writeFileSync(path.join(f.media,'SVG.jpg'),'<svg xmlns="http://www.w3.org/2000/svg"/>');
  await assert.rejects(f.fetchLocalReviewThumbnail('SVG'),/Local comparison unavailable/);
  assert.equal(f.calls.length,0);
  assert.equal(f.io.filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
});

test('private local review rejects high-bit raster header lookalikes',t=>{
  const exposing=source.replace('module.exports = {','module.exports = { isReviewImage,');
  const f=fixture(t,{serviceSource:exposing});
  const gif=Buffer.from([...Buffer.from('GIF89a')].map(value=>value|0x80));
  const webp=Buffer.from([...Buffer.from('RIFF0000WEBP')].map((value,index)=>index<4||index>=8?value|0x80:value));
  assert.equal(f.isReviewImage(gif),false);
  assert.equal(f.isReviewImage(webp),false);
});

test('reviewed new-item batch publishes only clean photos once and preserves old owners',t=>{
  const f=fixture(t,{manualFeeds:true}),old={id:'old',url:'/api/google-photos/media/old',custom:{keep:true}};
  fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,'file.jpg'),'keep-file');
  const photo=id=>({id,type:'PHOTO',mediaFile:{baseUrl:`https://lh3.googleusercontent.com/${id}`,mimeType:'image/jpeg'}});
  const items=[photo('newA'),photo('old'),photo('file'),photo('note'),photo('feed'),photo('newB'),{id:'video',type:'VIDEO'}];
  const before=f.io.length,result=f.appendReviewedNewMediaItems(items,'fixture-session',f.getGoogleAuthorizationEpoch(),new Set(['note','feed']));
  assert.deepEqual(result.rows.map(row=>row.id),['newA','newB']);
  assert.deepEqual(result.reviewIndexes,[1,2,3,4]);assert.equal(result.nonPhotos,1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')).map(row=>row.id),['old','newA','newB']);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8'))[0],old);
  assert.equal(fs.readFileSync(path.join(f.media,'file.jpg'),'utf8'),'keep-file');
  assert.equal(f.io.slice(before).filter(([method])=>method==='renameSync').length,1);
  assert.equal(f.calls.length,0);
  const bytes=fs.readFileSync(f.cache),again=f.appendReviewedNewMediaItems(items,'fixture-session',f.getGoogleAuthorizationEpoch(),new Set(['note','feed']));
  assert.equal(again.rows.length,0);assert.deepEqual(again.reviewIndexes,[0,1,2,3,4,5]);assert.deepEqual(fs.readFileSync(f.cache),bytes);
});

test('reviewed new-item batch refuses malformed or unsafe selection without partial write',t=>{
  const f=fixture(t,{manualFeeds:true}),photo=id=>({id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}});
  const before=fs.readFileSync(f.cache);
  for(const items of [[photo('one'),photo('one')],[photo('one'),{...photo('two'),mediaFile:{baseUrl:'https://example.invalid/x'}}],
    [photo('one'),{id:'bad/path',type:'PHOTO'}],[photo('one'),{id:'bad',type:'UNKNOWN'}],
    [photo('one'),{id:'untyped',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/untyped'}}],
    [photo('one'),{id:'unspecified',type:'TYPE_UNSPECIFIED',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/unspecified'}}]]) {
    assert.throws(()=>f.appendReviewedNewMediaItems(items,'fixture-session',f.getGoogleAuthorizationEpoch(),new Set()));
    assert.deepEqual(fs.readFileSync(f.cache),before);
  }
  const outside=path.join(f.directory,'outside');fs.writeFileSync(outside,'preserve');fs.symlinkSync(outside,path.join(f.media,'two.jpg'));
  assert.throws(()=>f.appendReviewedNewMediaItems([photo('one'),photo('two')],'fixture-session',f.getGoogleAuthorizationEpoch(),new Set()));
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(outside,'utf8'),'preserve');
});

test('Picker batch consumes one bounded paginated listing without fetching thumbnails',async t=>{
  let page=0,observations=0;
  const f=fixture(t,{disableDeadline:true,fetchImpl:async()=>new Response(JSON.stringify(++page===1
    ? {mediaItems:[{id:'PRIVATE_A',type:'PHOTO'}],nextPageToken:'next'}
    : {mediaItems:[{id:'PRIVATE_B',type:'PHOTO'}]}))});
  const result=await f.withPickerReviewItems('fixture-session',{observeSelected:items=>{observations++;return {count:items.length};}});
  assert.deepEqual(result,{count:2});assert.equal(observations,1);assert.equal(f.calls.length,2);
  assert.ok(f.calls.every(([url])=>String(url).startsWith('https://photospicker.googleapis.com/')));
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|fixture-access|fixture-session/);
  const duplicate=fixture(t,{disableDeadline:true,fetchImpl:async()=>new Response(JSON.stringify({mediaItems:[{id:'A'},{id:'A'}]}))});
  await assert.rejects(duplicate.withPickerReviewItems('fixture-session',{observeSelected:()=>{throw new Error('must not run');}}),/unavailable/);
  await assert.rejects(f.withPickerReviewItems('fixture-session',{observeSelected:()=>Promise.resolve()}),/unavailable/);
});

test('Picker review permits responsive pages across a longer overall listing deadline',async t=>{
  let page=0;
  const f=fixture(t,{deadlineMs:100,fetchImpl:async()=>{
    await new Promise(resolve=>setTimeout(resolve,10));
    const id=`P${page++}`;
    return new Response(JSON.stringify({mediaItems:[{id}],...(page<20?{nextPageToken:`next${page}`}:{})}));
  }});
  const result=await f.withPickerReviewItems('fixture-session',{observeSelected:items=>items.length});
  assert.equal(result,20);assert.equal(f.calls.length,20);
});

test('Picker new-only batch handles a full 2000-item selection with one listing and one cache write',async t=>{
  let page=0;
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async()=>{
    const start=page++*100;
    const mediaItems=Array.from({length:100},(_,i)=>({id:`N${start+i}`,type:'PHOTO',
      mediaFile:{baseUrl:`https://lh3.googleusercontent.com/item${start+i}`,mimeType:'image/jpeg'}}));
    return new Response(JSON.stringify({mediaItems,...(page<20?{nextPageToken:`page${page}`}:{})}));
  }});
  const before=f.io.length;
  const result=await f.withPickerReviewItems('fixture-session',{observeSelected:items=>
    f.appendReviewedNewMediaItems(items,'fixture-session',f.getGoogleAuthorizationEpoch(),new Set(['N4','N1999']))});
  assert.equal(f.calls.length,20);assert.equal(page,20);assert.equal(result.rows.length,1998);
  assert.deepEqual(result.reviewIndexes,[4,1999]);assert.equal(result.nonPhotos,0);
  assert.equal(f.io.slice(before).filter(([method])=>method==='renameSync').length,1);
  const rows=JSON.parse(fs.readFileSync(f.cache,'utf8'));assert.equal(rows.length,1998);
  assert.equal(rows.some(row=>row.id==='N4'||row.id==='N1999'),false);
  assert.ok(f.calls.every(([url])=>String(url).startsWith('https://photospicker.googleapis.com/')));
});

test('reviewed existing source association and undo preserve image and unrelated edits',t=>{
  const {GOOGLE_SOURCE_UNDO}=require('../domain/googleSourceReview.js'),{publicPhoto}=require('../domain/snapshot.js');
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7,custom:{keep:true}};
  const other={id:'OTHER',url:'/api/google-photos/media/OTHER',custom:'untouched'};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,JSON.stringify([old,other]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  assert.deepEqual(f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest),{id});
  let rows=JSON.parse(fs.readFileSync(f.cache,'utf8')),associated=rows[0];
  assert.equal(associated.googleBaseUrl,'https://lh3.googleusercontent.com/new');assert.ok(associated[GOOGLE_SOURCE_UNDO]);
  const gallery=require('../domain/permanentGallery.js').projectPermanentGallery({collections:{},
    googlePhotos:f.getCachedMediaItems({readOnly:true,includeUnavailable:true,preserveMembership:true}),scope:'google-cache',sort:'review',page:1,pageSize:24});
  assert.equal(gallery.photos[0].sourceReviewPending,true);
  assert.doesNotMatch(JSON.stringify(gallery),/old-session|new-session|luminaGoogleSourceUndo|googleusercontent/);
  assert.deepEqual(rows[1],other);assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
  assert.doesNotMatch(JSON.stringify(publicPhoto(associated)),/old-session|new-session|luminaGoogleSourceUndo|googleusercontent/);
  f.updateCachedMediaItemMetadata(id,{rating:9});
  const current=f.observeGoogleReviewOwners(id).cache;
  assert.deepEqual(f.undoReviewedExistingMediaItem(id,epoch,current),{id});
  rows=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.deepEqual(rows[0],{...old,rating:9});assert.deepEqual(rows[1],other);
  assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');assert.equal(f.calls.length,0);
});

test('reviewed existing source refuses a changed local image before association and undo',t=>{
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(file,'old-image');
  for(const digest of [undefined,'not-a-digest']) {
    const before=fs.readFileSync(f.cache);
    assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,digest));
    assert.deepEqual(fs.readFileSync(f.cache),before);
  }
  fs.writeFileSync(file,'new-image'); // Same size, different bytes after the comparison.
  const before=fs.readFileSync(f.cache);
  assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest),/changed/);
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(file,'utf8'),'new-image');
  fs.writeFileSync(file,'old-image');f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
  const associated=f.observeGoogleReviewOwners(id).cache;fs.writeFileSync(file,'new-image');
  const associatedBytes=fs.readFileSync(f.cache);
  assert.throws(()=>f.undoReviewedExistingMediaItem(id,epoch,associated));
  assert.throws(()=>f.keepReviewedExistingMediaItem(id,epoch,associated));
  assert.deepEqual(fs.readFileSync(f.cache),associatedBytes);assert.equal(fs.readFileSync(file,'utf8'),'new-image');
  assert.equal(f.calls.length,0);
});

test('reviewed existing source explicit keep removes only the receipt',t=>{
  const {GOOGLE_SOURCE_UNDO}=require('../domain/googleSourceReview.js');
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7,extra:{unchanged:true}};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(file,'old-image');
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
  f.updateCachedMediaItemMetadata(id,{rating:9});const pending=f.observeGoogleReviewOwners(id).cache;
  assert.ok(pending[GOOGLE_SOURCE_UNDO]);assert.deepEqual(f.keepReviewedExistingMediaItem(id,epoch,pending),{id});
  const kept=f.observeGoogleReviewOwners(id).cache;
  assert.equal(Object.hasOwn(kept,GOOGLE_SOURCE_UNDO),false);assert.equal(kept.googleBaseUrl,'https://lh3.googleusercontent.com/new');
  assert.equal(kept.googlePickerSessionId,'new-session');assert.equal(kept.rating,9);assert.deepEqual(kept.extra,{unchanged:true});
  const saved=fs.readFileSync(f.cache);assert.throws(()=>f.keepReviewedExistingMediaItem(id,epoch,kept));
  assert.deepEqual(fs.readFileSync(f.cache),saved);assert.equal(fs.readFileSync(file,'utf8'),'old-image');assert.equal(f.calls.length,0);
});

test('pending reviewed source can be observed and resolved without a Picker session',t=>{
  for (const choice of ['keep','undo']) {
    const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(file,'old-image');
    assert.deepEqual(f.getPendingSourceReview(id),{pending:false});
    f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
    const status=f.getPendingSourceReview(id);
    assert.deepEqual(Object.keys(status).sort(),['pending','revision']);assert.equal(status.pending,true);assert.match(status.revision,/^[a-f0-9]{64}$/);
    assert.deepEqual(f.getPendingSourceReview(id),status);assert.doesNotMatch(JSON.stringify(status),/session|googleusercontent|EXISTING/);
    f.updateCachedMediaItemMetadata(id,{rating:9});const changed=fs.readFileSync(f.cache);
    assert.throws(()=>f.resolvePendingSourceReview(id,epoch,status.revision,choice),/changed/);
    assert.deepEqual(fs.readFileSync(f.cache),changed);
    const fresh=f.getPendingSourceReview(id);assert.notEqual(fresh.revision,status.revision);
    assert.throws(()=>f.resolvePendingSourceReview(id,epoch,fresh.revision,'invalid'));
    assert.deepEqual(f.resolvePendingSourceReview(id,epoch,fresh.revision,choice),{id});
    assert.deepEqual(f.getPendingSourceReview(id),{pending:false});
    const resolved=f.observeGoogleReviewOwners(id).cache;
    assert.equal(resolved.googleBaseUrl,choice==='keep'?'https://lh3.googleusercontent.com/new':old.googleBaseUrl);
    assert.equal(resolved.rating,9);assert.equal(fs.readFileSync(file,'utf8'),'old-image');assert.equal(f.calls.length,0);
    assert.throws(()=>f.resolvePendingSourceReview(id,epoch,fresh.revision,choice),/changed/);
  }
});

test('reviewed missing image keeps the prior source until an explicit decision',t=>{
  for(const choice of ['keep','undo']){
    const f=fixture(t,{manualFeeds:true}),id='MISSING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));
    assert.deepEqual(f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,'absent'),{id});
    assert.equal(fs.existsSync(file),false);assert.equal(f.calls.length,0);
    const status=f.getPendingSourceReview(id);assert.equal(status.pending,true);assert.equal(status.missing,true);
    const result=f.resolvePendingSourceReview(id,epoch,status.revision,choice);
    assert.deepEqual(result,choice==='keep'?{id,needsDownload:true}:{id});
    const resolved=f.observeGoogleReviewOwners(id).cache;
    assert.equal(resolved.googleBaseUrl,choice==='keep'?'https://lh3.googleusercontent.com/new':old.googleBaseUrl);
    assert.equal(resolved.rating,7);assert.equal(fs.existsSync(file),false);assert.equal(f.calls.length,0);
  }
});

test('reviewed missing image refuses resolution when a local file appears',t=>{
  const f=fixture(t,{manualFeeds:true}),id='MISSING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,'absent');
  const status=f.getPendingSourceReview(id),before=fs.readFileSync(f.cache);fs.writeFileSync(file,'user-file');
  assert.throws(()=>f.getPendingSourceReview(id),/changed/);
  for(const choice of ['keep','undo'])assert.throws(()=>f.resolvePendingSourceReview(id,epoch,status.revision,choice));
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(file,'utf8'),'user-file');assert.equal(f.calls.length,0);
});

test('pending source decision survives a fresh synthetic service process',t=>{
  const {spawnSync}=require('node:child_process');
  const child=String.raw`
    const fs=require('node:fs'),path=require('node:path'),{compileFunction}=require('node:vm'),{createRequire}=require('node:module');
    const [file,cache,dir,expected,choice]=process.argv.slice(1),nativeRequire=createRequire(file),moduleFixture={exports:{}};
    compileFunction(fs.readFileSync(file,'utf8'),['module','require','__dirname','process','fetch','console','setTimeout','clearTimeout'],{filename:file})(
      moduleFixture,name=>name==='sharp'?{concurrency(){},cache(){}}:name==='../config/env.js'?{readEnvVar:()=>'',persistEnvVars:()=>{throw new Error('unexpected credential write');}}:nativeRequire(name),
      path.dirname(file),{env:{NODE_ENV:'isolated-restart-fixture',LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache,LUMINA_MANUAL_FEEDS_DIR:dir}},
      ()=>{throw new Error('unexpected synthetic network');},console,setTimeout,clearTimeout);
    const service=moduleFixture.exports,status=service.getPendingSourceReview('EXISTING');
    if(!status.pending||status.revision!==expected)throw new Error('pending decision was not recovered');
    service.resolvePendingSourceReview('EXISTING',service.getGoogleAuthorizationEpoch(),expected,choice);
    if(service.getPendingSourceReview('EXISTING').pending)throw new Error('decision not resolved');
    console.log('FRESH_PROCESS_RESOLVED');
  `;
  for(const choice of ['keep','undo']){
    const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(file,'old-image');
    f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
    const pending=f.getPendingSourceReview(id);
    const result=spawnSync(process.execPath,['-e',child,filename,f.cache,f.directory,pending.revision,choice],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']});
    assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/FRESH_PROCESS_RESOLVED/);
    const resolved=f.observeGoogleReviewOwners(id).cache;
    assert.equal(resolved.googleBaseUrl,choice==='keep'?'https://lh3.googleusercontent.com/new':old.googleBaseUrl);
    assert.equal(resolved.rating,7);assert.deepEqual(f.getPendingSourceReview(id),{pending:false});
    assert.equal(fs.readFileSync(file,'utf8'),'old-image');assert.equal(f.calls.length,0);
  }
});

test('pending reviewed source observation refuses changed local image or malformed receipt',t=>{
  const {GOOGLE_SOURCE_UNDO}=require('../domain/googleSourceReview.js');
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(file,'old-image');
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
  const pending=f.observeGoogleReviewOwners(id).cache, before=fs.readFileSync(f.cache);
  fs.writeFileSync(file,'new-image');assert.throws(()=>f.getPendingSourceReview(id),/changed/);
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(file,'utf8'),'new-image');
  fs.writeFileSync(file,'old-image');const tampered={...pending,[GOOGLE_SOURCE_UNDO]:{version:99}};
  fs.writeFileSync(f.cache,JSON.stringify([tampered]));const bad=fs.readFileSync(f.cache);
  assert.throws(()=>f.getPendingSourceReview(id),/unavailable/);assert.deepEqual(fs.readFileSync(f.cache),bad);assert.equal(f.calls.length,0);
});

test('reviewed existing source refuses stale, noncanonical, ambiguous or unavailable owners',t=>{
  for(const mode of ['stale','noncanonical','ambiguous','missing','unsafe','invalid-source','wrong-epoch','already-reviewed']) {
    const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:mode==='invalid-source'?'https://example.invalid/new':'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    let rows=[mode==='noncanonical'?{...old,url:'/old-noncanonical'}:old];
    if(mode==='ambiguous')rows.push({...old});
    fs.writeFileSync(f.cache,JSON.stringify(rows));
    const image=path.join(f.media,id+'.jpg');
    if(mode==='unsafe'){const outside=path.join(f.directory,'outside');fs.writeFileSync(outside,'outside');fs.symlinkSync(outside,image);}
    else if(mode!=='missing')fs.writeFileSync(image,'old-image');
    let expected=rows[0];
    if(mode==='stale'){expected=old;fs.writeFileSync(f.cache,JSON.stringify([{...old,rating:9}]));}
    if(mode==='already-reviewed'){
      f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
      expected=f.observeGoogleReviewOwners(id).cache;
    }
    const before=fs.readFileSync(f.cache);
    assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',mode==='wrong-epoch'?epoch+1:epoch,expected,oldImageDigest));
    assert.deepEqual(fs.readFileSync(f.cache),before,mode);
    if(mode==='unsafe')assert.equal(fs.readFileSync(path.join(f.directory,'outside'),'utf8'),'outside');
    else if(mode!=='missing')assert.equal(fs.readFileSync(image,'utf8'),'old-image');
    assert.equal(f.calls.length,0);
  }
});

test('reviewed existing source treats a post-rename failure as uncertain and requires fresh undo',t=>{
  let failAfterRename=false;
  const f=fixture(t,{manualFeeds:true,ioEffects:{renameSync:perform=>{
    const value=perform();if(failAfterRename){failAfterRename=false;throw new Error('synthetic lost acknowledgement');}return value;
  }}}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  failAfterRename=true;
  assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest),/lost acknowledgement/);
  const observed=f.observeGoogleReviewOwners(id).cache,bytesAfter=fs.readFileSync(f.cache);
  assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest));
  assert.deepEqual(fs.readFileSync(f.cache),bytesAfter);
  assert.deepEqual(f.undoReviewedExistingMediaItem(id,epoch,observed),{id});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[old]);
  assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
});

for(const mode of ['sync','recovery','refresh']) {
  test(`pending reviewed source is not superseded by routine ${mode}`,async t=>{
    const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
    const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>({ok:true,json:async()=>({mediaItems:[
      {id:'EXISTING',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/later',mimeType:'image/jpeg'}}]})})});
    const id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    const later={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/later',mimeType:'image/jpeg'}};
    fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
    f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);const before=fs.readFileSync(f.cache);
    let downloads=0,cleanups=0;
    const options={listMediaItems:async()=>({mediaItems:[later]}),downloadMediaItems:async()=>{downloads++;}};
    const operation=mode==='sync'?f.syncGoogleAlbum('other-session',{...options,withReferenceInventory:emptyReferenceInventory,cleanMediaFiles:()=>{cleanups++;}})
      :mode==='recovery'?f.recoverSelectedGooglePhotosMedia('other-session',options):f.refreshCachedMediaItem(id);
    await assert.rejects(operation,/review/i);
    assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
    assert.equal(downloads,0);assert.equal(cleanups,0);assert.equal(f.calls.length,0);
  });
}

for(const mode of ['proxy','downloader']) {
  test(`pending reviewed source preserves local bytes when ${mode} would fetch`,async t=>{
    const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(file,'old-image');
    f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
    assert.equal((await f.fetchMediaItemBytes(id)).buffer.toString(),'old-image');assert.equal(f.calls.length,0);
    fs.truncateSync(file,0);const current=f.observeGoogleReviewOwners(id).cache;
    if(mode==='proxy')await assert.rejects(f.fetchMediaItemBytes(id),/review/i);
    else await f.downloadSyncMediaItems([current],new Set([id]));
    assert.equal(f.calls.length,0);assert.equal(fs.statSync(file).size,0);
  });
}

test('reviewed source requires configured inventory for association but permits undo after it is disabled',t=>{
  const {associateReviewedGoogleSource}=require('../domain/googleSourceReview.js');
  const f=fixture(t,{manualFeeds:false}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  const before=fs.readFileSync(f.cache);
  assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest));assert.deepEqual(fs.readFileSync(f.cache),before);
  const pending=associateReviewedGoogleSource(old,{googleBaseUrl:'https://lh3.googleusercontent.com/new',
    googlePickerSessionId:'new-session',googleBaseUrlFetchedAt:2},oldImageDigest);
  fs.writeFileSync(f.cache,JSON.stringify([pending]));
  assert.deepEqual(f.undoReviewedExistingMediaItem(id,epoch,pending),{id});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[old]);
});

test('reviewed existing source refuses missing new provider URL instead of old-source fallback',t=>{
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  const before=fs.readFileSync(f.cache);
  for(const baseUrl of [undefined,'','   ']) {
    const item={id,type:'PHOTO',mediaFile:{...(baseUrl===undefined?{}:{baseUrl}),mimeType:'image/jpeg'}};
    assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest));
    assert.deepEqual(fs.readFileSync(f.cache),before);
  }
});

test('reviewed existing source does not create an undo receipt for malformed old access fields',t=>{
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const base={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  for(const patch of [{googleBaseUrl:'https://example.invalid/not-google'},{googlePickerSessionId:{unexpected:true}},
    {googleBaseUrlFetchedAt:-1},{googlePickerSessionId:'bad\nsession'}]) {
    const old={...base,...patch};fs.writeFileSync(f.cache,JSON.stringify([old]));const before=fs.readFileSync(f.cache);
    assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest));
    assert.deepEqual(fs.readFileSync(f.cache),before);
  }
  assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
});

test('reviewed existing source refuses malformed prior receipt without restoring it',t=>{
  const {GOOGLE_SOURCE_UNDO}=require('../domain/googleSourceReview.js');
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
  const associated=f.observeGoogleReviewOwners(id).cache;
  for(const before of [{googleBaseUrl:'https://example.invalid/not-google'},{googlePickerSessionId:{unexpected:true}},
    {googleBaseUrlFetchedAt:-1},{googlePickerSessionId:'bad\nsession'}]) {
    const tampered={...associated,[GOOGLE_SOURCE_UNDO]:{...associated[GOOGLE_SOURCE_UNDO],before}};
    fs.writeFileSync(f.cache,JSON.stringify([tampered]));const bytesBefore=fs.readFileSync(f.cache);
    assert.throws(()=>f.undoReviewedExistingMediaItem(id,epoch,tampered));
    assert.deepEqual(fs.readFileSync(f.cache),bytesBefore);
  }
  assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
});

test('reviewed existing source undo refuses newer source or stale row observations',t=>{
  const f=fixture(t,{manualFeeds:true}),id='EXISTING',epoch=f.getGoogleAuthorizationEpoch();
  const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1};
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,JSON.stringify([old]));fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,oldImageDigest);
  const observed=f.observeGoogleReviewOwners(id).cache;
  fs.writeFileSync(f.cache,JSON.stringify([{...observed,rating:9}]));
  const updated=f.observeGoogleReviewOwners(id).cache;
  assert.throws(()=>f.undoReviewedExistingMediaItem(id,epoch,observed),/changed/);
  fs.writeFileSync(f.cache,JSON.stringify([{...updated,googleBaseUrl:'https://lh3.googleusercontent.com/newer'}]));
  const newer=f.observeGoogleReviewOwners(id).cache,before=fs.readFileSync(f.cache);
  assert.throws(()=>f.undoReviewedExistingMediaItem(id,epoch,newer),/unavailable/);
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
});

test('one-item reviewed batch preserves unrelated rows and defers collisions',t=>{
  const f=fixture(t,{manualFeeds:true}),unrelated={id:'other',url:'/api/google-photos/media/other',custom:{keep:true}};
  fs.writeFileSync(f.cache,JSON.stringify([unrelated]));
  const item={id:'new-item',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const run=items=>f.appendReviewedNewMediaItems(items,'fixture-session',f.getGoogleAuthorizationEpoch(),new Set());
  const result=run([item]);assert.equal(result.rows.length,1);assert.equal(result.rows[0].id,'new-item');
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));assert.deepEqual(saved[0],unrelated);assert.equal(saved[1].id,'new-item');
  const before=fs.readFileSync(f.cache);
  assert.deepEqual(run([{id:'other-new',type:'VIDEO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new'}}]),{rows:[],reviewIndexes:[],nonPhotos:1});
  for (const invalid of [
    {id:'other-new',type:'PHOTO',mimeType:'image/png',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}},
    {id:'other-new',type:'PHOTO',mediaFile:{baseUrl:'https://example.invalid/new',mimeType:'image/jpeg'}}
  ]) assert.throws(()=>run([invalid]),/unavailable/i);
  assert.deepEqual(run([item]),{rows:[],reviewIndexes:[0],nonPhotos:0});
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.deepEqual(fs.readdirSync(f.media),[]);assert.equal(f.calls.length,0);
});

test('one-item reviewed batch refuses a stale cache and defers existing local media',t=>{
  let cacheStats=0,f;
  f=fixture(t,{manualFeeds:true,ioEffects:{lstatSync:(perform,file)=>{
    if(file===f.cache && ++cacheStats===3) fs.writeFileSync(f.cache,JSON.stringify([{id:'other',url:'/other',note:'newer'}]));
    return perform();
  }}});
  const item={id:'new-item',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const run=()=>f.appendReviewedNewMediaItems([item],'fixture-session',f.getGoogleAuthorizationEpoch(),new Set());
  assert.throws(run,/changed|unavailable/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[{id:'other',url:'/other',note:'newer'}]);
  fs.writeFileSync(path.join(f.media,'new-item.jpg'),'existing');cacheStats=100;
  const before=fs.readFileSync(f.cache);
  assert.deepEqual(run(),{rows:[],reviewIndexes:[0],nonPhotos:0});
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(fs.readFileSync(path.join(f.media,'new-item.jpg'),'utf8'),'existing');
  assert.equal(f.calls.length,0);
});

test('reviewed new-item cache restart refuses replay after an interrupted rename',t=>{
  const {spawnSync}=require('node:child_process');
  const child=String.raw`
    const fs=require('node:fs'),path=require('node:path'),{compileFunction}=require('node:vm'),{createRequire}=require('node:module');
    const [file,cache,dir,phase]=process.argv.slice(1),nativeRequire=createRequire(file),moduleFixture={exports:{}};
    const fixtureFs={...fs,renameSync:(from,to)=>{
      if(to!==cache)throw new Error('unexpected synthetic rename');
      fs.writeSync(2,phase==='before'?'BEFORE_RENAME\n':'AFTER_RENAME\n');
      if(phase==='before')process.kill(process.pid,'SIGKILL');
      const result=fs.renameSync(from,to);
      if(phase==='after')process.kill(process.pid,'SIGKILL');
      return result;
    }};
    compileFunction(fs.readFileSync(file,'utf8'),['module','require','__dirname','process','fetch','console','setTimeout','clearTimeout'],{filename:file})(
      moduleFixture,name=>name==='fs'?fixtureFs:name==='sharp'?{concurrency(){},cache(){}}:name==='../config/env.js'?{readEnvVar:()=>'',persistEnvVars:()=>{throw new Error('unexpected synthetic credentials');}}:nativeRequire(name),
      path.dirname(file),{env:{NODE_ENV:'isolated-restart-fixture',LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache,LUMINA_MANUAL_FEEDS_DIR:dir}},
      ()=>{throw new Error('unexpected synthetic network');},console,setTimeout,clearTimeout);
    const item={id:'new-item',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    if(phase==='retry'){
      const result=moduleFixture.exports.appendReviewedNewMediaItems([item],'fixture-session',0,new Set());
      if(result.rows.length!==0||result.reviewIndexes.length!==1||result.reviewIndexes[0]!==0)throw new Error('repeat was not deferred');
      console.log('FRESH_REVIEW_REQUIRED');
    }else{moduleFixture.exports.appendReviewedNewMediaItems([item],'fixture-session',0,new Set());throw new Error('synthetic interruption did not occur');}
  `;
  for(const phase of ['before','after']){
    const f=fixture(t,{manualFeeds:true}),unrelated={id:'other',url:'/other',custom:'preserved'};
    fs.writeFileSync(f.cache,JSON.stringify([unrelated]));const before=fs.readFileSync(f.cache);
    const run=mode=>spawnSync(process.execPath,['-e',child,filename,f.cache,f.directory,mode],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']});
    const stopped=run(phase);assert.equal(stopped.error,undefined);assert.equal(stopped.signal,'SIGKILL');
    assert.match(stopped.stderr,phase==='before'?/BEFORE_RENAME/:/AFTER_RENAME/);
    if(phase==='before'){
      assert.deepEqual(fs.readFileSync(f.cache),before);
      const stages=fs.readdirSync(f.directory).filter(name=>name.startsWith('google_photos_cache.json.')&&name.endsWith('.tmp'));
      assert.equal(stages.length,1);assert.equal(fs.statSync(path.join(f.directory,stages[0])).nlink,1);
    }else{
      const published=fs.readFileSync(f.cache);assert.deepEqual(JSON.parse(published).map(row=>row.id),['other','new-item']);
      const retry=run('retry');assert.equal(retry.status,0);assert.match(retry.stdout,/FRESH_REVIEW_REQUIRED/);
      assert.deepEqual(fs.readFileSync(f.cache),published);
    }
    assert.deepEqual(fs.readdirSync(f.media),[]);assert.equal(f.calls.length,0);
  }
});

test('private Picker session cleanup is bounded to its authorization',async t=>{
  const f=fixture(t,{persistImpl:()=>{},fetchImpl:async url=>({ok:String(url).endsWith('/bad-result')?'yes':true})});
  const epoch=f.getGoogleAuthorizationEpoch();
  assert.equal(await f.deletePickerReviewSession('fixture:session',epoch),true);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0][0],'https://photospicker.googleapis.com/v1/sessions/fixture%3Asession');
  assert.equal(f.calls[0][1].method,'DELETE');assert.equal(f.calls[0][1].redirect,'error');
  assert.equal(await f.deletePickerReviewSession('bad-result',epoch),false);
  for (const id of ['','.','..','a/b','a\\b','a\n',String.fromCharCode(0),String.fromCharCode(31),String.fromCharCode(127)]) {
    assert.equal(await f.deletePickerReviewSession(id,epoch),false);
  }
  assert.equal(f.calls.length,2);
  const pending=f.deletePickerReviewSession('second-session',epoch);
  await Promise.resolve();f.saveGoogleCredentials('new-client','new-secret');
  assert.equal(await pending,false);assert.equal(f.calls.length,2);
});

test('existing Picker deletion keeps its legacy one-argument behavior',async t=>{
  const f=fixture(t,{fetchImpl:async()=>({ok:true})});
  assert.equal(await f.deletePickerSession('legacy:session',null),true);
  assert.equal(f.calls[0][0],'https://photospicker.googleapis.com/v1/sessions/legacy:session');
  assert.deepEqual(Object.keys(f.calls[0][1]).sort(),['headers','method']);
  assert.equal(await f.deletePickerSession('MOCK_session'),true);assert.equal(f.calls.length,1);
});

test('private Picker session cleanup times out if the provider ignores abort',async t=>{
  let release,signal;
  const f=fixture(t,{fetchImpl:async (_url,options)=>{signal=options.signal;return new Promise(resolve=>{release=resolve;});}});
  assert.equal(await f.deletePickerReviewSession('fixture-session',f.getGoogleAuthorizationEpoch()),false);
  assert.equal(signal.aborted,true);release({ok:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.length,1);
});

test('private local review thumbnail respects cancellation before any file read',async t=>{
  const f=fixture(t),controller=new AbortController(),before=f.io.length;controller.abort();
  await assert.rejects(f.fetchLocalReviewThumbnail('FIXTURE',{signal:controller.signal}),/Local comparison unavailable/);
  assert.equal(f.io.length,before);assert.equal(f.calls.length,0);
});

test('private Google review permits a missing cache but still sees an orphan local file',t=>{
  const f=fixture(t),media=path.join(f.media,'ORPHAN.jpg');
  fs.unlinkSync(f.cache);fs.writeFileSync(media,bytes);
  const observed=f.observeGoogleReviewOwners('ORPHAN');
  assert.equal(observed.cache,null);assert.equal(observed.media.status,'nonempty');
  assert.equal(fs.existsSync(f.cache),false);assert.equal(f.calls.length,0);
});

test('Picker review fingerprints the provider item and displayed bytes separately',async t=>{
  const sharp=require('sharp'),image=await sharp({create:{width:4,height:4,channels:3,background:'#426889'}}).jpeg().toBuffer();
  let filename='first.jpg';
  const f=fixture(t,{serviceSource:previewSource,disableDeadline:true,fetchImpl:async url=>String(url).startsWith('https://photospicker.googleapis.com/')
    ? new Response(JSON.stringify({mediaItems:[{id:'FIXTURE',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/fixture',filename}}]}))
    : new Response(image)});
  const receipts=[];
  await f.getPickerReviewPreview('fixture-session',0,{observeSelected:receipt=>receipts.push(receipt)});
  filename='second.jpg';
  await f.getPickerReviewPreview('fixture-session',0,{observeSelected:receipt=>receipts.push(receipt)});
  assert.notEqual(receipts[0].providerDigest,receipts[1].providerDigest);
  assert.equal(receipts[0].previewDigest,receipts[1].previewDigest);
  assert.equal(f.calls.length,4);
});


test('rowless reviewed source keeps or removes only its newly created cache row',t=>{
  for (const missing of [false,true]) for (const choice of ['keep','undo']) {
    const f=fixture(t,{manualFeeds:true}),id='ROWLESS',epoch=f.getGoogleAuthorizationEpoch();
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    const other={id:'OTHER',url:'/api/google-photos/media/OTHER',custom:'untouched'};
    const file=path.join(f.media,id+'.jpg');fs.writeFileSync(f.cache,JSON.stringify([other]));
    if(!missing) fs.writeFileSync(file,'old-image');
    assert.equal(f.observeGoogleReviewOwners(id).cache,null);
    assert.deepEqual(f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,missing?'absent':oldImageDigest),{id});
    const status=f.getPendingSourceReview(id);assert.equal(status.created,true);assert.equal(status.undoAvailable,true);
    assert.equal(Boolean(status.missing),missing);
    assert.deepEqual(f.resolvePendingSourceReview(id,epoch,status.revision,choice),{id,needsRefresh:true,...(choice==='keep'&&missing?{needsDownload:true}:{})});
    const rows=JSON.parse(fs.readFileSync(f.cache,'utf8'));assert.deepEqual(rows[0],other);
    assert.equal(rows.length,choice==='undo'?1:2);assert.equal(f.getPendingSourceReview(id).pending,false);
    if(!missing) assert.equal(fs.readFileSync(file,'utf8'),'old-image');else assert.equal(fs.existsSync(file),false);
    assert.equal(f.calls.length,0);
  }
});

test('rowless undo refuses later row edits while keep preserves them',t=>{
  const f=fixture(t,{manualFeeds:true}),id='ROWLESS',epoch=f.getGoogleAuthorizationEpoch();
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,'[]');fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,oldImageDigest);
  f.updateCachedMediaItemMetadata(id,{rating:9});
  const status=f.getPendingSourceReview(id),before=fs.readFileSync(f.cache);
  assert.equal(status.created,true);assert.equal(status.undoAvailable,false);
  assert.throws(()=>f.resolvePendingSourceReview(id,epoch,status.revision,'undo'));
  assert.deepEqual(fs.readFileSync(f.cache),before);
  assert.deepEqual(f.resolvePendingSourceReview(id,epoch,status.revision,'keep'),{id,needsRefresh:true});
  assert.equal(f.observeGoogleReviewOwners(id).cache.rating,9);
});

test('rowless source review refuses stale row or newly appeared image',t=>{
  const f=fixture(t,{manualFeeds:true}),id='ROWLESS',epoch=f.getGoogleAuthorizationEpoch();
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,JSON.stringify([{id,url:f.buildGooglePhotoProxyUrl(id)}]));
  const before=fs.readFileSync(f.cache);assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,'absent'));
  assert.deepEqual(fs.readFileSync(f.cache),before);
  fs.writeFileSync(f.cache,'[]');f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,'absent');
  fs.writeFileSync(path.join(f.media,id+'.jpg'),'appeared');const pending=fs.readFileSync(f.cache);
  assert.throws(()=>f.getPendingSourceReview(id));assert.deepEqual(fs.readFileSync(f.cache),pending);
});


test('rowless review handles absent cache and never exceeds the row bound',t=>{
  const f=fixture(t,{manualFeeds:true}),id='ROWLESS',epoch=f.getGoogleAuthorizationEpoch();
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.unlinkSync(f.cache);fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
  f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,oldImageDigest);
  const status=f.getPendingSourceReview(id);f.resolvePendingSourceReview(id,epoch,status.revision,'undo');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[],'undo leaves an empty cache rather than deleting a file');
  const rows=Array.from({length:40000},(_,i)=>({id:`old-${i}`,url:`/api/google-photos/media/old-${i}`}));
  fs.writeFileSync(f.cache,JSON.stringify(rows));const before=fs.readFileSync(f.cache);
  assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,oldImageDigest));
  assert.deepEqual(fs.readFileSync(f.cache),before);
});


test('reviewed selection refuses a proxy alias owned by a different cache row',t=>{
  for(const prefix of ['', 'https://other.invalid']) {
    const f=fixture(t,{manualFeeds:true}),id='ROWLESS',epoch=f.getGoogleAuthorizationEpoch();
    const other={id:'OTHER',url:prefix+'/api/google-photos/media/ROWLESS?w=64',custom:'preserve'};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    fs.writeFileSync(f.cache,JSON.stringify([other]));const before=fs.readFileSync(f.cache);
    const batch=f.appendReviewedNewMediaItems([item],'new-session',epoch,new Set());
    assert.deepEqual(batch,{rows:[],reviewIndexes:[0],nonPhotos:0});
    assert.throws(()=>f.observeGoogleReviewOwners(id));
    assert.throws(()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,null,'absent'));
    assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(f.calls.length,0);
  }
});


for (const operation of ['sync','recovery']) {
  test(`guarded legacy ${operation} defers known history before any publication`,async t=>{
    for(const mode of ['cache','alias','file','feed','protected','unavailable']) {
      const f=fixture(t,{manualFeeds:true}),id='CHOSEN';let clean=0,download=0;
      const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
      const rows=mode==='cache'?[{id,url:f.buildGooglePhotoProxyUrl(id)}]
        :mode==='alias'?[{id:'OTHER',url:'/api/google-photos/media/CHOSEN?w=64'}]:[];
      fs.writeFileSync(f.cache,JSON.stringify(rows));if(mode==='file')fs.writeFileSync(path.join(f.media,id+'.jpg'),'old-image');
      const before=fs.readFileSync(f.cache),inventory={status:'available',complete:true,googleIds:mode==='feed'?[id]:[]};
      const options={listMediaItems:async()=>({mediaItems:[item]}),withReferenceInventory:callback=>callback(inventory),
        readReviewProtectedIds:()=>mode==='unavailable'?null:new Set(mode==='protected'?[id]:[]),
        cleanMediaFiles:()=>{clean++;},downloadMediaItems:async()=>{download++;}};
      const run=operation==='sync'?f.syncGoogleAlbum('session',options):f.recoverSelectedGooglePhotosMedia('session',options);
      await assert.rejects(run,error=>mode==='unavailable'?!error.code:error.code==='GOOGLE_REVIEW_REQUIRED',mode);
      assert.deepEqual(fs.readFileSync(f.cache),before,mode);assert.equal(clean,0,mode);assert.equal(download,0,mode);
      if(mode==='file')assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),'old-image');
    }
  });
}

test('guarded quick import keeps retention and cleanup while protecting noted or locally referenced rows',async t=>{
  const f=fixture(t,{manualFeeds:true}),id='NEW';let cleaned,downloaded=0;
  const rows=Array.from({length:14},(_,index)=>({id:`OLD_${index}`,url:f.buildGooglePhotoProxyUrl(`OLD_${index}`),
    googleBaseUrl:'https://lh3.googleusercontent.com/old',addedAt:'2020-01-01T00:00:00.000Z'}));
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  const options={listMediaItems:async()=>({mediaItems:[item]}),withReferenceInventory:callback=>callback({status:'available',complete:true,googleIds:['OLD_1']}),
    readReviewProtectedIds:()=>new Set(['OLD_0']),poolPolicy:{maxPhotos:12,retentionDays:1},now:new Date('2026-12-12T00:00:00Z'),
    cleanMediaFiles:items=>{cleaned=items;},downloadMediaItems:async()=>{downloaded++;}};
  assert.equal((await f.syncGoogleAlbum('session',options)).length,1);
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));assert.deepEqual(saved.map(row=>row.id).sort(),['NEW','OLD_0','OLD_1']);
  assert.ok(cleaned.some(row=>row.id==='OLD_0'));assert.ok(cleaned.some(row=>row.id==='OLD_1'));assert.equal(downloaded,1);
});


test('guarded legacy recovery retains the review-required result through the SQLite owner',async t=>{
  const {DatabaseSync}=require('node:sqlite'),{initializeManualFeedStore}=require('./manualFeedStore.js');
  const db=new DatabaseSync(':memory:'),store=initializeManualFeedStore(db);t.after(()=>db.close());
  const f=fixture(t,{manualFeeds:true}),id='TARGET';let downloads=0;
  store.create({requestId:require('node:crypto').randomUUID(),name:'Fixture',members:[{source:'google',id}]},()=>true);
  fs.writeFileSync(f.cache,'[]');const before=fs.readFileSync(f.cache);
  await assert.rejects(f.recoverSelectedGooglePhotosMedia('session',{
    listMediaItems:async()=>({mediaItems:[{id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}}]}),
    withReferenceInventory:store.withReferenceInventory,readReviewProtectedIds:()=>new Set(),downloadMediaItems:async()=>{downloads++;}
  }),error=>error.code==='GOOGLE_REVIEW_REQUIRED');
  assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(downloads,0);assert.equal(store.list().feeds[0].memberCount,1);
});


test('a failed inventory admission never becomes a confirmed review-required result',async t=>{
  for(const operation of ['sync','recovery']) {
    const f=fixture(t,{manualFeeds:true}),id='TARGET';let downloads=0;
    fs.writeFileSync(f.cache,JSON.stringify([{id,url:f.buildGooglePhotoProxyUrl(id)}]));const before=fs.readFileSync(f.cache);
    const options={listMediaItems:async()=>({mediaItems:[{id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}}]}),
      withReferenceInventory:callback=>{callback({status:'available',complete:true,googleIds:[]});throw new Error('synthetic admission failure');},
      readReviewProtectedIds:()=>new Set(),downloadMediaItems:async()=>{downloads++;}};
    const result=operation==='sync'?f.syncGoogleAlbum('session',options):f.recoverSelectedGooglePhotosMedia('session',options);
    await assert.rejects(result,error=>error.code!=='GOOGLE_REVIEW_REQUIRED');
    assert.deepEqual(fs.readFileSync(f.cache),before);assert.equal(downloads,0);
  }
});


test('initially rowless media request cannot overwrite a pending reviewed source',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photoslibrary.googleapis.com/')) return {ok:true,json:async()=>({baseUrl:'https://lh3.googleusercontent.com/old'})};
    ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const id='ROWLESS_HELD',file=path.join(f.media,id+'.jpg');
  const request=f.fetchMediaItemBytes(id),rejected=assert.rejects(request,/source.*(changed|unavailable)/i);
  await started;
  f.associateReviewedExistingMediaItem({id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}},
    'new-session',f.getGoogleAuthorizationEpoch(),null,'absent');
  const pending=fs.readFileSync(f.cache);release();await rejected;
  assert.deepEqual(fs.readFileSync(f.cache),pending);assert.equal(fs.existsSync(file),false);
  assert.equal(f.getPendingSourceReview(id).pending,true);
});

test('initially rowless media request preserves a file that appears during fetch',async t=>{
  let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
    if(String(url).startsWith('https://photoslibrary.googleapis.com/')) return {ok:true,json:async()=>({baseUrl:'https://lh3.googleusercontent.com/old'})};
    ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
  }});
  const id='ROWLESS_FILE',file=path.join(f.media,id+'.jpg');
  const request=f.fetchMediaItemBytes(id),rejected=assert.rejects(request,/(source|media).*(changed|appeared|unavailable)/i);
  await started;fs.writeFileSync(file,'newer-file');release();await rejected;
  assert.equal(fs.readFileSync(file,'utf8'),'newer-file');assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[]);
});

test('quick import retains a cache row whose proxy alias is externally referenced',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const alias={id:'OWNER_A',url:'/api/google-photos/media/REFERENCE_B',googleBaseUrl:'https://lh3.googleusercontent.com/old',addedAt:'2026-12-10T00:00:00.000Z'};
  const other=Array.from({length:12},(_,i)=>({id:`OTHER_${i}`,googleBaseUrl:`https://lh3.googleusercontent.com/other-${i}`,addedAt:'2026-12-11T00:00:00.000Z'}));
  fs.writeFileSync(f.cache,JSON.stringify([alias,...other]));fs.writeFileSync(path.join(f.media,'OWNER_A.jpg'),'protected-image');
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,readReviewProtectedIds:()=>new Set(['REFERENCE_B']),
    poolPolicy:{maxPhotos:12,retentionDays:30},now:new Date('2026-12-12T00:00:00.000Z'),
    listMediaItems:async()=>({mediaItems:[{id:'FRESH',baseUrl:'https://lh3.googleusercontent.com/fresh',mimeType:'image/jpeg'}]}),
    downloadMediaItems:async()=>{}});
  const rows=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.ok(rows.some(row=>row.id==='OWNER_A'));assert.ok(rows.some(row=>row.id==='FRESH'));
  assert.equal(fs.readFileSync(path.join(f.media,'OWNER_A.jpg'),'utf8'),'protected-image');
});


for (const mode of ['pending source','new file']) {
  test(`rowless media no-replace admission refuses a ${mode} appearing during staging`,async t=>{
    let ready,release,checks=0;const staged=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
    const safe=custodyMove(async(root,dir,from,to,options)=>{
      ready();await held;
      return root.move(from,to,{...options,assertBeforeMutation:()=>{checks++;options.assertBeforeMutation();}});
    });
    const f=fixture(t,{manualFeeds:true,disableDeadline:true,fsSafeImpl:safe,fetchImpl:async url=>String(url).startsWith('https://photoslibrary.googleapis.com/')
      ? {ok:true,json:async()=>({baseUrl:'https://lh3.googleusercontent.com/old'})}
      : {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes}});
    const id='ROWLESS_STAGE',file=path.join(f.media,id+'.jpg');
    const request=f.fetchMediaItemBytes(id),rejected=assert.rejects(request,/(source|media).*(changed|appeared|unavailable)/i);
    await staged;
    if(mode==='pending source') f.associateReviewedExistingMediaItem({id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}},
      'new-session',f.getGoogleAuthorizationEpoch(),null,'absent');
    else fs.writeFileSync(file,'newer-file');
    release();await rejected;
    if(mode==='pending source') {assert.equal(checks,1,'the real pre-mutation assertion was reached');assert.equal(fs.existsSync(file),false);assert.equal(f.getPendingSourceReview(id).pending,true);}
    else {assert.equal(fs.readFileSync(file,'utf8'),'newer-file');assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[]);}
  });
}


for (const mode of ['rowless empty','existing row absent file']) {
  test(`manual media preserves newer bytes when an ${mode} changes during fetch`,async t=>{
    let ready,release;const started=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
    const f=fixture(t,{manualFeeds:true,disableDeadline:true,fetchImpl:async url=>{
      if(String(url).startsWith('https://photoslibrary.googleapis.com/'))return {ok:true,json:async()=>({baseUrl:'https://lh3.googleusercontent.com/old'})};
      ready();await held;return {ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes};
    }});
    const id='HELD_MEDIA',file=path.join(f.media,id+'.jpg');
    if(mode==='rowless empty')fs.writeFileSync(file,'');
    else fs.writeFileSync(f.cache,JSON.stringify([{id,googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()}]));
    const request=f.fetchMediaItemBytes(id),rejected=assert.rejects(request,/(source|media).*(changed|appeared|unavailable)/i);
    await started;fs.writeFileSync(file,'newer-image');release();await rejected;
    assert.equal(fs.readFileSync(file,'utf8'),'newer-image');
  });
}

test('quick import preserves unreferenced alias and unindexed bytes',async t=>{
  const f=fixture(t,{manualFeeds:true}),id='OWNER_A',alias='ALIAS_B';
  const rows=[{id,url:`/api/google-photos/media/${alias}`,googleBaseUrl:'https://lh3.googleusercontent.com/old',addedAt:'2026-12-10T00:00:00.000Z'},
    ...Array.from({length:12},(_,i)=>({id:`OTHER_${i}`,googleBaseUrl:`https://lh3.googleusercontent.com/other-${i}`,addedAt:'2026-12-11T00:00:00.000Z'}))];
  fs.writeFileSync(f.cache,JSON.stringify(rows));for(const name of [id,alias,'ORPHAN','OTHER_0'])fs.writeFileSync(path.join(f.media,name+'.jpg'),name);
  await f.syncGoogleAlbum('fixture-session',{withReferenceInventory:emptyReferenceInventory,readReviewProtectedIds:()=>new Set(),
    poolPolicy:{maxPhotos:12,retentionDays:30},now:new Date('2026-12-12T00:00:00.000Z'),
    listMediaItems:async()=>({mediaItems:[{id:'FRESH',baseUrl:'https://lh3.googleusercontent.com/fresh',mimeType:'image/jpeg'}]}),downloadMediaItems:async()=>{}});
  assert.ok(JSON.parse(fs.readFileSync(f.cache,'utf8')).some(row=>row.id===id));
  assert.equal(fs.readFileSync(path.join(f.media,id+'.jpg'),'utf8'),id);assert.equal(fs.readFileSync(path.join(f.media,alias+'.jpg'),'utf8'),alias);
  assert.equal(fs.existsSync(path.join(f.media,'ORPHAN.jpg')),true,'unindexed bytes remain available for recovery');
  assert.equal(fs.existsSync(path.join(f.media,'OTHER_0.jpg')),false,'indexed media removed by retention remains eligible for cleanup');
});


test('existing source change during media no-replace staging preserves newer owner',async t=>{
  let ready,release,checks=0;const staged=new Promise(resolve=>{ready=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const safe=custodyMove(async(root,dir,from,to,options)=>{
    ready();await held;return root.move(from,to,{...options,assertBeforeMutation:()=>{checks++;options.assertBeforeMutation();}});
  });
  const f=fixture(t,{manualFeeds:true,disableDeadline:true,fsSafeImpl:safe,fetchImpl:async()=>({ok:true,headers:{get:()=> 'image/jpeg'},arrayBuffer:async()=>bytes})});
  const id='EXISTING_STAGE',old={id,googleBaseUrl:'https://lh3.googleusercontent.com/old',googleBaseUrlFetchedAt:Date.now()};
  fs.writeFileSync(f.cache,JSON.stringify([old]));
  const request=f.fetchMediaItemBytes(id),rejected=assert.rejects(request,/(source|media).*(changed|unavailable)/i);
  await staged;const newer=JSON.stringify([{...old,googleBaseUrl:'https://lh3.googleusercontent.com/new'}]);fs.writeFileSync(f.cache,newer);
  release();await rejected;assert.equal(checks,1,'the pre-mutation source check ran');
  assert.equal(fs.readFileSync(f.cache,'utf8'),newer);assert.equal(fs.existsSync(path.join(f.media,id+'.jpg')),false);
});

test('cache read warning excludes malformed cache text and private read errors', t => {
  for (const mode of ['malformed', 'read-error', 'null-error', 'undefined-error']) {
    let rejectRead = false;
    const f = fixture(t, { ioEffects: { readFileSync: (perform, file) => {
      if (rejectRead && file === f.cache) throw mode === 'null-error' ? null
        : mode === 'undefined-error' ? undefined : new Error('PRIVATE_FIXTURE_READ_ERROR');
      return perform();
    } } });
    const raw = mode === 'malformed' ? '{"url": PRIVATE_FIXTURE_SIGNED_URL}' : '[]';
    fs.writeFileSync(f.cache, raw);
    rejectRead = mode !== 'malformed';
    assert.deepEqual(f.getCachedMediaItems({ readOnly: true }), []);
    assert.match(JSON.stringify(f.warnings), /Failed to read media cache JSON/);
    assert.doesNotMatch(JSON.stringify(f.warnings), /PRIVATE_FI/);
    assert.equal(fs.readFileSync(f.cache, 'utf8'), raw);
    assert.equal(f.calls.length, 0);
    assert.equal(f.io.some(([operation]) => operation === 'writeFileSync' || operation === 'renameSync'), false);
  }
});


for (const action of ['associate','keep','undo']) for (const shape of ['duplicate keys','unsafe integer']) {
  test(`reviewed source refuses lossy cache JSON before ${action} (${shape})`,t=>{
    const f=fixture(t,{manualFeeds:true}),id='MISSING',epoch=f.getGoogleAuthorizationEpoch();
    const old={id,source:'google_photos',url:f.buildGooglePhotoProxyUrl(id),googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    const item={id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    fs.writeFileSync(f.cache,JSON.stringify([old]));
    if(action!=='associate')f.associateReviewedExistingMediaItem(item,'new-session',epoch,old,'absent');
    const target=JSON.parse(fs.readFileSync(f.cache,'utf8'))[0];
    const unsafe=shape==='duplicate keys'?'"custom":{"key":1,"key":2}':'"custom":9007199254740993';
    const raw='['+JSON.stringify(target).slice(0,-1)+','+unsafe+'}]';
    fs.writeFileSync(f.cache,raw);
    const observed=JSON.parse(raw)[0];
    const run=action==='associate'?()=>f.associateReviewedExistingMediaItem(item,'new-session',epoch,observed,'absent')
      : action==='keep'?()=>f.keepReviewedExistingMediaItem(id,epoch,observed)
        :()=>f.undoReviewedExistingMediaItem(id,epoch,observed);
    assert.throws(run,/Review publication unavailable/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw,'saved cache bytes must remain unchanged');
    assert.equal(f.calls.length,0,'review guard must not contact a provider');
  });
}


for(const shape of ['duplicate keys','unsafe integer']){
  test(`reviewed batch refuses lossy cache JSON before append (${shape})`,t=>{
    const f=fixture(t,{manualFeeds:true}),epoch=f.getGoogleAuthorizationEpoch();
    const unsafe=shape==='duplicate keys'?'"custom":{"key":1,"key":2}':'"custom":9007199254740993';
    const raw='[{"id":"OLD","url":"/api/google-photos/media/OLD",'+unsafe+'}]';
    const item={id:'NEW',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
    fs.writeFileSync(f.cache,raw);
    assert.throws(()=>f.appendReviewedNewMediaItems([item],'new-session',epoch,new Set()),/Review publication unavailable/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
    assert.equal(f.calls.length,0,'review guard must not contact a provider');
  });
}
test('reviewed batch with no additions can inspect lossy cache without rewriting',t=>{
  const f=fixture(t,{manualFeeds:true}),epoch=f.getGoogleAuthorizationEpoch();
  const raw='[{"id":"OLD","url":"/api/google-photos/media/OLD","custom":{"key":1,"key":2}}]';
  const item={id:'OLD',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}};
  fs.writeFileSync(f.cache,raw);
  assert.deepEqual(f.appendReviewedNewMediaItems([item],'new-session',epoch,new Set()),{rows:[],reviewIndexes:[0],nonPhotos:0});
  assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
});


for(const shape of ['duplicate keys','unsafe integer']){
  for(const operation of ['automatic','strict']){
    test(`metadata writer refuses lossy cache (${operation}, ${shape})`,t=>{
      const f=fixture(t,{manualFeeds:true});
      const unsafe=shape==='duplicate keys'?'"custom":{"key":1,"key":2}':'"custom":9007199254740993';
      const raw='[{"id":"EDIT","rating":4},{"id":"OTHER",'+unsafe+'}]';
      fs.writeFileSync(f.cache,raw);
      const run=operation==='automatic'?()=>f.updateCachedMediaItemMetadata('EDIT',{rating:7})
        :()=>f.commitCachedMediaItemMetadata('EDIT',{rating:7});
      assert.throws(run,error=>error?.code==='GOOGLE_CACHE_UNSAFE_DOCUMENT');
      assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
    });
  }
  test(`metadata no-op permits lossy cache without rewriting (${shape})`,t=>{
    const f=fixture(t,{manualFeeds:true});
    const unsafe=shape==='duplicate keys'?'"custom":{"key":1,"key":2}':'"custom":9007199254740993';
    const raw='[{"id":"EDIT","rating":4},{"id":"OTHER",'+unsafe+'}]';
    fs.writeFileSync(f.cache,raw);
    assert.doesNotThrow(()=>f.updateCachedMediaItemMetadata('EDIT',{rating:4}));
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
  });
}


test('private Google note inspection refuses ambiguous raw cache identity fields',t=>{
  const f=fixture(t), {inspectPhotoCommentSource}=require('./photoComments.js');
  const url=require('./googlePhotosCache.js').buildGooglePhotoProxyUrl('OWNER');
  const local={url:'https://fixture.invalid/local.jpg'}, owners={collections:{Local:[local]},googlePhotos:f};
  const row='{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}';
  const variants=[
    '[{"id":"OWNER","id":"OTHER","googleBaseUrl":"https://fixture.invalid/b"},'+row+']',
    '[{"id":"OWNER","'+String.fromCharCode(92)+'u0069d":"OTHER","googleBaseUrl":"https://fixture.invalid/b"},'+row+']',
    '[{"id":"OWNER","id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]'
  ];
  fs.writeFileSync(f.cache,'['+row+']');
  assert.equal(inspectPhotoCommentSource(owners,url).status,'available','ordinary retained owner remains available');
  for(const raw of variants) {
    fs.writeFileSync(f.cache,raw);
    assert.equal(inspectPhotoCommentSource(owners,url).status,'unavailable',raw);
    assert.equal(inspectPhotoCommentSource(owners,local.url).status,'available','local notes do not need the Google cache');
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw,'inspection never repairs the cache');
  }
  assert.equal(f.calls.length,0,'inspection never contacts the provider');
});

test('private Google note refuses ambiguous first bytes even if the cache changes before recheck',t=>{
  let cachePath, observed=0;
  const safe='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]';
  const f=fixture(t,{ioEffects:{lstatSync:(perform,file)=>{
    if(file===cachePath && ++observed===3) fs.writeFileSync(cachePath,safe);
    return perform();
  }}});
  cachePath=f.cache;
  const {inspectPhotoCommentSource}=require('./photoComments.js');
  const url=require('./googlePhotosCache.js').buildGooglePhotoProxyUrl('OWNER');
  const raw='[{"id":"OTHER","id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]';
  fs.writeFileSync(cachePath,raw);
  assert.equal(inspectPhotoCommentSource({collections:{},googlePhotos:f},url).status,'unavailable');
  assert.equal(observed,2,'the first raw observation is refused before a later read');
  assert.equal(fs.readFileSync(cachePath,'utf8'),raw);
  assert.equal(f.calls.length,0);
});

test('private Google note refuses duplicate first rows even if the cache changes before recheck',t=>{
  let cachePath, observed=0;
  const safe='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]';
  const f=fixture(t,{ioEffects:{lstatSync:(perform,file)=>{
    if(file===cachePath && ++observed===3) fs.writeFileSync(cachePath,safe);
    return perform();
  }}});
  cachePath=f.cache;
  const {inspectPhotoCommentSource}=require('./photoComments.js');
  const url=require('./googlePhotosCache.js').buildGooglePhotoProxyUrl('OWNER');
  const raw='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"},'+
    '{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/b"}]';
  fs.writeFileSync(cachePath,raw);
  assert.equal(inspectPhotoCommentSource({collections:{},googlePhotos:f},url).status,'unavailable');
  assert.equal(observed,2,'the ambiguous first row inventory is refused before a later read');
  assert.equal(fs.readFileSync(cachePath,'utf8'),raw);
  assert.equal(f.calls.length,0);
});

for (const issue of ['oversized','symlink','fifo']) {
  test('private Google note refuses '+issue+' cache before any browse read',t=>{
    let cachePath;
    const f=fixture(t,{ioEffects:{readFileSync:(perform,file)=>{
      if(issue==='fifo' && file===cachePath && fs.lstatSync(file).isFIFO()) throw new Error('Blocked synthetic FIFO read');
      return perform();
    }}});
    cachePath=f.cache;
    const {inspectPhotoCommentSource}=require('./photoComments.js');
    const url=require('./googlePhotosCache.js').buildGooglePhotoProxyUrl('OWNER');
    if(issue==='oversized') fs.writeFileSync(f.cache,'[{"id":"OWNER","extra":"'+'x'.repeat(8*1024*1024)+'"}]');
    else if(issue==='symlink') {
      const target=path.join(f.directory,'synthetic-target.json');
      fs.renameSync(f.cache,target);fs.symlinkSync(target,f.cache);
    } else {
      fs.unlinkSync(f.cache);require('node:child_process').execFileSync('mkfifo',['--',f.cache]);
    }
    const before=f.io.length;
    assert.equal(inspectPhotoCommentSource({collections:{},googlePhotos:f},url).status,'unavailable');
    const reads=f.io.slice(before).filter(([operation,file])=>file===f.cache && ['readFileSync','openSync','readSync'].includes(operation));
    assert.deepEqual(reads,[],'unsafe cache is refused before opening or reading its content');
    assert.equal(f.calls.length,0);
  });
}

test('bounded Google cache observations remain strictly read-only',t=>{
  const f=fixture(t),raw='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]';
  fs.writeFileSync(f.cache,raw);
  assert.throws(()=>f.getCachedMediaItems({readOnly:false},{bounded:true}),/read-only/);
  assert.deepEqual(f.getCachedMediaItems({readOnly:true,includeUnavailable:true},{bounded:true}).map(row=>row.id),['OWNER']);
  assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
  assert.equal(f.io.filter(([operation])=>['writeFileSync','renameSync','unlinkSync'].includes(operation)).length,0);
  assert.equal(f.calls.length,0);
});

test('bounded Google cache checks only the requested row identity before deduplication',t=>{
  const f=fixture(t),raw=JSON.stringify([
    {id:'OWNER',googleBaseUrl:'https://fixture.invalid/a'},
    {id:'OTHER',googleBaseUrl:'https://fixture.invalid/b'},
    {id:'OTHER',googleBaseUrl:'https://fixture.invalid/c'}
  ]);
  fs.writeFileSync(f.cache,raw);
  assert.deepEqual(f.getCachedMediaItems({readOnly:true,includeUnavailable:true},{bounded:true,uniqueId:'OWNER'}).map(row=>row.id),['OWNER','OTHER']);
  assert.throws(()=>f.getCachedMediaItems({readOnly:true,includeUnavailable:true},{bounded:true,uniqueId:'OTHER'}),/unavailable/);
  assert.throws(()=>f.getCachedMediaItems({readOnly:true,includeUnavailable:true},{uniqueId:'OWNER'}),/bounded/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
});

test('bounded Google cache rejects a padded selected identity before reading',t=>{
  const f=fixture(t),raw=JSON.stringify([{id:'OWNER',googleBaseUrl:'https://fixture.invalid/a'},
    {id:'OWNER',googleBaseUrl:'https://fixture.invalid/b'}]);
  fs.writeFileSync(f.cache,raw);const before=f.io.length;
  assert.throws(()=>f.getCachedMediaItems({readOnly:true,includeUnavailable:true},{bounded:true,uniqueId:' OWNER '}),/identity/);
  assert.deepEqual(f.io.slice(before).filter(([operation,file])=>file===f.cache && ['readFileSync','openSync','readSync'].includes(operation)),[]);
  assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
});

test('private Google note raw-cache admission is bounded and leaves other consumers unchanged',t=>{
  const f=fixture(t), {inspectPhotoCommentSource}=require('./photoComments.js');
  const url=require('./googlePhotosCache.js').buildGooglePhotoProxyUrl('OWNER');
  const local={url:'https://fixture.invalid/local.jpg'}, owners={collections:{Local:[local]},googlePhotos:f};
  const opaque='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a","extra":{"x":1,"x":2}}]';
  fs.writeFileSync(f.cache,opaque);
  assert.equal(f.getCachedMediaItemsForIdentity().length,1,'other callers retain their existing observation');
  assert.equal(inspectPhotoCommentSource(owners,url).status,'unavailable','opaque duplicate properties fail the note-only raw check');
  assert.equal(fs.readFileSync(f.cache,'utf8'),opaque);
  const malformed=Buffer.concat([Buffer.from('[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a","extra":"'),
    Buffer.from([0xff]),Buffer.from('"}]')]);
  const oversized='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a","extra":"'+'x'.repeat(8*1024*1024)+'"}]';
  const nested='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a","extra":'+
    '['.repeat(5000)+'0'+']'.repeat(5000)+'}]';
  for(const raw of [malformed,oversized]) {
    fs.writeFileSync(f.cache,raw); const before=fs.readFileSync(f.cache);
    assert.equal(inspectPhotoCommentSource(owners,url).status,'unavailable');
    assert.equal(inspectPhotoCommentSource(owners,local.url).status,'available');
    assert.deepEqual(fs.readFileSync(f.cache),before,'refusal never rewrites the cache');
  }
  fs.writeFileSync(f.cache,nested);
  assert.ok(['available','unavailable'].includes(inspectPhotoCommentSource(owners,url).status),'deep valid input must not crash the owner');
  assert.equal(inspectPhotoCommentSource(owners,local.url).status,'available');
  assert.equal(fs.readFileSync(f.cache,'utf8'),nested);
  assert.equal(f.calls.length,0);
});

test('Google cache safety validator rejects ambiguous JSON while allowing safe nested values',t=>{
  const exposing=source.replace('module.exports = {','module.exports = { safeCurationCache,');
  assert.notEqual(exposing,source);const f=fixture(t,{serviceSource:exposing});
  const escapedDuplicate='[{"x":1,"'+String.fromCharCode(92)+'u0078":2}]';
  const cases=[
    ['[]',true],['[{"x":1,"x":2}]',false],[escapedDuplicate,false],
    ['[{"nested":[{"x":1},{"x":2}]}]',true],['[{"nested":[{"x":1,"x":2}]}]',false],
    ['[1e3]',false],['[1.0]',false],['[-0]',false],['[9007199254740993]',false],
    ['[1e+21]',true],['[0.000001]',true],['[1,]',false],['[1] [2]',false],
    ['[/*comment*/1]',false],['[{"a":}]',false],['[{"a":1,}]',false],
    ['[true,false,null,{"x":"value"}]',true],['{}',false],['1',false],['',false]
  ];
  for(const [document,expected] of cases)assert.equal(f.safeCurationCache(document),expected,document);
  assert.equal(f.calls.length,0);
});


test('metadata writer refuses invalid UTF-8 before rewriting',t=>{
  const f=fixture(t,{manualFeeds:true});
  const raw=Buffer.concat([Buffer.from('[{"id":"EDIT","rating":4},{"id":"OTHER","note":"'),
    Buffer.from([0xff]),Buffer.from('"}]')]);
  fs.writeFileSync(f.cache,raw);
  assert.throws(()=>f.updateCachedMediaItemMetadata('EDIT',{rating:7}),error=>error?.code==='GOOGLE_CACHE_UNSAFE_DOCUMENT');
  assert.deepEqual(fs.readFileSync(f.cache),raw);assert.equal(f.calls.length,0);
});


test('metadata writer retains its existing BOM refusal',t=>{
  const f=fixture(t,{manualFeeds:true});
  const raw=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from('[{"id":"EDIT","rating":4}]')]);
  fs.writeFileSync(f.cache,raw);
  assert.throws(()=>f.updateCachedMediaItemMetadata('EDIT',{rating:7}),SyntaxError);
  assert.deepEqual(fs.readFileSync(f.cache),raw);assert.equal(f.calls.length,0);
});


test('guarded Google curation refuses unsafe unrelated cache data',t=>{
  for(const unsafe of ['"custom":{"key":1,"key":2}','"custom":9007199254740993']){
    const f=fixture(t,{manualFeeds:true}),url='/api/google-photos/media/EDIT?w=2560&h=1440';
    const raw='[{"id":"EDIT","googleBaseUrl":"https://lh3.googleusercontent.com/edit","rating":4},{"id":"OTHER",'+unsafe+'}]';
    fs.writeFileSync(f.cache,raw);
    assert.throws(()=>f.observeCachedPhotoCuration(url),/Google curation cache unavailable/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
  }
});


test('strict identity projection preserves query provenance for vetoes',t=>{
  const f=fixture(t),base='https://fixture.invalid/photo';
  const rows=[
    {id:'LOST',url:base+'=w200?identity=other',baseUrl:'\u00a0'+base},
    {id:'EXPLICIT',url:base+'=w200?identity=other',baseUrl:'\u00a0'+base,googleBaseUrl:'\u00a0'+base,identityBaseVetoKey:'FORGED'},
    {id:'LEGACY',url:base+'=not-a-render-suffix'},
    {id:'TRUNCATED',url:base+'?identity=other'},
    {id:'BARE',url:base+'=not-a-render-suffix?'},
    {id:'FRAGMENT',url:base+'=not-a-render-suffix#?ignored'},
    {id:'QUERY',googleBaseUrl:base+'?identity=other'},
    {id:'BLANK',googleBaseUrl:' ',url:base+'=not-a-render-suffix'}
  ];
  const raw=JSON.stringify(rows);fs.writeFileSync(f.cache,raw);const ioBefore=f.io.length;
  const {GOOGLE_IDENTITY_BASE_VETO,sameGoogleSource}=require('../domain/googlePhotoProxy.js');
  const projected=f.getCachedMediaItemsForIdentity({includeSourceAliases:true});
  assert.equal(Object.hasOwn({...projected[6]},'identityBaseVetoKey'),false,'the derived key must not escape through a row copy');
  assert.equal(typeof GOOGLE_IDENTITY_BASE_VETO,'symbol');
  assert.deepEqual(projected.map(row=>row[GOOGLE_IDENTITY_BASE_VETO]),
    ['',base,base,'','',base,base+'?identity=other','']);
  assert.deepEqual(projected[0].identitySourceUrls,[rows[0].url,rows[0].baseUrl]);
  assert.equal(projected[0].googleBaseUrl,projected[1].googleBaseUrl,'different raw provenance can produce the same display base');
  assert.notEqual(projected[1][GOOGLE_IDENTITY_BASE_VETO],'FORGED','JSON cannot supply the private symbol');
  assert.equal(Object.getOwnPropertyDescriptor(projected[1],GOOGLE_IDENTITY_BASE_VETO).enumerable,false);
  assert.equal(Object.hasOwn(f.getCachedMediaItemsForIdentity()[1],GOOGLE_IDENTITY_BASE_VETO),false);
  const feedId='00000000-0000-4000-8000-000000000404';
  const {createManualFeedService}=require('./manualFeedService.js');
  const service=createManualFeedService({store:{readEnabled:()=>[{id:feedId,playbackEnabled:true,
    members:[{source:'google',id:'QUERY'}]}]},observeOwners:()=>({
      local:{status:'available',collections:{}},google:{status:'available',items:projected}})});
  const feedRow=service.playbackSnapshot().collections['manual:'+feedId][0];
  assert.equal(feedRow.id,'QUERY');
  assert.equal(Object.hasOwn(feedRow,GOOGLE_IDENTITY_BASE_VETO),false,'feed row copying cannot carry the private symbol');
  assert.doesNotMatch(JSON.stringify(feedRow),/identityBaseVetoKey/);
  assert.equal(sameGoogleSource(base+'?identity=other',rows[0].url),true,'same-query raw render variants still match');
  assert.equal(sameGoogleSource(base,rows[0].url),false,'the different raw query does not match');
  assert.equal(fs.readFileSync(f.cache,'utf8'),raw);assert.equal(f.calls.length,0);
  assert.equal(f.io.slice(ioBefore).filter(([method])=>['writeFileSync','renameSync','unlinkSync'].includes(method)).length,0);
});


for (const operation of ['sync','recovery']) test(`Picker rejects malformed later page before publication (${operation})`,async t=>{
  let pages=0,admissions=0,downloads=0,cleanups=0;
  const f=fixture(t,{manualFeeds:true,fetchImpl:async()=>({ok:true,json:async()=>++pages===1
    ? {mediaItems:[{id:'NEW',baseUrl:'https://lh3.googleusercontent.com/new',mimeType:'image/jpeg'}],nextPageToken:'next'}
    : {mediaItems:{invalid:'PRIVATE_PROVIDER_DETAIL'}}})});
  const before=JSON.stringify([{id:'OLD',googleBaseUrl:'https://lh3.googleusercontent.com/old',rating:8}]);
  const local=path.join(f.media,'OLD.jpg');fs.writeFileSync(f.cache,before);fs.writeFileSync(local,bytes);
  const writes=()=>f.io.filter(([method])=>['writeFileSync','renameSync','unlinkSync','linkSync','rmSync'].includes(method)).length;
  const writesBefore=writes();
  const options={withReferenceInventory:callback=>{admissions++;return emptyReferenceInventory(callback);},
    readReviewProtectedIds:()=>new Set(),cleanMediaFiles:()=>{cleanups++;},downloadMediaItems:async()=>{downloads++;}};
  let message='';
  try { await (operation==='sync' ? f.syncGoogleAlbum('fixture-session',options) : f.recoverSelectedGooglePhotosMedia('fixture-session',options)); }
  catch (error) { message=error.message; }
  assert.equal(message,'Google Picker media listing failed.');
  assert.doesNotMatch(JSON.stringify(f.errors),/PRIVATE_PROVIDER_DETAIL/);
  assert.deepEqual({pages,admissions,downloads,cleanups,writes:writes()-writesBefore,
    cacheUnchanged:fs.readFileSync(f.cache,'utf8')===before,mediaUnchanged:fs.readFileSync(local).equals(bytes)},
  {pages:2,admissions:0,downloads:0,cleanups:0,writes:0,cacheUnchanged:true,mediaUnchanged:true});
});

test('Picker listing accepts an omitted empty page before a valid page',async t=>{
  let pages=0;
  const f=fixture(t,{fetchImpl:async()=>({ok:true,json:async()=>++pages===1
    ? {nextPageToken:'next'} : {mediaItems:[{id:'SYNTHETIC'}]}})});
  const writes=()=>f.io.filter(([op])=>['writeFileSync','renameSync','unlinkSync','linkSync','rmSync'].includes(op)).length;
  const before=writes();
  assert.deepEqual(await f.listPickerMediaItems('fixture-session'),{mediaItems:[{id:'SYNTHETIC'}]});
  assert.equal(pages,2);assert.equal(writes(),before);
});


for (const [name,page] of [['null list',{mediaItems:null}],['string list',{mediaItems:'PRIVATE_PROVIDER_DETAIL'}],
  ['array page',[]],['primitive page','PRIVATE_PROVIDER_DETAIL'],['null page',null]]) {
  test(`Picker listing refuses ${name} without exposing provider detail`,async t=>{
    const f=fixture(t,{fetchImpl:async()=>({ok:true,json:async()=>page})});
    const before=f.io.filter(([op])=>['writeFileSync','renameSync','unlinkSync'].includes(op)).length;
    await assert.rejects(f.listPickerMediaItems('fixture-session'),error=>{
      assert.equal(error.message,'Google Picker media listing failed.');
      assert.doesNotMatch(error.message,/PRIVATE_PROVIDER_DETAIL/);
      return true;
    });
    assert.equal(f.calls.length,1);
    assert.equal(f.io.filter(([op])=>['writeFileSync','renameSync','unlinkSync'].includes(op)).length,before);
    assert.doesNotMatch(JSON.stringify(f.errors),/PRIVATE_PROVIDER_DETAIL/);
  });
}


test('alias-aware identity reads reject malformed UTF-8 without adding raw-document restrictions',t=>{
  const f=fixture(t), options={includeSourceAliases:true};
  const valid=JSON.stringify([{id:'OWNER',googleBaseUrl:'https://fixture.invalid/valid-\uFFFD'}]);
  fs.writeFileSync(f.cache,valid);
  assert.equal(f.getCachedMediaItemsForIdentity(options)[0].identitySourceUrls[0],
    'https://fixture.invalid/valid-\uFFFD','a genuinely encoded replacement character is valid');

  const damaged=Buffer.concat([Buffer.from('[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/'),
    Buffer.from([0xff]),Buffer.from('","private":"PRIVATE-FIXTURE"}]')]);
  fs.writeFileSync(f.cache,damaged);
  assert.match(f.getCachedMediaItemsForIdentity()[0].googleBaseUrl,/\uFFFD/,
    'the unrelated non-alias observation retains its current decoding behavior');
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  assert.deepEqual(fs.readFileSync(f.cache),damaged,'an unavailable observation never rewrites the source');
  const unrelated=Buffer.concat([Buffer.from('[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a","note":"'),
    Buffer.from([0xff]),Buffer.from('"}]')]);
  fs.writeFileSync(f.cache,unrelated);
  assert.equal(f.getCachedMediaItemsForIdentity().length,1);
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/,
    'invalid bytes in an unrelated field still make the alias observation unavailable');
  assert.deepEqual(fs.readFileSync(f.cache),unrelated);
  for(const raw of ['[{"id":"PRIVATE-FIXTURE",',JSON.stringify([{id:'OWNER',mediaFile:[]}])]){
    fs.writeFileSync(f.cache,raw);
    assert.throws(()=>f.getCachedMediaItemsForIdentity(options),error=>
      error.message==='Google photo cache unavailable.','parse and projection failures stay generic');
  }
  fs.unlinkSync(f.cache);
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),error=>
    error.message==='Google photo cache unavailable.','a missing file does not expose its path');
  fs.writeFileSync(f.cache,valid);
  assert.equal(f.getCachedMediaItemsForIdentity(options)[0].identitySourceUrls[0],
    'https://fixture.invalid/valid-\uFFFD','a repaired cache can be observed again');

  const duplicate='[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a","extra":{"x":1,"x":2}}]';
  fs.writeFileSync(f.cache,duplicate);
  assert.equal(f.getCachedMediaItemsForIdentity(options).length,1,'this path does not adopt the note-only duplicate-key rule');
  assert.throws(()=>f.getCachedMediaItemsForIdentity({...options,requireUnambiguousDocument:true}));
  const large=JSON.stringify([{id:'OWNER',googleBaseUrl:'https://fixture.invalid/a',extra:'x'.repeat(8*1024*1024)}]);
  fs.writeFileSync(f.cache,large);
  assert.equal(f.getCachedMediaItemsForIdentity(options).length,1,'this path does not adopt the note-only byte limit');
  assert.throws(()=>f.getCachedMediaItemsForIdentity({...options,requireUnambiguousDocument:true}));
  const bom=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(valid)]);
  fs.writeFileSync(f.cache,bom);
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),'an initial BOM remains rejected');
  assert.deepEqual(fs.readFileSync(f.cache),bom);
  assert.equal(f.io.filter(([operation])=>['writeFileSync','renameSync','unlinkSync'].includes(operation)).length,0);
  assert.equal(f.calls.length,0);
});


test('alias-aware identity reads reject duplicate source identity fields only',async t=>{
  const f=fixture(t),options={includeSourceAliases:true,requireDistinctIdentityKeys:true};
  const a='"https://fixture.invalid/a"',b='"https://fixture.invalid/b"';
  const cases=[
    {name:'id',first:'"A"',second:'"B"',prefix:''},
    {name:'url',first:a,second:b,prefix:'"id":"OWNER",'},
    {name:'googleBaseUrl',first:a,second:b,prefix:'"id":"OWNER",'},
    {name:'baseUrl',first:a,second:b,prefix:'"id":"OWNER",'},
    {name:'mediaFile',first:'{"baseUrl":'+a+'}',second:'{"baseUrl":'+b+'}',prefix:'"id":"OWNER",'}
  ];
  for(const {name,first,second,prefix} of cases)for(const [left,right] of [[first,second],[second,first]]) {
    await t.test(name+' in either order',()=>{
      const raw='[{'+prefix+JSON.stringify(name)+':'+left+','+JSON.stringify(name)+':'+right+'}]';
      fs.writeFileSync(f.cache,raw);
      assert.doesNotThrow(()=>f.getCachedMediaItemsForIdentity(),'non-alias reads keep their existing policy');
      assert.doesNotThrow(()=>f.getCachedMediaItemsForIdentity({includeSourceAliases:true}),
        'the default alias projection keeps its existing policy');
      assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
      assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
    });
  }
  const slash=String.fromCharCode(92);
  const ambiguous=[
    '[{"id":"OWNER","googleBaseUrl":'+a+',"googleBase'+slash+'u0055rl":'+b+'}]',
    '[{"id":"OWNER","url":'+a+',"url":'+a+'}]',
    '[{"id":null,"id":"OWNER"}]',
    '[{"id":"OWNER","googleBaseUrl":17,"googleBaseUrl":'+a+'}]',
    '[{"id":"OWNER","mediaFile":[],"mediaFile":{"baseUrl":'+a+'}}]',
    '[{"id":"OWNER","mediaFile":{"baseUrl":'+a+',"baseUrl":'+b+'}}]',
    '[{"id":"OWNER","mediaFile":{"baseUrl":'+a+',"base'+slash+'u0055rl":'+b+'}}]'
  ];
  for(const [index,raw] of ambiguous.entries())await t.test('escaped, repeated or overwritten field '+index,()=>{
    fs.writeFileSync(f.cache,raw);
    assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
  });
  await t.test('unrelated duplicates and separate rows remain accepted',()=>{
    const raw='[{"id":"A","extra":{"url":"a","url":"b","x":1,"x":2},'+
      '"items":[{"id":"inside","id":"inside-again"}]},{"id":"B"}]';
    fs.writeFileSync(f.cache,raw);
    assert.equal(f.getCachedMediaItemsForIdentity(options).length,2);
    assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
  });
  await t.test('deep opaque values remain accepted but cannot hide a later duplicate',()=>{
    const nested='['.repeat(50000)+'0'+']'.repeat(50000);
    const prefix='[{"id":"OWNER","extra":'+nested;
    fs.writeFileSync(f.cache,prefix+'}]');
    assert.equal(f.getCachedMediaItemsForIdentity(options).length,1);
    fs.writeFileSync(f.cache,prefix+',"baseUrl":'+a+',"baseUrl":'+b+'}]');
    assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  });
  await t.test('large escaped opaque values retain size behavior and cannot hide a later duplicate',()=>{
    const escaped=slash+'u0061',padding=escaped.repeat(Math.ceil((8*1024*1024)/escaped.length));
    const prefix='[{"id":"OWNER","extra":"'+padding+'"';
    fs.writeFileSync(f.cache,prefix+'}]');
    assert.equal(f.getCachedMediaItemsForIdentity(options).length,1);
    fs.writeFileSync(f.cache,prefix+',"url":'+a+',"url":'+b+'}]');
    assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  });
  await t.test('quoted values and backslash parity cannot hide a later duplicate',()=>{
    for(let count=0;count<=20;count++){
      const value='quoted'+slash.repeat(count)+'"tail';
      const raw='[{"id":"OWNER","extra":'+JSON.stringify(value)+',"url":'+a+',"url":'+b+'}]';
      fs.writeFileSync(f.cache,raw);
      assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
    }
  });
  assert.equal(f.calls.length,0);
});


test('alias-aware identity reads preserve unusual valid numbers and long unrelated keys',t=>{
  const f=fixture(t),options={includeSourceAliases:true,requireDistinctIdentityKeys:true};
  for(const number of ['1.0','-0','1e3','1e999']){
    const prefix='[{"id":"OWNER",'+JSON.stringify('unrelated-'.repeat(80))+':'+number;
    fs.writeFileSync(f.cache,prefix+'}]');
    assert.equal(f.getCachedMediaItemsForIdentity(options).length,1,number+' remains accepted');
    fs.writeFileSync(f.cache,prefix+',"url":"https://fixture.invalid/a","url":"https://fixture.invalid/b"}]');
    assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  }
  assert.equal(f.calls.length,0);
  assert.equal(f.io.filter(([op])=>['writeFileSync','renameSync','unlinkSync'].includes(op)).length,0);
});

test('alias-aware identity reads skip opaque strings and whitespace in the scanner',t=>{
  const original="const { visit, createScanner, SyntaxKind, ScanError } = require('jsonc-parser');";
  const replacement=[
    "const { visit, createScanner: makeScanner, SyntaxKind, ScanError } = require('jsonc-parser');",
    'const createScanner=(text,ignoreTrivia)=>{',
    '  const scanner=makeScanner(text,ignoreTrivia),scan=scanner.scan;',
    '  scanner.scan=()=>{',
    '    const code=text.charCodeAt(scanner.getPosition());',
    "    if(code===34||code===32||code===9||code===10||code===13)throw new Error('scanner decoded opaque content');",
    '    return scan.call(scanner);',
    '  };',
    '  return scanner;',
    '};'
  ].join('\n');
  assert.ok(source.includes(original));
  const f=fixture(t,{serviceSource:source.replace(original,replacement)});
  const options={includeSourceAliases:true,requireDistinctIdentityKeys:true};
  const value='escaped "\\\\ path '.repeat(10000);
  const prefix='[\n { "id" : "OWNER", "extra" : '+JSON.stringify(value);
  fs.writeFileSync(f.cache,prefix+' } \n]');
  assert.equal(f.getCachedMediaItemsForIdentity(options).length,1);
  fs.writeFileSync(f.cache,prefix+', "url":"a", "url":"b" } ]');
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  assert.equal(f.calls.length,0);
});

test('alias-aware identity reads fail closed when the scanner is unavailable',t=>{
  const original="const { visit, createScanner, SyntaxKind, ScanError } = require('jsonc-parser');";
  const replacement="const { visit, SyntaxKind, ScanError } = require('jsonc-parser'); const createScanner=undefined;";
  assert.ok(source.includes(original));
  const f=fixture(t,{serviceSource:source.replace(original,replacement)});
  fs.writeFileSync(f.cache,'[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]');
  assert.equal(f.getCachedMediaItemsForIdentity({includeSourceAliases:true}).length,1);
  assert.throws(()=>f.getCachedMediaItemsForIdentity({includeSourceAliases:true,requireDistinctIdentityKeys:true}),
    error=>error.message==='Google photo cache unavailable.');
  assert.equal(f.calls.length,0);
});

test('alias-aware identity reads match an independent JSON tree oracle',t=>{
  const {parseTree}=require('jsonc-parser');
  const exposed=source.replace('module.exports = {','module.exports = { hasDistinctAliasIdentityKeys,');
  assert.notEqual(exposed,source);
  const f=fixture(t,{serviceSource:exposed});
  const protectedKeys=new Set(['id','url','googleBaseUrl','baseUrl','mediaFile']);
  const distinct=raw=>{
    const errors=[],tree=parseTree(raw,errors);
    assert.deepEqual(errors,[]);
    if(tree?.type!=='array')return true;
    return tree.children.every(row=>{
      if(row.type!=='object')return true;
      const keys=new Set();
      return row.children.every(property=>{
        const [key,value]=property.children;
        if(protectedKeys.has(key.value)){
          if(keys.has(key.value))return false;
          keys.add(key.value);
        }
        if(key.value!=='mediaFile'||value.type!=='object')return true;
        let seen=false;
        return value.children.every(inner=>{
          if(inner.children[0].value!=='baseUrl')return true;
          if(seen)return false;
          seen=true;
          return true;
        });
      });
    });
  };
  let state=0x36de2711;
  const random=limit=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return Math.floor(state/0x100000000*limit);};
  const key=name=>'"'+[...name].map(char=>random(3)===0
    ?'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0'):char).join('')+'"';
  const values=['null','true','false','0','-0','1.0','1e3',JSON.stringify('text "quoted" \\ path'),
    '{"url":"nested","url":"not-direct","inner":{"baseUrl":1,"baseUrl":2}}',
    '[{"id":1,"id":2},{"mediaFile":{"baseUrl":1,"baseUrl":2}}]'];
  const media=()=>{
    const properties=[],names=['baseUrl','baseUrl','extra','other'];
    for(let count=random(5);count>0;count--)properties.push(key(names[random(names.length)])+':'+values[random(values.length)]);
    return '{'+properties.join(',')+'}';
  };
  const names=['id','url','googleBaseUrl','baseUrl','mediaFile','extra','longUnrelatedKey','metadata'];
  const nonObjects=values.filter(value=>!value.startsWith('{'));
  let accepted=0,rejected=0,objectMedia=0,otherMedia=0;
  for(let example=0;example<2000;example++){
    const rows=[];
    for(let count=1+random(4);count>0;count--){
      const properties=[];
      for(let fields=random(9);fields>0;fields--){
        const name=names[random(names.length)],encodedKey=key(name);
        let value;
        if(name==='mediaFile'){
          const object=random(2)===0;
          value=object?media():nonObjects[random(nonObjects.length)];
          object?objectMedia++:otherMedia++;
        }else value=values[random(values.length)];
        properties.push(encodedKey+':'+value);
      }
      rows.push('{'+properties.join(',')+'}');
    }
    const raw='['+rows.join(',')+']';
    JSON.parse(raw);
    const expected=distinct(raw);
    assert.equal(f.hasDistinctAliasIdentityKeys(raw),expected,'synthetic example '+example);
    expected?accepted++:rejected++;
  }
  assert.ok(accepted>0&&rejected>0,'the oracle exercises both outcomes');
  assert.ok(objectMedia>0&&otherMedia>0,'the corpus contains object and non-object mediaFile values');
  assert.equal(f.calls.length,0);
});

test('alias-aware identity reads fail closed when scanner enums are unavailable',t=>{
  const original="const { visit, createScanner, SyntaxKind, ScanError } = require('jsonc-parser');";
  assert.ok(source.includes(original));
  for(const name of ['SyntaxKind','ScanError']){
    const names=['visit','createScanner','SyntaxKind','ScanError'].filter(item=>item!==name);
    const replacement=`const { ${names.join(', ')} } = require('jsonc-parser'); const ${name}=undefined;`;
    const f=fixture(t,{serviceSource:source.replace(original,replacement)});
    fs.writeFileSync(f.cache,'[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/a"}]');
    assert.equal(f.getCachedMediaItemsForIdentity({includeSourceAliases:true}).length,1);
    assert.throws(()=>f.getCachedMediaItemsForIdentity({includeSourceAliases:true,requireDistinctIdentityKeys:true}),
      error=>error.message==='Google photo cache unavailable.',name+' fails closed');
    assert.equal(f.calls.length,0);
  }
});

test('alias-aware identity reads reject premature or erroneous scanner EOF',async t=>{
  const original="const { visit, createScanner, SyntaxKind, ScanError } = require('jsonc-parser');";
  const prefix="const { visit, createScanner: makeScanner, SyntaxKind, ScanError } = require('jsonc-parser');";
  const failures=[
    'const createScanner=(text,skip)=>{const scanner=makeScanner(text,skip);scanner.scan=()=>SyntaxKind.EOF;return scanner;};',
    'const createScanner=(text,skip)=>{const scanner=makeScanner(text,skip),scan=scanner.scan;'+
      'scanner.scan=()=>{const token=scan.call(scanner);if(token===SyntaxKind.EOF)scanner.getTokenError=()=>1;return token;};return scanner;};'
  ];
  assert.ok(source.includes(original));
  for(const [index,failure] of failures.entries())await t.test(index===0?'premature EOF':'error at EOF',child=>{
    const f=fixture(child,{serviceSource:source.replace(original,prefix+'\n'+failure)});
    for(const raw of ['[{"id":"OWNER"}]','[{"id":"OWNER","id":"OTHER"}]']){
      fs.writeFileSync(f.cache,raw);
      assert.equal(f.getCachedMediaItemsForIdentity({includeSourceAliases:true}).length,1);
      assert.throws(()=>f.getCachedMediaItemsForIdentity({includeSourceAliases:true,requireDistinctIdentityKeys:true}),
        error=>error.message==='Google photo cache unavailable.');
      assert.equal(fs.readFileSync(f.cache,'utf8'),raw);
    }
    assert.equal(f.calls.length,0);
  });
});

test('alias-aware identity reads accept opaque quote parity and fully escaped unique keys',t=>{
  const f=fixture(t),options={includeSourceAliases:true,requireDistinctIdentityKeys:true};
  for(let count=0;count<=20;count++)for(const suffix of ['', '"quoted']){
    const value='tail'+'\\'.repeat(count)+suffix;
    const prefix='[{"id":"OWNER","extra":'+JSON.stringify(value)+',"url":"https://fixture.invalid/a"';
    fs.writeFileSync(f.cache,prefix+'}]');
    assert.equal(f.getCachedMediaItemsForIdentity(options).length,1);
    fs.writeFileSync(f.cache,prefix+',"url":"https://fixture.invalid/b"}]');
    assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  }
  const escaped=[...'googleBaseUrl'].map(char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0')).join('');
  assert.equal(escaped.length,6*'googleBaseUrl'.length);
  const prefix='[{"id":"OWNER","'+escaped+'":"https://fixture.invalid/a"';
  fs.writeFileSync(f.cache,prefix+'}]');
  assert.equal(f.getCachedMediaItemsForIdentity(options).length,1);
  fs.writeFileSync(f.cache,prefix+',"googleBaseUrl":"https://fixture.invalid/b"}]');
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),/Google photo cache unavailable/);
  assert.equal(f.calls.length,0);
});

test('alias-aware identity reads ignore nested duplicate fields in non-object mediaFile values',t=>{
  const exposed=source.replace('module.exports = {','module.exports = { hasDistinctAliasIdentityKeys,');
  assert.notEqual(exposed,source);
  const f=fixture(t,{serviceSource:exposed});
  for(const value of ['null','true','7','"media"','[{"baseUrl":"a","baseUrl":"b"}]']){
    const raw='[{"id":"OWNER","mediaFile":'+value+'}]';
    JSON.parse(raw);
    assert.equal(f.hasDistinctAliasIdentityKeys(raw),true);
    assert.equal(f.hasDistinctAliasIdentityKeys(raw.slice(0,-2)+',"mediaFile":null}]'),false);
  }
  assert.equal(f.calls.length,0);
});

test('alias-aware identity admission rejects malformed UTF-8 with the distinct-key flag',t=>{
  const f=fixture(t),options={includeSourceAliases:true,requireDistinctIdentityKeys:true};
  const raw=Buffer.concat([Buffer.from('[{"id":"OWNER","googleBaseUrl":"https://fixture.invalid/'),
    Buffer.from([0xff]),Buffer.from('"}]')]);
  fs.writeFileSync(f.cache,raw);
  assert.throws(()=>f.getCachedMediaItemsForIdentity(options),error=>error.message==='Google photo cache unavailable.');
  assert.deepEqual(fs.readFileSync(f.cache),raw);
  assert.equal(f.calls.length,0);
});
