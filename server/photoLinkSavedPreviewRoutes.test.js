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

const local={source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google={source:'google',id:'synthetic-google'};
const id='00000000-0000-4000-8000-000000000202';
const missing='00000000-0000-4000-8000-000000000303';

async function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-saved-link-http-')),file=path.join(dir,'collections.json');
  const owners={local:{status:'available',collections:{A:[{url:'https://images.example.test/photo.jpg',localReferenceId:local.id,title:'Local'}]}},
    google:{status:'available',items:[{id:google.id,url:'/api/google-photos/media/synthetic-google?w=2560&h=1440',title:'Google',
      googlePickerSessionId:'PRIVATE-SESSION',identitySourceUrls:[]}]}};
  fs.writeFileSync(file,JSON.stringify({feeds:owners.local.collections,privatePhotoComments:{secret:'PRIVATE-NOTE'}}));
  const store=createPhotoLinksStore({jsonPath:file});let reads=0,active=true;
  const service=createPhotoLinksService({store,confirmLocalCollection:()=>true,observeOwners:()=>{reads++;return owners;}});
  const p=service.preview(local,google),created=service.link({link:{id,local,google,sourcePairFingerprint:p.sourcePairFingerprint},
    expected:p.revision,localExpected:p.localExpected,googleExpected:p.googleExpected});
  const app=express(),server=http.createServer(app),access=createAccessBoundary({getPort:()=>server.address().port});
  app.use(express.json());app.use('/links',createPhotoLinkRouter({service,accessMiddleware:access.middleware,isActive:()=>active}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
  const request=async(method,suffix,body,from=origin)=>{
    const response=await fetch(origin+'/links'+suffix,{method,headers:{Origin:from,...(body===undefined?{}:{'Content-Type':'application/json'})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const text=await response.text();let json;try{json=JSON.parse(text);}catch{json=null;}
    return {status:response.status,cache:response.headers.get('cache-control'),text,json};
  };
  return {owners,file,request,revision:created.document.revision,reads:()=>reads,stop:()=>{active=false;}};
}

test('saved-pair preview is explicit, no-store, same-origin and limited to reviewed source addresses',async t=>{
  const f=await fixture(t), before=fs.readFileSync(f.file),reads=f.reads();
  const forbidden=await f.request('POST','/'+id+'/review',{expected:f.revision},'https://foreign.invalid');
  assert.equal(forbidden.status,403);assert.equal(f.reads(),reads);
  const invalid=await f.request('POST','/'+id+'/review',{expected:f.revision,extra:true});assert.equal(invalid.status,400);
  const status=await f.request('GET','/'+id+'/status');assert.equal(status.status,200);
  assert.doesNotMatch(status.text,/images\.example|api\/google|PRIVATE/);
  const view=await f.request('POST','/'+id+'/review',{expected:f.revision});
  assert.equal(view.status,200);assert.equal(view.cache,'no-store');
  assert.deepEqual(view.json,{capability:'photo-link-saved-review-v1',id,status:'ready',
    descriptions:{local:{title:'Local',pool:'A'},google:{title:'Google'}},
    previews:{local:'https://images.example.test/photo.jpg',google:'/api/google-photos/media/synthetic-google?w=2560&h=1440'}});
  assert.doesNotMatch(view.text,/PRIVATE|sourcePairFingerprint|localExpected|googleExpected/);
  assert.deepEqual(fs.readFileSync(f.file),before);
});

test('saved-pair route refuses missing, stale, changed or stopped observations without leaking a source',async t=>{
  const f=await fixture(t),before=fs.readFileSync(f.file);
  const missingResult=await f.request('POST','/'+missing+'/review',{expected:f.revision});assert.equal(missingResult.status,404);
  const stale=await f.request('POST','/'+id+'/review',{expected:'00000000-0000-4000-8000-000000000404'});
  assert.equal(stale.status,409);assert.equal(stale.json.code,'conflict');
  f.owners.local.collections.A[0].url='https://images.example.test/different.jpg';
  const changed=await f.request('POST','/'+id+'/review',{expected:f.revision});
  assert.equal(changed.status,409);assert.equal(changed.json.code,'source-changed');
  assert.doesNotMatch(changed.text,/images\.example|PRIVATE/);
  f.stop();const stopped=await f.request('POST','/'+id+'/review',{expected:f.revision});assert.equal(stopped.status,503);
  assert.deepEqual(fs.readFileSync(f.file),before);
});

test('saved-pair route refuses incomplete, unsafe and asynchronous adapters',async t=>{
  const valid={status:'ready',descriptions:{local:{title:'Local',pool:'A'},google:{title:'Google'}},
    previews:{local:'https://images.example.test/photo.jpg',google:'/api/google-photos/media/synthetic-google?w=2560&h=1440'}};
  let result=valid;
  const app=express(),server=http.createServer(app);
  app.use(express.json());app.use('/links',createPhotoLinkRouter({accessMiddleware:(_req,_res,next)=>next(),service:{reviewSaved:()=>result}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const url='http://127.0.0.1:'+server.address().port+'/links/'+id+'/review';
  for (const candidate of [undefined,Promise.resolve(valid),
    {...valid,previews:{...valid.previews,local:'https://user:password@images.example.test/photo.jpg'}},
    {...valid,previews:{...valid.previews,google:'https://outside.invalid/image'}},
    {...valid,previews:{...valid.previews,google:valid.previews.google+'\n'}},
    {...valid,previews:{...valid.previews,extra:'PRIVATE-FIELD'}}]) {
    result=candidate;
    const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({expected:'00000000-0000-4000-8000-000000000404'})});
    assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/password|outside|PRIVATE/);
  }
});
