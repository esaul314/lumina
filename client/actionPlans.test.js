import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileStatePatch } from './src/state/actionPlans.js';

test('reconciles an independent setting without replacing a newer photo', () => {
  const current={alignTimeOfDay:false,alignWeather:false,activePhoto:{url:'b'},
    config:{alignTimeOfDay:false,alignWeather:false,theme:'newer'}};
  const confirmed={alignTimeOfDay:true,alignWeather:true,activePhoto:{url:'a'}};
  assert.deepEqual(reconcileStatePatch(current,confirmed,{alignWeather:true}),
    {...current,alignWeather:true,config:{...current.config,alignWeather:true}});
  assert.equal(current.alignWeather,false);
});

test('merges only requested widgets and leaves other settings untouched', () => {
  const current={theme:'newer',widgets:{clock:true,weather:false},
    config:{theme:'newer',widgets:{clock:true,weather:false}}};
  const confirmed={theme:'old',widgets:{clock:false,weather:true}};
  assert.deepEqual(reconcileStatePatch(current,confirmed,{widgets:{weather:true}}),
    {...current,widgets:{clock:true,weather:true},config:{...current.config,widgets:{clock:true,weather:true}}});
  assert.deepEqual(reconcileStatePatch(current,{widgets:{}},{widgets:{weather:true}}),current);
});

test('applies a manual location as one setting, never mixed coordinates', () => {
  const current={manualLocation:{lat:3,lon:2,city:'A'},theme:'newer',
    config:{manualLocation:{lat:3,lon:2,city:'A'},theme:'newer'}};
  const confirmed={manualLocation:{lat:4,lon:5,city:'B'},theme:'old'};
  assert.deepEqual(reconcileStatePatch(current,confirmed,{manualLocation:confirmed.manualLocation}),
    {...current,manualLocation:confirmed.manualLocation,config:{...current.config,manualLocation:confirmed.manualLocation}});
  assert.deepEqual(reconcileStatePatch(current,{}, {manualLocation:confirmed.manualLocation}),current);
});

test('keeps existing last-receipt behavior for the same requested setting', () => {
  const first=reconcileStatePatch({slideshowInterval:120000},{slideshowInterval:60000},{slideshowInterval:60000});
  const second=reconcileStatePatch(first,{slideshowInterval:300000},{slideshowInterval:300000});
  assert.equal(second.slideshowInterval,300000);
});

test('treats equal manual location values as the same observation', () => {
  const current={manualLocation:{lat:4,lon:5,city:'B'},
    config:{manualLocation:{lat:4,lon:5,city:'B'}}};
  const confirmed={manualLocation:{lat:4,lon:5,city:'B'}};
  assert.strictEqual(reconcileStatePatch(current,confirmed,{manualLocation:confirmed.manualLocation}),current);
  assert.notStrictEqual(reconcileStatePatch(current,{manualLocation:{lat:6,lon:5,city:'B'}},
    {manualLocation:confirmed.manualLocation}),current);
});

test('reconciles screen intent and its runtime mirror without replacing unrelated observations', () => {
  const current={screensaverActive:false,activePhoto:{url:'new'},runtime:{
    screensaverActive:false,manualOverride:false,browserRunning:false,weather:'new'}};
  const confirmed={screensaverActive:true,activePhoto:{url:'old'},runtime:{
    screensaverActive:true,manualOverride:true,browserRunning:true,weather:'old'}};
  const result=reconcileStatePatch(current,confirmed,{screensaverActive:true});
  assert.deepEqual(result,{...current,screensaverActive:true,
    runtime:{...current.runtime,screensaverActive:true}});
  assert.equal(current.runtime.screensaverActive,false);
  assert.deepEqual(reconcileStatePatch({runtime:{}},confirmed,{screensaverActive:true}),
    {screensaverActive:true,runtime:{}});
});


test('a setting receipt must contain every requested field and widget', async () => {
  const { hasRequestedStateFields } = await import('./src/state/actionPlans.js');
  assert.equal(hasRequestedStateFields({theme:'Zen',widgets:{clock:true}}, {theme:'Zen',widgets:{clock:true}}),true);
  assert.equal(hasRequestedStateFields({theme:'Zen',widgets:{}}, {widgets:{clock:true}}),false);
  assert.equal(hasRequestedStateFields({widgets:{clock:true}}, {theme:'Zen'}),false);
  assert.equal(hasRequestedStateFields(null, {theme:'Zen'}),false);
});

