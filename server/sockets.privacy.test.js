// Isolated Socket.IO transport: no production state, provider, or credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { Server } = require('socket.io');
const { io: connect } = require('../client/node_modules/socket.io-client');

const filename = path.join(__dirname, 'sockets.js');
const nativeRequire = createRequire(filename);
const fixtureUrl = 'https://fixture.invalid/provider-photo';

function loadSockets(refresh) {
  const module = { exports: {} };
  const dependencies = {
    './services/googlePhotos.js': { refreshMediaItemUrl: refresh },
    './services/notifier.js': {},
    './services/system.js': {}
  };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'console'], { filename })(
    module,
    name => Object.hasOwn(dependencies, name) ? dependencies[name] : nativeRequire(name),
    { log() {}, error() {} }
  );
  return module.exports;
}

test('connected socket omits internal library but retains active public snapshot', async t => {
  const photo={url:'/api/google-photos/media/fixture',googleBaseUrl:'SYNTHETIC_SECRET',rating:7};
  const library={collections:{pool:[{url:'internal-only'}]},photosList:[photo]};
  const state={library,photosList:[photo],activePhoto:photo,currentCategory:'pool',theme:'fixture-theme',
    config:{theme:'fixture-theme'},widgets:{},searchKeywords:{pool:[]},feedConfigs:{},poolPolicies:{},excludedKeywords:[]};
  const collections={pool:[photo]},server=http.createServer(),io=new Server(server);
  const dispatcher=require('./domain/dispatch.js').createDomainDispatcher({state,collections,io});
  loadSockets(async()=> '')({io,state,collections,getLocalIpAddresses:()=>[],port:0,dispatchCommand:dispatcher.dispatchCommand});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const client=connect(`http://127.0.0.1:${server.address().port}`,{autoConnect:false,reconnection:false});
  t.after(async()=>{client.disconnect();await new Promise(resolve=>io.close(resolve));});
  const received=new Promise((resolve,reject)=>{client.once('state-sync',resolve);client.once('connect_error',reject);});
  client.connect();const snapshot=await received;
  assert.equal(Object.hasOwn(snapshot,'library'),false);
  assert.equal(snapshot.photosList[0].rating,7);assert.equal(snapshot.config.theme,'fixture-theme');
  assert.doesNotMatch(JSON.stringify(snapshot),/SYNTHETIC_SECRET|internal-only/);
  assert.equal(state.library,library);assert.equal(state.photosList[0].googleBaseUrl,'SYNTHETIC_SECRET');
  const nextSync=new Promise(resolve=>client.once('state-sync',resolve));
  dispatcher.broadcastStateSync();const next=await nextSync;
  assert.equal(Object.hasOwn(next,'library'),false);
  assert.equal(next.photosList[0].rating,7);assert.equal(next.config.theme,'fixture-theme');
  assert.doesNotMatch(JSON.stringify(next),/SYNTHETIC_SECRET|internal-only/);
  assert.equal(state.library.collections.pool[0].googleBaseUrl,'SYNTHETIC_SECRET');
  assert.equal(collections.pool[0].googleBaseUrl,'SYNTHETIC_SECRET');
});

