// Isolated current dispatcher tests; no provider or persistent state.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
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


test('socket preview rejects an eligible row aliased by a premium external photo', async () => {
  const socketsPath = path.join(__dirname, 'sockets.js'), sockets = { exports: {} }, socketRequire = createRequire(socketsPath);
  compileFunction(fs.readFileSync(socketsPath, 'utf8'), ['module', 'require', 'console'], { filename: socketsPath })(sockets,
    name => ['./services/notifier.js', './services/system.js'].includes(name) ? {} : socketRequire(name),
    { log() {}, error() {} });
  const url = 'fixture-shared', eligible = { url, title: 'Stored' }, original = { url: 'original' };
  const state = { currentCategory: 'A', photosList: [original, eligible], activePhoto: original };
  const collections = { A: [original, eligible] }, externalCollections = { External: [{ url, source: 'unsplash', premium: true }] };
  const handlers = new Map(), emitted = []; let connection;
  const io = { on: (_event, fn) => { connection = fn; }, emit: (...args) => emitted.push(args) };
  const { dispatchCommand } = require('./domain/dispatch.js').createDomainDispatcher({
    state, collections, io, persistCollections() {}, persistEnvVars() {},
    getRuntimeContext: () => ({ externalCollections })
  });
  sockets.exports({ io, state, dispatchCommand, getLocalIpAddresses: () => [], port: 0 });
  connection({ id: 'fixture', on: (name, fn) => handlers.set(name, fn), emit() {} });
  let acknowledgement;
  await handlers.get('set-active-photo')({ url }, value => { acknowledgement = value; });
  assert.deepEqual(acknowledgement, { success: false });
  assert.deepEqual(state.activePhoto, original);
  assert.equal(emitted.some(([event]) => event === 'photo-update'), false);
  delete externalCollections.External;
  await handlers.get('set-active-photo')({ url, title: 'Untrusted' }, value => { acknowledgement = value; });
  assert.deepEqual(acknowledgement, { success: true });
  assert.equal(state.activePhoto.title, 'Stored');
});