test('photo edit receipt rejects unusable acknowledgements without replay', async t => {
  const {patchPhoto}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window, oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;});
  globalThis.window={location:{port:'5000',protocol:'http:',hostname:'localhost',origin:'http://localhost:5000'}};
  const body={url:'synthetic:photo',rating:7,expectedSelection:{revision:'fixture',side:'primary'}};
  let calls=0;
  const respond = (value,contentType='application/json') => async () => {
    calls++;
    return {ok:true,status:200,headers:{get:()=>contentType},json:async()=>{
      if (value instanceof Error) throw value;
      return value;
    }};
  };
  for (const reply of [
    new Error('response body interrupted'), {},
    {success:true,photo:{url:body.url}},
    {success:true,photo:{url:'synthetic:other',rating:7}},
    {success:true,photo:{url:body.url,rating:8}},
    {photo:{url:body.url,rating:7}}
  ]) {
    globalThis.fetch=respond(reply); await assert.rejects(patchPhoto(body));
  }
  globalThis.fetch=respond({success:true,photo:{url:body.url,rating:7}},'text/html');
  await assert.rejects(patchPhoto(body));
  const controller=new AbortController();
  globalThis.fetch=async()=>{calls++;return {ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>{
    controller.abort(); return {success:true,photo:{url:body.url,rating:7}};
  }};};
  await assert.rejects(patchPhoto(body,{signal:controller.signal}));
  assert.equal(calls,8,'each explicit attempt makes one request');
});

test('photo edit receipt accepts the current server acknowledgement for each control', async t => {
  const {patchPhoto}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window, oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;});
  globalThis.window={location:{port:'5000',protocol:'http:',hostname:'localhost',origin:'http://localhost:5000'}};
  const edits=[
    [{rating:null},{rating:null}], [{rating:1},{rating:1}], [{rating:'7'},{rating:7}],
    [{rating:NaN},{rating:null}], [{rating:Infinity},{rating:null}],
    [{rating:{toJSON:()=>7}},{rating:7}],
    [{loved:false},{loved:false}], [{loved:1},{loved:true}], [{preventPairing:0},{preventPairing:false}],
    [{cropPercent:'49'},{cropPercent:49}], [{cropPositionY:0},{cropPositionY:0}],
    [{rating:7,isBroken:false},{rating:7}], [{isBroken:true},{isBroken:true}]
  ];
  for (const [edit,expected] of edits) {
    globalThis.fetch=async()=>({ok:true,status:200,headers:{get:()=> 'application/json'},
      json:async()=>({success:true,photo:{url:'synthetic:photo',...expected}})});
    const response=await patchPhoto({url:'synthetic:photo',...edit,preserveActive:true});
    assert.deepEqual(response.photo,{url:'synthetic:photo',...expected});
  }
});


test('photo edit receipt checks the submitted payload rather than a later mutation', async t => {
  const {patchPhoto}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window,oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;});
  globalThis.window={location:{port:'5000',protocol:'http:',hostname:'localhost',origin:'http://localhost:5000'}};
  const edit={url:'synthetic:photo',rating:7};
  globalThis.fetch=async (_url,options)=>{
    const submitted=JSON.parse(options.body);edit.rating=8;
    return {ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>({success:true,photo:submitted})};
  };
  assert.deepEqual((await patchPhoto(edit)).photo,{url:'synthetic:photo',rating:7});
});

test('setting overlap distinguishes independent fields and individual widgets', async () => {
  const {statePatchesOverlap}=await import('./src/state/actionPlans.js');
  assert.equal(statePatchesOverlap({theme:'a'},{theme:'b'}),true);
  assert.equal(statePatchesOverlap({theme:'a'},{slideshowInterval:60000}),false);
  assert.equal(statePatchesOverlap({widgets:{clock:true}},{widgets:{weather:false}}),false);
  assert.equal(statePatchesOverlap({widgets:{clock:true}},{widgets:{clock:false}}),true);
  assert.equal(statePatchesOverlap({widgets:null},{widgets:{clock:true}}),true);
  assert.equal(statePatchesOverlap({manualLocation:{lat:1}},{manualLocation:{lon:2}}),true);
});