test('unauthenticated legacy photo request cannot disclose a provider URL', async t => {
  const calls = [], received = [];
  let legacyListeners;
  const refresh = async id => { calls.push(id); return fixtureUrl; };
  const server = http.createServer();
  const io = new Server(server);
  loadSockets(refresh)({
    io, state: {}, collections: {}, getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: async () => {}, refreshGooglePhotoUrl: refresh
  });
  io.on('connection', socket => {
    legacyListeners = socket.listenerCount('get-active-google-photo');
    socket.on('fixture-barrier', acknowledge => acknowledge());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { autoConnect: false, reconnection: false });
  t.after(async () => {
    client.disconnect();
    await new Promise(resolve => io.close(resolve));
  });
  client.onAny((event, payload) => received.push([event, payload]));
  client.connect();
  await new Promise((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
  });
  client.emit('get-active-google-photo', { mediaItemId: 'fixture-photo' });
  await new Promise((resolve, reject) => client.timeout(2000).emit('fixture-barrier', error => error ? reject(error) : resolve()));
  assert.equal(legacyListeners, 0);
  assert.deepEqual(calls, []);
  assert.equal(received.some(([event]) => event === 'active-google-photo-response'), false);
  assert.equal(JSON.stringify(received).includes(fixtureUrl), false);
});

test('retired credential socket events cannot dispatch or acknowledge secret writes', async t => {
  const commands = [], responses = [], registered = [];
  const server = http.createServer(), io = new Server(server);
  loadSockets(async () => '')({
    io, state: {}, getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: async command => { commands.push(command); }
  });
  io.on('connection', socket => {
    registered.push(socket.listenerCount('save-useapi-token'), socket.listenerCount('save-tumblr-api-key'));
    socket.on('fixture-barrier', ack => setImmediate(ack));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { reconnection: false });
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  client.onAny((event, value) => responses.push([event, value]));
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  client.emit('save-useapi-token', { token: 'synthetic-secret' });
  client.emit('save-tumblr-api-key', { value: 'synthetic-secret' });
  await new Promise((resolve, reject) => client.timeout(2000).emit('fixture-barrier', error => error ? reject(error) : resolve()));
  assert.deepEqual(registered, [0, 0]);
  assert.deepEqual(commands, []);
  assert.equal(responses.some(([event]) => event === 'useapi-token-saved' || event === 'tumblr-api-key-saved'), false);
  assert.doesNotMatch(JSON.stringify(responses), /synthetic-secret/);
});

test('socket setup rejects a missing dispatcher before registering any listener', () => {
  const registrations = [];
  const io = { on: (...args) => registrations.push(args), emit() {} };
  assert.throws(() => loadSockets(async () => '')({
    io, state: {}, getLocalIpAddresses: () => [], port: 0
  }), /dispatcher.*required/i);
  assert.deepEqual(registrations, []);
});

test('photo edit socket acknowledgement reports failure without exposing error text', async t => {
  let fail = true;
  const server = http.createServer();
  const io = new Server(server);
  loadSockets(async () => '')({
    io, state: {}, collections: {}, getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: async () => { if (fail) throw new Error('private fixture detail'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { reconnection: false });
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  const emit = payload => new Promise((resolve, reject) => client.timeout(2000).emit('rate-photo', payload, (error, result) => error ? reject(error) : resolve(result)));
  assert.deepEqual(await emit({url:'fixture', rating:7}), {success:false});
  fail = false;
  assert.deepEqual(await emit({url:'fixture', rating:7}), {success:true});
  assert.deepEqual(await emit({url:'fixture', rating:20}), {success:false});
});

 test('legacy exclusions socket acknowledges failure and retry', async t => {
  let fail = true;
  const server = http.createServer(), io = new Server(server);
  loadSockets(async () => '')({io, state:{}, collections:{}, getLocalIpAddresses:()=>[], port:0,
    dispatchCommand: async () => { if (fail) throw new Error('private'); }});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, {reconnection:false});
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  const emit = () => new Promise((resolve, reject) => client.timeout(2000).emit('update-excluded-keywords', ['fixture'], (error, result) => error ? reject(error) : resolve(result)));
  assert.deepEqual(await emit(), {success:false});
  fail = false;
  assert.deepEqual(await emit(), {success:true});
 });

test('category socket contains a failed save and an identical retry persists', async t => {
  const { createActiveCategoryDispatcher } = require('./config/activeCategories.js');
  const state = { currentCategory:'A' }, saved = ['A'];
  let fail = true, notify;
  const dispatchCommand = createActiveCategoryDispatcher({
    dispatchCommand: async command => {
      state.currentCategory = command.payload.categories;
      return { snapshot: { playback: { selectedCategories: [state.currentCategory] } } };
    },
    save: categories => {
      if (fail) { fail = false; notify('failed'); throw new Error('save unconfirmed'); }
      saved.splice(0, saved.length, ...categories);
      notify('saved');
    }
  });
  const server = http.createServer(), io = new Server(server);
  loadSockets(async () => '')({ io, state, collections:{A:[],B:[]}, getLocalIpAddresses:()=>[], port:0, dispatchCommand });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { reconnection:false });
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  const select = () => {
    const result = new Promise(resolve => { notify = resolve; });
    client.emit('change-category', 'B');
    return result;
  };
  assert.equal(await select(), 'failed');
  assert.equal(state.currentCategory, 'B', 'memory may already have changed');
  assert.deepEqual(saved, ['A'], 'failure must not be mistaken for a saved selection');
  assert.equal(await select(), 'saved');
  assert.deepEqual(saved, ['B'], 'an identical explicit retry attempts persistence again');
});
