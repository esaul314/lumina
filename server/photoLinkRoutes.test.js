const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { isDeepStrictEqual } = require('node:util');
const { createAccessBoundary } = require('./accessBoundary.js');
const { createPhotoLinkRouter } = require('./photoLinkRoutes.js');
const { createPhotoLinksStore, createPhotoLinksService } = require('./services/photoLinks.js');

const local = {source:'local',id:'00000000-0000-4000-8000-000000000101'};
const google = {source:'google',id:'synthetic-google'};
const id = '00000000-0000-4000-8000-000000000202';
const sources = () => ({
  local:{status:'available',collections:{A:[{url:'synthetic-local',localReferenceId:local.id,rating:5}]}},
  google:{status:'available',items:[{id:google.id,url:'/api/google-photos/media/synthetic-google',
    googlePickerSessionId:'PRIVATE-SESSION',identitySourceUrls:[]}]}
});
async function fixture(t, {lostAcknowledgement = false, isActive = () => true, outerAccess = true} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-http-')), jsonPath = path.join(dir,'collections.json');
  let current = sources(), renames = 0, fault = lostAcknowledgement;
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:current.local.collections,
    privatePhotoComments:{version:1,entries:{'url:synthetic-local':'PRIVATE-NOTE'}}}));
  const fsImpl = {...fs,renameSync(from,to) {
    fs.renameSync(from,to); renames++;
    if (fault) {fault=false; throw new Error('PRIVATE-INTERNAL-ERROR');}
  }};
  const store = createPhotoLinksStore({jsonPath,fsImpl});
  const service = createPhotoLinksService({store,observeOwners:()=>current,
    confirmLocalCollection:()=>isDeepStrictEqual(JSON.parse(fs.readFileSync(jsonPath)).feeds,current.local.collections)});
  const app = express(), server = http.createServer(app);
  const access = createAccessBoundary({getPort:()=>server.address().port});
  if (outerAccess) app.use(access.middleware);
  app.use(express.json());
  app.use('/api/admin/photo-links',createPhotoLinkRouter({service,accessMiddleware:access.middleware,isActive}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:'+server.address().port;
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
  const request = async (method,suffix='',body,from=origin) => {
    const headers = {...(from === null ? {} : {Origin:from}),...(body === undefined ? {} : {'Content-Type':'application/json'})};
    const response = await fetch(origin+'/api/admin/photo-links'+suffix,{method,headers,
      ...(body === undefined ? {} : {body:JSON.stringify(body)})});
    const text = await response.text();
    const parsedBody = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null;
    return {status:response.status,cache:response.headers.get('cache-control'),body:parsedBody,raw:text};
  };
  return {jsonPath,request,update:value=>{current=value;},sources:()=>current,renames:()=>renames,store};
}
const requestFrom = preview => ({link:{id,local,google,sourcePairFingerprint:preview.sourcePairFingerprint},
  expected:preview.revision,localExpected:preview.localExpected,googleExpected:preview.googleExpected});

test('private HTTP link journey supports review, save, status, restart read and unlink', async t => {
  const f = await fixture(t);
  const empty = await f.request('GET');
  assert.equal(empty.status,200);assert.equal(empty.cache,'no-store');assert.deepEqual(empty.body.links,[]);
  const preview = await f.request('POST','/preview',{local,google});
  assert.equal(preview.status,200);assert.equal(preview.body.status,'ready');
  const saved = await f.request('POST','',requestFrom(preview.body));
  assert.equal(saved.status,201);assert.equal(saved.body.status,'created');
  assert.equal((await f.request('GET','/'+id+'/status')).body.status,'observed');
  const listed = await f.request('GET');
  assert.equal(listed.body.links.length,1);
  assert.deepEqual(listed.body.links[0],{id,local,google});
  for (const response of [preview,saved,listed]) assert.doesNotMatch(response.raw,/PRIVATE-NOTE|PRIVATE-SESSION|synthetic-local/);
  const restored = createPhotoLinksStore({jsonPath:f.jsonPath});
  assert.equal(restored.read().links[0].id,id);
  f.update({local:{status:'unavailable'},google:{status:'unavailable'}});
  assert.equal((await f.request('GET','/'+id+'/status')).body.status,'needs-review');
  const removed = await f.request('DELETE','/'+id,{expected:saved.body.revision});
  assert.equal(removed.status,200);assert.equal(removed.body.status,'removed');
  assert.deepEqual((await f.request('GET')).body.links,[]);
  assert.equal(JSON.parse(fs.readFileSync(f.jsonPath)).privatePhotoComments.entries['url:synthetic-local'],'PRIVATE-NOTE');
});

test('changed source, malformed payloads and foreign origins cannot create links', async t => {
  const f = await fixture(t), preview = await f.request('POST','/preview',{local,google});
  const request = requestFrom(preview.body), before = fs.readFileSync(f.jsonPath), changed = structuredClone(f.sources());
  changed.google.items[0].googlePickerSessionId = 'NEW-SESSION'; f.update(changed);
  assert.equal((await f.request('POST','',request)).status,409);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
  const foreign = await f.request('POST','',request,'https://foreign.example');
  const missingOrigin = await f.request('POST','',request,null);
  for (const denied of [foreign,missingOrigin]) {
    assert.equal(denied.status,403);assert.equal(denied.body,null);assert.equal(denied.raw,'Forbidden');
  }
  assert.equal((await f.request('POST','',{...request,extra:true})).status,400);
  assert.equal((await f.request('POST','',{...request,link:{...request.link,extra:true}})).status,400);
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);
});

test('a lost HTTP acknowledgement is unconfirmed; exact retry observes without another write', async t => {
  const f = await fixture(t,{lostAcknowledgement:true});
  const preview = await f.request('POST','/preview',{local,google}), request = requestFrom(preview.body);
  const uncertain = await f.request('POST','',request);
  assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'unconfirmed');
  assert.doesNotMatch(uncertain.raw,/PRIVATE-INTERNAL-ERROR|PRIVATE-SESSION|PRIVATE-NOTE/);
  assert.equal(f.renames(),1);
  assert.equal((await f.request('GET')).body.links.length,1);
  const retried = await f.request('POST','',request);
  assert.equal(retried.status,200);assert.equal(retried.body.status,'existing');
  assert.equal(f.renames(),1);
});


test('stopped link admission refuses reads and writes without bypassing access', async t => {
  let active=true, checks=0;
  const f=await fixture(t,{isActive:()=>{checks++;return active;},outerAccess:false});
  const preview=await f.request('POST','/preview',{local,google});
  const saved=await f.request('POST','',requestFrom(preview.body));
  assert.equal(saved.status,201);
  const before=fs.readFileSync(f.jsonPath), writes=f.renames();
  active=false;
  for (const result of [await f.request('GET'),await f.request('POST','/preview',{local,google}),
    await f.request('DELETE','/'+id,{expected:saved.body.revision})]) {
    assert.equal(result.status,503);assert.equal(result.cache,'no-store');assert.equal(result.body.code,'unconfirmed');
  }
  const checksBeforeForeign=checks;
  assert.equal((await f.request('GET','',undefined,'https://foreign.example')).status,403);
  assert.equal(checks,checksBeforeForeign,'foreign request never reaches lifecycle admission');
  assert.deepEqual(fs.readFileSync(f.jsonPath),before);assert.equal(f.renames(),writes);
});
