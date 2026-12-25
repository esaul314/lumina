const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createPhotoLinkRouter } = require('./photoLinkRoutes.js');

test('incomplete link adapter responses are unavailable, not an empty list or confirmed absence', async t => {
  const app=express(),server=http.createServer(app);
  app.use(express.json());
  app.use('/links',createPhotoLinkRouter({accessMiddleware:(_req,_res,next)=>next(),
    service:{read:()=>undefined,unlink:()=>({status:'missing'})}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const root='http://127.0.0.1:'+server.address().port+'/links';
  const list=await fetch(root), remove=await fetch(root+'/00000000-0000-4000-8000-000000000101',{
    method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({expected:null})
  });
  assert.equal(list.status,503);
  assert.equal(remove.status,503);
  assert.equal((await list.json()).code,'unconfirmed');
  assert.equal((await remove.json()).code,'unconfirmed');
});