test('overlapping setting observations retain uncertainty and supersede only earlier overlapping work', async () => {
  const {beginStatePatchObservation,finishStatePatchObservation,hasNewerStatePatchObservation}=await import('./src/state/actionPlans.js');
  const a=beginStatePatchObservation([],1,{theme:'a'});
  const b=beginStatePatchObservation(a,2,{alignWeather:true});
  const c=beginStatePatchObservation(b,3,{theme:'b'});
  assert.deepEqual(a.map(({overlapped})=>overlapped),[false],'the input remains unchanged');
  assert.deepEqual(c.map(({overlapped})=>overlapped),[true,false,true]);
  assert.equal(hasNewerStatePatchObservation(c,1),true);
  assert.equal(hasNewerStatePatchObservation(c,2),false);
  assert.equal(hasNewerStatePatchObservation(c,3),false);
  const afterLater=finishStatePatchObservation(c,3);
  assert.deepEqual(afterLater.map(({id,superseded})=>[id,superseded]),[[1,true],[2,false]]);
  assert.equal(finishStatePatchObservation(afterLater,1)[0].id,2);
  const inOrder=finishStatePatchObservation(c,1);
  assert.deepEqual(inOrder.map(({id,overlapped,superseded})=>[id,overlapped,superseded]),[[2,false,false],[3,true,false]]);
});


test('navigation receipts require JSON success and respect an aborted signal without replay', async t => {
  const {nextPhoto,prevPhoto}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window,oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;});
  globalThis.window={location:{port:'5000',protocol:'http:',hostname:'localhost',origin:'http://localhost:5000'}};
  const calls=[];
  const respond=(value,contentType='application/json')=>async (url,options)=>{
    calls.push([new URL(url).pathname,options.method,options.redirect]);
    return {ok:true,status:200,headers:{get:()=>contentType},json:async()=>{
      if (value instanceof Error) throw value;
      return value;
    }};
  };
  for (const action of [nextPhoto,prevPhoto]) {
    for (const reply of [new Error('interrupted JSON'),{},null,{success:false},{success:'true'}]) {
      globalThis.fetch=respond(reply); await assert.rejects(action());
    }
    globalThis.fetch=respond({success:true},'text/html'); await assert.rejects(action());
    globalThis.fetch=respond({success:true,activePhoto:null});
    assert.deepEqual(await action(),{success:true,activePhoto:null});
  }
  const controller=new AbortController();
  globalThis.fetch=async (url,options)=>{
    calls.push([new URL(url).pathname,options.method,options.redirect]);
    return {ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>{
      controller.abort(new Error('synthetic deadline'));
      return {success:true};
    }};
  };
  await assert.rejects(nextPhoto({signal:controller.signal}),/synthetic deadline/);
  assert.equal(calls.length,15,'each explicit attempt makes one request');
  assert.ok(calls.every(([,method,redirect])=>method==='POST' && redirect==='error'));
  assert.equal(calls.filter(([path])=>path==='/api/photos/next').length,8);
  assert.equal(calls.filter(([path])=>path==='/api/photos/prev').length,7);
});


test('other JSON requests retain their existing redirect default', async t => {
  const {patchState}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window,oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;});
  globalThis.window={location:{port:'5000',protocol:'http:',hostname:'localhost',origin:'http://localhost:5000'}};
  let options;
  globalThis.fetch=async (_url,request)=>{
    options=request;
    return {ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>({success:true})};
  };
  await patchState({theme:'fixture'});
  assert.equal(Object.hasOwn(options,'redirect'),false);
});


test('photo edits explicitly reject redirects without changing other request defaults', async t => {
  const {patchPhoto}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window, oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=oldWindow;globalThis.fetch=oldFetch;});
  globalThis.window={location:{port:'5000',protocol:'http:',hostname:'localhost',origin:'http://localhost:5000'}};
  let request;
  globalThis.fetch=async (_url,options)=>{
    request=options;
    return {ok:true,status:200,headers:{get:()=> 'application/json'},
      json:async()=>({success:true,photo:{url:'synthetic:photo',rating:7}})};
  };
  await patchPhoto({url:'synthetic:photo',rating:7});
  assert.equal(request.redirect,'error');
});


