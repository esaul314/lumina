const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const express=require('express');
const {createAccessBoundary}=require('./accessBoundary.js');
const {createPhotoLinkRouter}=require('./photoLinkRoutes.js');
const {createPhotoLinksStore,createPhotoLinksService}=require('./services/photoLinks.js');

const local={source:'local',id:'00000000-0000-4000-8000-000000000202'};
const google={source:'google',id:'fixture-google'};
const id='00000000-0000-4000-8000-000000000303';
const missing='00000000-0000-4000-8000-000000000404';
const stale='00000000-0000-4000-8000-000000000505';

async function listen(t,service,isActive=()=>true,withAccess=true) {
  const app=express(),server=http.createServer(app);
  const boundary=createAccessBoundary({getPort:()=>server.address().port});
  app.use(express.json());
  app.use('/links',createPhotoLinkRouter({service,isActive,accessMiddleware:withAccess?boundary.middleware:(_req,_res,next)=>next()}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const origin='http://127.0.0.1:'+server.address().port;
  return async(suffix,body,from=origin)=>{
    const response=await fetch(origin+'/links'+suffix,{method:'POST',headers:{'Content-Type':'application/json',...(from===null?{}:{Origin:from})},body:JSON.stringify(body)});
    const text=await response.text();let json;try{json=JSON.parse(text);}catch{json=null;}
    return {status:response.status,cache:response.headers.get('cache-control'),text,json};
  };
}

async function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-score-route-')),file=path.join(dir,'collections.json');
  const owners={local:{status:'available',collections:{A:[
    {url:'https://fixture.invalid/shared',title:'First',rating:2,localReferenceId:'00000000-0000-4000-8000-000000000101'},
    {url:'https://fixture.invalid/shared',title:'Second',rating:8,localReferenceId:local.id}
  ]}},google:{status:'available',items:[{id:google.id,url:'/api/google-photos/media/fixture-google?w=2560&h=1440',title:'Google',rating:4,
    googlePickerSessionId:'PRIVATE-SESSION',identitySourceUrls:[]}]}};
  fs.writeFileSync(file,JSON.stringify({feeds:owners.local.collections,privatePhotoComments:{secret:'PRIVATE-NOTE'}}));
  const store=createPhotoLinksStore({jsonPath:file});let reads=0,active=true,onObserve=()=>{};
  const service=createPhotoLinksService({store,confirmLocalCollection:()=>true,observeOwners:()=>{reads++;onObserve();return owners;}});
  const p=service.preview(local,google),saved=service.link({link:{id,local,google,sourcePairFingerprint:p.sourcePairFingerprint},
    expected:p.revision,localExpected:p.localExpected,googleExpected:p.googleExpected});
  assert.equal(saved.status,'created');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const request=await listen(t,service,()=>active);
  return {owners,file,request,revision:saved.document.revision,reads:()=>reads,stop:()=>{active=false;},whenObserved:fn=>{onObserve=fn;}};
}

test('score comparison is explicit, same-origin, no-store and source-qualified',async t=>{
  const f=await fixture(t),before=fs.readFileSync(f.file),reads=f.reads();
  for(const from of ['https://foreign.invalid',null]) {
    const denied=await f.request('/'+id+'/compare-scores',{expected:f.revision},from);
    assert.equal(denied.status,403);assert.equal(f.reads(),reads);
  }
  assert.equal((await f.request('/'+id+'/compare-scores',{expected:f.revision,extra:true})).status,400);
  assert.equal((await f.request('/bad/compare-scores',{expected:f.revision})).status,400);
  const result=await f.request('/'+id+'/compare-scores',{expected:f.revision});
  assert.equal(result.status,200);assert.equal(result.cache,'no-store');
  assert.deepEqual(result.json,{capability:'photo-link-scores-v1',id,status:'ready',
    descriptions:{local:{title:'Second',pool:'A'},google:{title:'Google'}},
    scores:{local:{state:'scored',value:8},google:{state:'scored',value:4}}});
  assert.doesNotMatch(result.text,/PRIVATE|fixture\.invalid|api\/google|sourcePairFingerprint|localExpected|googleExpected/);
  assert.deepEqual(fs.readFileSync(f.file),before);
  const old=await f.request('/'+id+'/review',{expected:f.revision});
  assert.equal(old.status,200);assert.doesNotMatch(old.text,/scores|rating/);
});

test('score route refuses missing, stale, changed and stopped reads without partial values',async t=>{
  const f=await fixture(t),before=fs.readFileSync(f.file),reads=f.reads();
  assert.equal((await f.request('/'+missing+'/compare-scores',{expected:f.revision})).status,404);
  assert.equal((await f.request('/'+id+'/compare-scores',{expected:stale})).status,409);
  assert.equal(f.reads(),reads);
  f.owners.local.collections.A[1].url='https://fixture.invalid/changed';
  const changed=await f.request('/'+id+'/compare-scores',{expected:f.revision});
  assert.equal(changed.status,409);assert.equal(changed.json.code,'source-changed');
  assert.doesNotMatch(changed.text,/scores|fixture\.invalid|PRIVATE/);
  f.stop();assert.equal((await f.request('/'+id+'/compare-scores',{expected:f.revision})).status,503);
  assert.deepEqual(fs.readFileSync(f.file),before);
});

test('score route rejects asynchronous, incomplete and malformed adapters',async t=>{
  const valid={status:'ready',descriptions:{local:{title:'Local',pool:'A'},google:{title:'Google'}},
    scores:{local:{state:'scored',value:8},google:{state:'unrated',value:null}}};
  let result=valid;const request=await listen(t,{reviewScores:()=>result},()=>true,false);
  for(const candidate of [undefined,Promise.resolve(valid),
    {...valid,scores:{...valid.scores,extra:'PRIVATE'}},
    {...valid,scores:{...valid.scores,local:{state:'scored',value:'8'}}},
    {...valid,scores:{...valid.scores,local:{state:'scored',value:11}}},
    {...valid,scores:{...valid.scores,local:{state:'unknown',value:8}}},
    {...valid,scores:{...valid.scores,local:{state:'unrated',value:null,extra:'PRIVATE'}}},
    {...valid,descriptions:{...valid.descriptions,google:{title:'Google',extra:'PRIVATE'}}}]) {
    result=candidate;const response=await request('/'+id+'/compare-scores',{expected:stale});
    assert.equal(response.status,503);assert.doesNotMatch(response.text,/PRIVATE/);
  }
  result={...valid,private:'PRIVATE'};
  const projected=await request('/'+id+'/compare-scores',{expected:stale});
  assert.equal(projected.status,200);assert.doesNotMatch(projected.text,/PRIVATE/);
  const missingService=await listen(t,{},()=>true,false);
  assert.equal((await missingService('/'+id+'/compare-scores',{expected:stale})).status,503);
});


test('score route refuses a lifetime stopped during source observation',async t=>{
  const f=await fixture(t),before=fs.readFileSync(f.file);
  f.whenObserved(()=>f.stop());
  const result=await f.request('/'+id+'/compare-scores',{expected:f.revision});
  assert.equal(result.status,503);assert.doesNotMatch(result.text,/scores|PRIVATE/);
  assert.deepEqual(fs.readFileSync(f.file),before);
});

test('score route does not invoke a lazy adapter',async t=>{
  let calls=0;const request=await listen(t,{reviewScores:()=>({then(){calls++;}})},()=>true,false);
  const rejected=await request('/'+id+'/compare-scores',{expected:stale});
  assert.equal(rejected.status,503);await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
});

test('score route projects primitives without serializing hidden adapter fields',async t=>{
  let result;const request=await listen(t,{reviewScores:()=>result},()=>true,false);
  const score={state:'scored',value:8};
  Object.defineProperty(score,'toJSON',{value:()=>({state:'scored',value:8,secret:'PRIVATE-ADAPTER'})});
  result={status:'ready',descriptions:{local:{title:'Local',pool:'A'},google:{title:'Google'}},
    scores:{local:score,google:{state:'unrated',value:null}}};
  const projected=await request('/'+id+'/compare-scores',{expected:stale});
  assert.equal(projected.status,200);assert.doesNotMatch(projected.text,/PRIVATE-ADAPTER/);
  assert.deepEqual(projected.json.scores,{local:{state:'scored',value:8},google:{state:'unrated',value:null}});
});


test('score route consumes an already-rejected native adapter promise',async t=>{
  const request=await listen(t,{reviewScores:()=>Promise.reject(new Error('synthetic rejected adapter'))},()=>true,false);
  const result=await request('/'+id+'/compare-scores',{expected:stale});
  assert.equal(result.status,503);await new Promise(resolve=>setImmediate(resolve));
});


test('score error code is captured once from an adapter',async t=>{
  let reads=0;const result={get status(){reads++;return reads<=2?'conflict':'PRIVATE-STATUS';}};
  const request=await listen(t,{reviewScores:()=>result},()=>true,false);
  const response=await request('/'+id+'/compare-scores',{expected:stale});
  assert.equal(response.status,409);assert.equal(response.json.code,'conflict');assert.doesNotMatch(response.text,/PRIVATE-STATUS/);
});

test('rejecting a fulfilled native adapter promise does not assimilate its later lazy value',async t=>{
  let calls=0;const value={},promise=Promise.resolve(value);value.then=()=>{calls++;};
  const request=await listen(t,{reviewScores:()=>promise},()=>true,false);
  const response=await request('/'+id+'/compare-scores',{expected:stale});
  assert.equal(response.status,503);await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
});
