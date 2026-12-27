import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_PREVIEW_LIMIT, readLocalPreview } from './src/api/photoPreview.js';

const address='https://preview.fixture.invalid/image.png';
const imageResponse = (chunks, headers = {}) => new Response(new ReadableStream({
  start(controller) { chunks.forEach(chunk=>controller.enqueue(chunk));controller.close(); }
}),{headers:{'Content-Type':'image/png',...headers}});

test('local preview read omits credentials, refuses redirects and respects its caller signal',async t=>{
  const controller=new AbortController();let request;
  t.mock.method(globalThis,'fetch',async (url,options)=>{request={url,options};return imageResponse([Uint8Array.of(1,2,3)]);});
  const blob=await readLocalPreview(address,controller.signal);
  assert.equal(blob.type,'image/png');assert.equal(blob.size,3);
  assert.deepEqual(request,{url:address,options:{mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',cache:'no-store',signal:controller.signal}});
});

test('local preview refuses oversized streams even without a declared length',async t=>{
  const response=imageResponse([new Uint8Array(LOCAL_PREVIEW_LIMIT),Uint8Array.of(1)]);
  assert.equal(response.headers.get('content-length'),null);
  t.mock.method(globalThis,'fetch',async()=>response);
  await assert.rejects(readLocalPreview(address,new AbortController().signal),/preview/i);
});

test('an oversized open stream is cancelled instead of draining indefinitely',{timeout:3000},async t=>{
  let pulls=0,cancelled=false;
  const stream=new ReadableStream({
    pull(controller) {pulls++;controller.enqueue(new Uint8Array(pulls===1?LOCAL_PREVIEW_LIMIT:1));},
    cancel() {cancelled=true;}
  });
  t.mock.method(globalThis,'fetch',async()=>new Response(stream,{headers:{'Content-Type':'image/png'}}));
  await assert.rejects(readLocalPreview(address,new AbortController().signal),/preview/i);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(cancelled,true);
});

test('local preview refuses HTTP failures, unsupported content, empty bodies and oversized declarations',async t=>{
  const responses=[new Response('no',{status:404}),new Response('text',{headers:{'Content-Type':'text/plain'}}),
    imageResponse([]),imageResponse([Uint8Array.of(1)],{'Content-Length':String(LOCAL_PREVIEW_LIMIT+1)})];
  t.mock.method(globalThis,'fetch',async()=>responses.shift());
  for(let index=0;index<4;index++) await assert.rejects(readLocalPreview(address,new AbortController().signal),/preview/i);
  assert.equal(responses.length,0);
});

test('local preview passes cancellation through to its request',async t=>{
  const controller=new AbortController();
  t.mock.method(globalThis,'fetch',(_url,options)=>new Promise((_resolve,reject)=>{
    options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
  }));
  const pending=readLocalPreview(address,controller.signal);controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
});