test('credential saves reject redirects and preserve direct receipts', async t => {
  const {saveUseApiToken,saveTumblrApiKey}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window;
  t.after(()=>{if(oldWindow===undefined) delete globalThis.window; else globalThis.window=oldWindow;});
  globalThis.window={location:{port:'5000',origin:'http://localhost:5000'}};
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const name=new URL(url).pathname.split('/').at(-1);
    calls.push({name,method:options.method,redirect:options.redirect,body:JSON.parse(options.body)});
    return {ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>({
      success:true,secret:name,configured:true,state:{[name==='useapi-token'?'hasUseApiToken':'hasTumblrApiKey']:true}
    })};
  });
  const useapi=await saveUseApiToken('fictional-token');
  const tumblr=await saveTumblrApiKey('fictional-key');
  assert.equal(useapi.secret,'useapi-token');
  assert.equal(useapi.state.hasUseApiToken,true);
  assert.equal(tumblr.secret,'tumblr-api-key');
  assert.equal(tumblr.state.hasTumblrApiKey,true);
  assert.deepEqual(calls,[
    {name:'useapi-token',method:'POST',redirect:'error',body:{token:'fictional-token'}},
    {name:'tumblr-api-key',method:'POST',redirect:'error',body:{token:'fictional-key'}}
  ]);
});


test('private comment saves preserve direct responses and reject 307/308 redirects',async t=>{
  const {default:http}=await import('node:http');
  const {setPhotoComment}=await import('./src/api/luminaClient.js');
  const previousWindow=globalThis.window;
  t.after(()=>{if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;});
  const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
  const cleanup=(child,server)=>child.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const readBody=async request=>{let text='';for await(const chunk of request)text+=chunk;return JSON.parse(text);};
  const useOrigin=port=>{
    const origin='http://127.0.0.1:'+port;
    globalThis.window={location:{port:String(port),protocol:'http:',hostname:'127.0.0.1',origin}};
  };
  await t.test('direct response remains available',async child=>{
    let seen;
    const server=http.createServer(async(request,response)=>{
      seen={method:request.method,body:await readBody(request)};
      response.writeHead(200,{'Content-Type':'application/json'});
      response.end(JSON.stringify({key:'fixture-key',comment:'fictional-note',generation:'fixture-generation'}));
    });
    const port=await listen(server);cleanup(child,server);useOrigin(port);
    const result=await setPhotoComment('synthetic:photo','fictional-note','old','fixture-generation');
    assert.deepEqual(seen,{method:'PUT',body:{url:'synthetic:photo',comment:'fictional-note',expected:'old',generation:'fixture-generation'}});
    assert.deepEqual(result,{key:'fixture-key',comment:'fictional-note',generation:'fixture-generation'});
  });
  for(const status of [307,308])await t.test('rejects redirect '+status,async child=>{
    let original=0,forwarded=0,accepted='';
    const target=http.createServer(async(request,response)=>{
      forwarded++;await readBody(request);
      response.writeHead(200,{'Content-Type':'application/json'});response.end('{"success":true}');
    });
    const targetPort=await listen(target);cleanup(child,target);
    const source=http.createServer(async(request,response)=>{
      original++;accepted=(await readBody(request)).comment;
      response.writeHead(status,{Location:'http://127.0.0.1:'+targetPort+'/synthetic-target'});response.end();
    });
    const sourcePort=await listen(source);cleanup(child,source);useOrigin(sourcePort);
    await assert.rejects(setPhotoComment('synthetic:photo','fictional-note','old','fixture-generation'));
    assert.equal(original,1);
    assert.equal(accepted,'fictional-note','the original request may already have applied');
    assert.equal(forwarded,0,'private text is not sent to the redirect target');
  });
});


test('credential saves use a bounded abort signal without automatic replay', async t => {
  const {saveUseApiToken,saveTumblrApiKey}=await import('./src/api/luminaClient.js');
  const oldWindow=globalThis.window, deadlines=[];
  t.after(()=>{if(oldWindow===undefined) delete globalThis.window; else globalThis.window=oldWindow;});
  globalThis.window={location:{port:'5000',origin:'http://localhost:5000'}};
  t.mock.method(AbortSignal,'timeout',milliseconds=>{
    deadlines.push(milliseconds);
    const controller=new AbortController();
    controller.abort(new Error('fictional deadline'));
    return controller.signal;
  });
  let requests=0;
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    requests++;
    assert.equal(options.signal.aborted,true);
    throw options.signal.reason;
  });
  await assert.rejects(saveUseApiToken('fictional-token'),/fictional deadline/);
  await assert.rejects(saveTumblrApiKey('fictional-key'),/fictional deadline/);
  assert.deepEqual(deadlines,[15_000,15_000]);
  assert.equal(requests,2,'each explicit save sends only one request');
});
