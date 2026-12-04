// Isolated legacy compatibility test; no provider or persistent state.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const filename = path.join(__dirname, 'socketLegacyCompatibility.js');
const nativeRequire = createRequire(filename);
const moduleFixture = { exports: {} };
compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(moduleFixture,
  name => ['./services/googlePhotos.js', './config/collections.js', './config/env.js'].includes(name) ? {} : nativeRequire(name));

test('legacy manual preview refuses premium aliases without mutating or emitting', () => {
  const url = 'https://example.invalid/same', eligible = {url}, premium = {url, source:'unsplash', premium:true};
  const original = {url:'old'}, events = [], state = {activePhoto:original, photosList:[eligible], library:{externalCollections:{external:[premium]}}};
  const compatibility = moduleFixture.exports.createSocketLegacyCompatibility({state, collections:{}, io:{emit:(...args)=>events.push(args)}});
  assert.throws(() => compatibility.activePhoto({payload:{url, photo:eligible}}), /not eligible/);
  assert.equal(state.activePhoto, original);
  assert.deepEqual(events, []);
  state.library.externalCollections = {};
  compatibility.activePhoto({payload:{url, photo:{url, title:'untrusted'}}});
  assert.equal(state.activePhoto, eligible);
  assert.equal(events.length, 1);
  assert.throws(() => compatibility.activePhoto({payload:{url:'new', photo:{url:'new',source:'unsplash',plus:true}}}), /not eligible/);
});

test('legacy socket refuses premium preview without emitting or changing state', async () => {
  const socketsPath = path.join(__dirname, 'sockets.js'), sockets = {exports:{}}, socketRequire = createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath, 'utf8'), ['module','require','console'], {filename:socketsPath})(sockets,
    name => name === './socketLegacyCompatibility.js' ? moduleFixture.exports
      : ['./services/notifier.js','./services/system.js'].includes(name) ? {} : socketRequire(name),
    {log(){}, error(){}});
  const handlers = new Map(), events = [], url = 'fixture-premium', original = {url:'old'};
  const state = {activePhoto:original, photosList:[{url}], library:{externalCollections:{External:[{url,source:'unsplash',premium:true}]}}};
  let connection;
  const io = {on:(_event,fn)=>{connection=fn;}, emit:(...args)=>events.push(args)};
  sockets.exports({io,state,collections:{},getLocalIpAddresses:()=>[],port:0});
  connection({id:'fixture',on:(name,fn)=>handlers.set(name,fn),emit(){}});
  let acknowledgement;
  await handlers.get('set-active-photo')({url}, value => { acknowledgement = value; });
  assert.deepEqual(acknowledgement, {success:false});
  assert.equal(state.activePhoto,original);
  assert.deepEqual(events,[]);
});


test('dispatcher preview acknowledges rejected and accepted selections', async () => {
  const socketsPath = path.join(__dirname, 'sockets.js'), sockets = {exports:{}}, socketRequire = createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath, 'utf8'), ['module','require','console'], {filename:socketsPath})(sockets,
    name => ['./services/notifier.js','./services/system.js'].includes(name) ? {} : socketRequire(name),
    {log(){}, error(){}});
  const handlers = new Map(); let connection, accepted = false;
  const io = {on:(_event,fn)=>{connection=fn;}, emit(){}};
  const dispatchCommand = async () => ({reducerResult:{events:accepted ? [{}] : [], effects:[]}});
  sockets.exports({io,state:{photosList:[]},collections:{},dispatchCommand,getLocalIpAddresses:()=>[],port:0});
  connection({id:'fixture',on:(name,fn)=>handlers.set(name,fn),emit(){}});
  let acknowledgement;
  await handlers.get('set-active-photo')({url:'fixture'}, value => { acknowledgement = value; });
  assert.deepEqual(acknowledgement, {success:false});
  accepted = true;
  await handlers.get('set-active-photo')({url:'fixture'}, value => { acknowledgement = value; });
  assert.deepEqual(acknowledgement, {success:true});
});

test('socket preview acknowledgement reflects the real dispatcher selection', async () => {
  const socketsPath = path.join(__dirname, 'sockets.js'), sockets = {exports:{}}, socketRequire = createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath, 'utf8'), ['module','require','console'], {filename:socketsPath})(sockets,
    name => ['./services/notifier.js','./services/system.js'].includes(name) ? {} : socketRequire(name),
    {log(){}, error(){}});
  const eligible = {url:'eligible', title:'Stored'}, premium = {url:'premium', source:'unsplash', premium:true};
  const state = {currentCategory:'A', photosList:[eligible, premium], activePhoto:eligible};
  const collections = {A:[eligible, premium]}, handlers = new Map(); let connection;
  const io = {on:(_event,fn)=>{connection=fn;}, emit(){}};
  const {dispatchCommand} = require('./domain/dispatch.js').createDomainDispatcher({state, collections, io,
    persistCollections(){}, persistEnvVars(){}});
  sockets.exports({io,state,collections,dispatchCommand,getLocalIpAddresses:()=>[],port:0});
  connection({id:'fixture',on:(name,fn)=>handlers.set(name,fn),emit(){}});
  let ack;
  await handlers.get('set-active-photo')({url:'premium'}, value => { ack = value; });
  assert.deepEqual(ack,{success:false}); assert.equal(state.activePhoto.url,'eligible');
  await handlers.get('set-active-photo')({url:'eligible', title:'Untrusted'}, value => { ack = value; });
  assert.deepEqual(ack,{success:true}); assert.equal(state.activePhoto.title,'Stored');
});
