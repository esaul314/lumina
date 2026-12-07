// Actual service/route I/O in disposable directories; never private config/providers.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {compileFunction}=require('node:vm'),{createRequire}=require('node:module');
const filename=path.join(__dirname,'googlePhotos.js');
const source=fs.readFileSync(filename,'utf8');
const bytes=Buffer.from('Fixture media bytes');
function fixture(t,{manualFeeds=false,nodeEnv='isolated-media-fixture',serviceSource=source,tokensState={accessToken:'fixture-access',expiry:Number.MAX_SAFE_INTEGER},onOpen=()=>{},disableDeadline=false,deadlineMs=40,ioEffects={},fetchImpl=async()=>({ok:true,arrayBuffer:async()=>bytes,headers:{get:()=> 'image/jpeg'}})}={}){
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
  for(const method of ['existsSync','lstatSync','readFileSync','writeFileSync','mkdirSync','unlinkSync','readdirSync','openSync','renameSync','linkSync','rmSync']){
    fixtureFs[method]=(...args)=>{
      const file=inside(args[0]);if(method==='renameSync'||method==='linkSync')inside(args[1]);io.push([method,file]);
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
    __dirname,{env:{NODE_ENV:nodeEnv,LUMINA_GOOGLE_PHOTOS_CACHE_PATH:cache,...(manualFeeds?{LUMINA_MANUAL_FEEDS_DIR:directory}:{})}},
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

async function proxyServer(t,f,{routeSource}={}){
  const routesFile=path.resolve(__dirname,'../routes.js'),nativeRequire=createRequire(routesFile),moduleFixture={exports:{}};
  compileFunction(routeSource??fs.readFileSync(routesFile,'utf8'),['module','require'],{filename:routesFile})(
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
  const before=fs.readFileSync(f.cache,'utf8');
  assert.throws(()=>f.commitCachedMediaItemMetadata('OTHER',{loved:true}),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  fs.writeFileSync(f.cache,'{bad');
  assert.throws(()=>f.commitCachedMediaItemMetadata('EDIT',{loved:true}));
  assert.equal(fs.readFileSync(f.cache,'utf8'),'{bad');
});

test('manual-feed metadata updates preserve unrelated ambiguous and unavailable rows',t=>{
  const f=fixture(t,{manualFeeds:true});
  const rows=[{id:'EDIT',rating:4,legacy:'keep'},{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'UNAVAILABLE',rating:2}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  assert.equal(f.updateCachedMediaItemMetadata('EDIT',{rating:7}).rating,7);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cache,'utf8')),[{...rows[0],rating:7},...rows.slice(1)]);
  const before=fs.readFileSync(f.cache,'utf8');
  assert.throws(()=>f.updateCachedMediaItemMetadata('DUP',{rating:5}),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
  assert.equal(f.updateCachedMediaItemMetadata('MISSING',{rating:5}),null);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);
});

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

test('manual-feed real refresh repairs a unique source without collapsing other identities',async t=>{
  const exposing=source.replace('module.exports = {','module.exports = { refreshCachedMediaItem,');
  assert.notEqual(exposing,source);
  const f=fixture(t,{manualFeeds:true,serviceSource:exposing,fetchImpl:async()=>({
    ok:true,json:async()=>({mediaItems:[{id:'REPAIR',baseUrl:'https://lh3.googleusercontent.com/repaired',mimeType:'image/jpeg'}]})
  })});
  const rows=[{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'REPAIR',rating:4,loved:true,isBroken:true,custom:'keep',googlePickerSessionId:'fixture-session'}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  await assert.rejects(f.refreshCachedMediaItem('DUP'),/ambiguous/);
  assert.equal(f.calls.length,0);
  const repaired=await f.refreshCachedMediaItem('REPAIR');
  assert.equal(repaired.rating,4);assert.equal(repaired.loved,true);
  const saved=JSON.parse(fs.readFileSync(f.cache,'utf8'));
  assert.deepEqual(saved.slice(0,2),rows.slice(0,2));assert.equal(saved[2].rating,4);assert.equal(saved[2].loved,true);
  assert.equal(saved[2].isBroken,true);assert.equal(saved[2].custom,'keep');assert.equal(f.calls.length,1);
});

test('manual-feed Picker sync preserves ambiguous rows while repairing a unique photo',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const rows=[{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'REPAIR',rating:4,loved:true,custom:'keep'},
    {id:'UNAVAILABLE',rating:2},{malformed:'retain'}];
  fs.writeFileSync(f.cache,JSON.stringify(rows));
  let cleaned=0,downloaded;
  await f.syncGoogleAlbum('fixture-session',{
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
  await assert.rejects(f.syncGoogleAlbum('fixture-session',{
    listMediaItems:async()=>({mediaItems:[{id:'DUP',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
    cleanMediaFiles:()=>{effects++;},downloadMediaItems:async()=>{effects++;}
  }),/ambiguous/);
  assert.equal(fs.readFileSync(f.cache,'utf8'),before);assert.equal(effects,0);
});

test('manual-feed sync applies retention to ordinary photos and retains unresolved evidence',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const ordinary=Array.from({length:14},(_,i)=>({id:'PHOTO_'+i,googleBaseUrl:'https://lh3.googleusercontent.com/'+i}));
  const anomalies=[{id:'DUP',rating:8},{id:'DUP',rating:9},{id:'UNAVAILABLE',rating:4}];
  fs.writeFileSync(f.cache,JSON.stringify([...ordinary,...anomalies]));
  let cleaned=0,downloaded;
  await f.syncGoogleAlbum('fixture-session',{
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
  await f.syncGoogleAlbum('fixture-session',{
    now:new Date('2026-12-04T00:00:00Z'),poolPolicy:{maxPhotos:12},
    listMediaItems:async()=>({mediaItems:[]}),
    cleanMediaFiles:()=>{cleaned++;},downloadMediaItems:async()=>{}
  });
  assert.equal(cleaned,1,'cleanup resumes after the underlying anomalies are repaired');
});

test('manual-feed sync refuses a padded-ID collision and preserves corrupt cache bytes',async t=>{
  const f=fixture(t,{manualFeeds:true});
  const before=JSON.stringify([{id:' DUP ',rating:8}]);fs.writeFileSync(f.cache,before);
  const options={listMediaItems:async()=>({mediaItems:[{id:'DUP',baseUrl:'https://lh3.googleusercontent.com/new'}]}),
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
  await f.downloadSyncMediaItems([{id:'race',googleBaseUrl:'https://lh3.googleusercontent.com/race'},
    {id:'empty',googleBaseUrl:'https://lh3.googleusercontent.com/empty'}],new Set(),{preserveExisting:true});
  assert.equal(fs.readFileSync(path.join(f.media,'race.jpg'),'utf8'),'other-writer-bytes');
  assert.equal(fs.statSync(path.join(f.media,'empty.jpg')).size,0);assert.equal(f.calls.length,1);
  assert.equal(fs.readdirSync(f.media).some(name=>name.startsWith('.lumina-media-')),false);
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
  const items=[{id:'DUP',url:'old-a',loved:true},{id:'DUP',url:'old-b',loved:false},{id:'UNIQUE',url:'old-c'}];
  fs.writeFileSync(f.cache,JSON.stringify(items));
  const before=fs.readFileSync(f.cache,'utf8'),ioBefore=f.io.length;
  const rows=f.getCachedMediaItemsForIdentity();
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

test('quiescent synthetic backup restores manual membership, Google metadata and local bytes together',async t=>{
  const {DatabaseSync,backup}=require('node:sqlite'),{randomUUID}=require('node:crypto');
  const {initializeManualFeedStore}=require('./manualFeedStore.js');
  const {createManualFeedService}=require('./manualFeedService.js');
  const source=fixture(t),restored=fixture(t);
  const rows=[
    {id:'fixture_first',googleBaseUrl:'https://lh3.googleusercontent.com/fixture-first',rating:7,loved:true,cropPercent:35,mimeType:'image/jpeg'},
    {id:'fixture_second',googleBaseUrl:'https://lh3.googleusercontent.com/fixture-second',rating:4,loved:false,mimeType:'image/jpeg'}
  ];
  const originals=[Buffer.from('synthetic first bytes'),Buffer.from('synthetic second bytes')];
  fs.writeFileSync(source.cache,JSON.stringify(rows));
  rows.forEach((row,index)=>fs.writeFileSync(path.join(source.media,row.id+'.jpg'),originals[index]));
  const live=new DatabaseSync(path.join(source.directory,'feeds.sqlite'));
  let recovered;
  try{
    live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    const store=initializeManualFeedStore(live);
    const owner=createManualFeedService({store,observeOwners:()=>({
      local:{status:'available',collections:{}},google:{status:'available',items:source.getCachedMediaItemsForIdentity()}
    })});
    const input={requestId:randomUUID(),name:'Recovery fixture',members:rows.map(({id})=>({source:'google',id}))};
    const created=owner.create({...input,expected:owner.preview(input).revision});
    owner.setPlaybackControl(created.id,true,owner.readPlaybackControl(created.id).revision);
    const snapshot=path.join(source.directory,'snapshot');fs.mkdirSync(snapshot,{mode:0o700});
    const savedDb=path.join(snapshot,'feeds.sqlite');fs.closeSync(fs.openSync(savedDb,'wx',0o600));
    // No fixture writer runs while this metadata/media/SQLite snapshot is captured.
    fs.copyFileSync(source.cache,path.join(snapshot,'google_photos_cache.json'));
    rows.forEach(row=>fs.copyFileSync(path.join(source.media,row.id+'.jpg'),path.join(snapshot,row.id+'.jpg')));
    await backup(live,savedDb);
    rows[0].rating=2;fs.writeFileSync(source.cache,JSON.stringify(rows));
    fs.writeFileSync(path.join(source.media,rows[0].id+'.jpg'),'later original bytes');
    const next={requestId:randomUUID(),name:'Later feed',members:[{source:'google',id:rows[1].id}]};
    const later=owner.create({...next,expected:owner.preview(next).revision});

    fs.copyFileSync(path.join(snapshot,'google_photos_cache.json'),restored.cache);
    rows.forEach(row=>fs.copyFileSync(path.join(snapshot,row.id+'.jpg'),path.join(restored.media,row.id+'.jpg')));
    const restoredDb=path.join(restored.directory,'feeds.sqlite');fs.copyFileSync(savedDb,restoredDb);
    recovered=new DatabaseSync(restoredDb);
    const restoreStore=initializeManualFeedStore(recovered);
    const restoreOwner=createManualFeedService({store:restoreStore,observeOwners:()=>({
      local:{status:'available',collections:{}},google:{status:'available',items:restored.getCachedMediaItemsForIdentity()}
    })});
    assert.equal(recovered.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(restoreStore.read(later.id),null);
    assert.equal(store.read(later.id).name,'Later feed');
    const projection=restoreOwner.playbackSnapshot([created.id]);
    const photos=projection.collections['manual:'+created.id];
    assert.equal(projection.availability['manual:'+created.id],'resolved');
    assert.deepEqual(photos.map(row=>row.id),['fixture_first','fixture_second']);
    assert.deepEqual(photos.map(row=>row.rating),[7,4]);
    assert.equal(photos[0].loved,true);assert.equal(photos[0].cropPercent,35);
    assert.deepEqual((await restored.fetchMediaItemBytes(rows[0].id)).buffer,originals[0]);
    assert.deepEqual((await restored.fetchMediaItemBytes(rows[1].id)).buffer,originals[1]);
    assert.equal(restored.calls.length,0);assert.equal(source.calls.length,0);
    assert.equal(JSON.parse(fs.readFileSync(source.cache,'utf8'))[0].rating,2);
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
