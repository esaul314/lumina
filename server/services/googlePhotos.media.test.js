// Actual service/route I/O in disposable directories; never private config/providers.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {compileFunction}=require('node:vm'),{createRequire}=require('node:module');
const filename=path.join(__dirname,'googlePhotos.js');
const source=fs.readFileSync(filename,'utf8');
const bytes=Buffer.from('Fixture media bytes');
function fixture(t,{serviceSource=source,tokensState={accessToken:'fixture-access',expiry:Number.MAX_SAFE_INTEGER},onOpen=()=>{},disableDeadline=false,deadlineMs=40,ioEffects={},fetchImpl=async()=>({ok:true,arrayBuffer:async()=>bytes,headers:{get:()=> 'image/jpeg'}})}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-media-containment-'));
  const media=path.join(directory,'google_photos_media'),cache=path.join(directory,'google_photos_cache.json');
  fs.mkdirSync(media);fs.writeFileSync(cache,'[]');
  const calls=[],io=[],warnings=[],descriptors=new Map(),timers=new Set();
  const schedule=(fn,delay)=>{
    const timer=setTimeout(()=>{timers.delete(timer);fn();},delay===15000?(disableDeadline?10000:deadlineMs):delay);
    timers.add(timer);return timer;
  };
  const cancel=timer=>{clearTimeout(timer);timers.delete(timer);};
  const inside=value=>{
    const resolved=typeof value==='number'?descriptors.get(value):path.resolve(value);
    assert.ok(resolved && (resolved===directory||resolved.startsWith(directory+path.sep)),'Fixture I/O escaped disposable root');
    return resolved;
  };
  const fixtureFs={...fs};
  for(const method of ['existsSync','lstatSync','readFileSync','writeFileSync','mkdirSync','unlinkSync','readdirSync','openSync','renameSync','rmSync']){
    fixtureFs[method]=(...args)=>{
      const file=inside(args[0]);if(method==='renameSync')inside(args[1]);io.push([method,file]);
      if(method==='openSync')onOpen(file,args[1]);
      const result=(ioEffects[method]??(perform=>perform()))(()=>fs[method](...args),...args);
      if(method==='openSync')descriptors.set(result,file);
      return result;
    };
  }
  fixtureFs.fstatSync=fd=>{inside(fd);return fs.fstatSync(fd);};
  fixtureFs.ftruncateSync=(fd,length)=>{inside(fd);return fs.ftruncateSync(fd,length);};
  fixtureFs.closeSync=fd=>{inside(fd);try{return fs.closeSync(fd);}finally{descriptors.delete(fd);}};
  const moduleFixture={exports:{}},nativeRequire=createRequire(filename);
  compileFunction(serviceSource+'\n;tokens='+JSON.stringify(tokensState)+';',
    ['module','require','__dirname','process','fetch','console','setTimeout','clearTimeout'],{filename})(
    moduleFixture,name=>name==='fs'?fixtureFs:name==='../config/env.js'
      ?{readEnvVar:()=>'',persistEnvVars:()=>assert.fail('Unexpected credential write')}:nativeRequire(name),
    __dirname,{env:{NODE_ENV:'isolated-media-fixture',LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache}},
    (...args)=>{calls.push(args);return fetchImpl(...args);},
    {log(){},warn:(...args)=>warnings.push(args),error(){}},schedule,cancel);
  t.after(()=>{
    try{assert.equal(timers.size,0,'Content timers released');assert.equal(descriptors.size,0,'Owned descriptors released');}
    finally{timers.forEach(clearTimeout);descriptors.forEach((_file,fd)=>fs.closeSync(fd));fs.rmSync(directory,{recursive:true,force:true});}
  });
  return {...moduleFixture.exports,directory,media,cache,calls,io,warnings,descriptors,timers};
}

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

async function proxyServer(t,f){
  const routesFile=path.resolve(__dirname,'../routes.js'),nativeRequire=createRequire(routesFile),moduleFixture={exports:{}};
  compileFunction(fs.readFileSync(routesFile,'utf8'),['module','require'],{filename:routesFile})(
    moduleFixture,name=>name==='./services/googlePhotos.js'?f:name==='./services/weather.js'?{}:nativeRequire(name));
  const app=require('express')();
  moduleFixture.exports({app,state:{},collections:{},getWeatherData:()=>null,setWeatherData(){}});
  const server=http.createServer(app);
  t.after(async()=>{const stopped=new Promise(resolve=>server.close(resolve));server.closeAllConnections();await stopped;});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return (id,query='')=>new Promise((resolve,reject)=>{
    const request=http.get({hostname:'127.0.0.1',port:server.address().port,path:'/api/google-photos/media/'+encodeURIComponent(id)+query},response=>{
      const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks)}));
    });request.once('error',reject);
  });
}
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
    assert.equal(response.status,502);
    assert.deepEqual(JSON.parse(response.body),{error:'Failed to proxy Google Photos media item.'});
  }
  const valid=await request('valid');assert.equal(valid.status,200);assert.deepEqual(valid.body,bytes);
  assert.equal(valid.headers['cache-control'],'private, max-age=300');
  assert.equal(f.calls.length,0);assert.equal(fs.readFileSync(outside,'utf8'),'HTTP outside sentinel');
});

test('failed media responses are not cached and successful media remains private-cacheable',async t=>{
  let fail=true;
  const request=await proxyServer(t,{fetchMediaItemBytes:async()=>{
    if(fail)throw new Error('synthetic provider failure');
    return {buffer:bytes,contentType:'image/jpeg'};
  }});
  const failed=await request('fixture');
  assert.equal(failed.status,502);assert.equal(failed.headers['cache-control'],'no-store');
  fail=false;
  const recovered=await request('fixture');
  assert.equal(recovered.status,200);assert.equal(recovered.headers['cache-control'],'private, max-age=300');
  assert.deepEqual(recovered.body,bytes);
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
  const before=fs.readFileSync(f.cache,'utf8');
  assert.throws(()=>f.commitCachedMediaItemMetadata('OTHER',{loved:true}),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  fs.writeFileSync(f.cache,'{bad');
  assert.throws(()=>f.commitCachedMediaItemMetadata('EDIT',{loved:true}));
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
