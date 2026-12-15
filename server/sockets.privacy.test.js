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

test('snapshot recovery replies only to the requesting admitted socket', async t => {
  const photo = {url:'/api/google-photos/media/fixture',googleBaseUrl:'SYNTHETIC_SECRET',rating:7};
  const state = {library:{collections:{pool:[photo]}},photosList:[photo],activePhoto:photo,
    currentCategory:'pool',theme:'fixture-theme',config:{theme:'fixture-theme'},widgets:{},
    searchKeywords:{pool:[]},feedConfigs:{},poolPolicies:{},excludedKeywords:[]};
  const before = JSON.stringify(state), calls = [], receivedByOther = [];
  const server = http.createServer(), io = new Server(server);
  loadSockets(async () => '')({io,state,getLocalIpAddresses:()=>[],port:0,
    dispatchCommand:async command => { calls.push(command); }});
  io.on('connection', socket => socket.on('fixture-barrier', acknowledge => acknowledge()));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const requester = connect(url,{autoConnect:false,reconnection:false});
  const other = connect(url,{autoConnect:false,reconnection:false});
  t.after(async () => { requester.disconnect(); other.disconnect(); await new Promise(resolve => io.close(resolve)); });
  const initial = client => new Promise((resolve,reject) => {
    client.once('state-sync',resolve); client.once('connect_error',reject); client.connect();
  });
  await Promise.all([initial(requester),initial(other)]);
  other.on('state-sync', snapshot => receivedByOther.push(snapshot));
  const reply = new Promise(resolve => requester.once('state-sync',resolve));
  requester.emit('request-state-sync',{recipient:other.id});
  const snapshot = await reply;
  const correlated = new Promise(resolve => requester.once('state-sync', (value, request) => resolve({value, request})));
  requester.emit('request-state-sync', 17);
  const tagged = await correlated;
  assert.equal(tagged.request,17,'only the requesting socket receives its request marker');
  assert.equal(tagged.value.photosList[0].rating,7);
  await new Promise((resolve,reject) => other.timeout(2000).emit('fixture-barrier', error => error ? reject(error) : resolve()));
  assert.equal(snapshot.photosList[0].rating,7);
  assert.equal(Object.hasOwn(snapshot,'library'),false);
  assert.doesNotMatch(JSON.stringify(snapshot),/SYNTHETIC_SECRET/);
  assert.deepEqual(receivedByOther,[],'another socket receives no broadcast');
  assert.deepEqual(calls,[],'request does not dispatch a mutation');
  assert.equal(JSON.stringify(state),before,'request does not change the state');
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

test('retired widget socket cannot change state while photo metadata still dispatches', async t => {
  const commands = [], listeners = [];
  const server = http.createServer(), io = new Server(server);
  loadSockets(async () => '')({io, state: {}, getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: async command => { commands.push(command); }});
  io.on('connection', socket => {
    listeners.push(socket.listenerCount('toggle-widget'));
    socket.on('fixture-barrier', acknowledge => setImmediate(acknowledge));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { reconnection: false });
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  client.emit('toggle-widget', {widgetName:'clock', visible:false});
  client.emit('report-photo-metadata', {url:'/fixture.jpg', orientation:'landscape', width:640, height:360});
  await new Promise((resolve, reject) => client.timeout(2000).emit('fixture-barrier', error => error ? reject(error) : resolve()));
  assert.deepEqual(listeners, [0]);
  assert.deepEqual(commands.map(command => command.type), ['report-photo-metadata']);
});

test('socket setup rejects a missing dispatcher before registering any listener', () => {
  const registrations = [];
  const io = { on: (...args) => registrations.push(args), emit() {} };
  assert.throws(() => loadSockets(async () => '')({
    io, state: {}, getLocalIpAddresses: () => [], port: 0
  }), /dispatcher.*required/i);
  assert.deepEqual(registrations, []);
});

test('category REST reports failed save and an identical retry persists', async t => {
  const {createActiveCategoryDispatcher}=require('./config/activeCategories.js');
  const state={currentCategory:'A'},saved=['A']; let fail=true;
  const dispatchCommand=createActiveCategoryDispatcher({
    dispatchCommand:async command=>{
      state.currentCategory=command.payload.categories;
      return {snapshot:{playback:{selectedCategories:[state.currentCategory]}},reducerResult:{effects:[{type:'refresh-active-feed'}]}};
    },
    save:categories=>{if(fail){fail=false;throw new Error('save unconfirmed');}saved.splice(0,saved.length,...categories);}
  });
  const routesPath=path.join(__dirname,'routes.js'),module={exports:{}},routesRequire=createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath,'utf8'),['module','require'],{filename:routesPath})(module,
    name=>name==='./services/googlePhotos.js'?{}:name==='./services/weather.js'?{}:routesRequire(name));
  const app=require('express')();app.use(require('express').json());
  module.exports({app,state,collections:{A:[],B:[]},dispatchCommand,getWeatherData:()=>null,setWeatherData:()=>{}});
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await new Promise(resolve=>server.once('listening',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/api/state/categories';
  const select=()=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({category:'B'})});
  const first=await select();assert.equal(first.status,500);
  assert.equal(state.currentCategory,'B');assert.deepEqual(saved,['A']);
  const second=await select();assert.equal(second.status,200);assert.deepEqual(saved,['B']);
});

test('obsolete mutation sockets cannot dispatch', async t => {
  const calls=[],registered=[],server=http.createServer(),io=new Server(server);
  loadSockets(async()=> '')({io,state:{},collections:{},getLocalIpAddresses:()=>[],port:0,
    dispatchCommand:async command=>{calls.push(command);}});
  io.on('connection',socket=>{
    registered.push(...['change-category','set-active-photo','trigger-recrawl','trigger-vision-analysis','add-category','delete-category','update-excluded-keywords','set-screensaver-active','update-keywords','update-pool-policy','update-feed-config','toggle-auto-location','update-manual-location','change-unrated-playback-weight','change-scale-mode','toggle-split-portrait','change-split-crop','rate-photo','set-photo-crop','set-photo-prevent-pairing','next-photo','prev-photo'].map(event=>socket.listenerCount(event)));
    socket.on('fixture-barrier',ack=>setImmediate(ack));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const client=connect('http://127.0.0.1:'+server.address().port,{reconnection:false});
  t.after(async()=>{client.disconnect();await new Promise(resolve=>io.close(resolve));});
  await new Promise((resolve,reject)=>{client.once('connect',resolve);client.once('connect_error',reject);});
  client.emit('change-category','B');
  client.emit('set-active-photo',{url:'fixture'});
  client.emit('trigger-recrawl',{categories:['fixture']});
  client.emit('trigger-vision-analysis',{categories:['fixture']});
  client.emit('add-category',{name:'fixture'});
  client.emit('delete-category',{name:'fixture'});
  client.emit('update-excluded-keywords',['fixture']);
  client.emit('set-screensaver-active',true);
  client.emit('update-keywords',{category:'fixture',keywords:['fixture']});
  client.emit('update-pool-policy',{name:'fixture',policy:{}});
  client.emit('update-feed-config',{category:'fixture',source:'fixture',config:{}});
  client.emit('toggle-auto-location',true);
  client.emit('update-manual-location',{city:'fixture'});
  client.emit('change-unrated-playback-weight',7);
  client.emit('change-scale-mode','contain');
  client.emit('toggle-split-portrait',true);
  client.emit('change-split-crop',60);
  client.emit('rate-photo',{url:'fixture',rating:7});
  client.emit('set-photo-crop',{url:'fixture',cropPercent:30});
  client.emit('set-photo-prevent-pairing',{url:'fixture',preventPairing:true});
  client.emit('next-photo');
  client.emit('prev-photo');
  await new Promise((resolve,reject)=>client.timeout(2000).emit('fixture-barrier',error=>error?reject(error):resolve()));
  assert.deepEqual(registered,Array(22).fill(0));assert.deepEqual(calls,[]);
});

test('previous-photo REST navigation still dispatches a sequential command', async t => {
  const calls=[], state={activePhoto:{url:'fixture-previous'}};
  const routesPath=path.join(__dirname,'routes.js'),module={exports:{}},routesRequire=createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath,'utf8'),['module','require'],{filename:routesPath})(module,
    name=>name==='./services/googlePhotos.js'?{}:name==='./services/weather.js'?{}:routesRequire(name));
  const app=require('express')();app.use(require('express').json());
  module.exports({app,state,collections:{},getWeatherData:()=>null,setWeatherData:()=>{},
    dispatchCommand:async command=>{calls.push(command);return {reducerResult:{events:[{type:'state-sync'}]}};}});
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await new Promise(resolve=>server.once('listening',resolve));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/photos/prev`,{method:'POST'});
  assert.equal(response.status,200);assert.equal((await response.json()).activePhoto.url,'fixture-previous');
  assert.deepEqual(calls,[{type:'advance-photo',payload:{direction:'prev',strategy:'sequence'}}]);
});

test('current REST job starts still submit the correct effect', async t => {
  const calls=[], routesPath=path.join(__dirname,'routes.js'),module={exports:{}},routesRequire=createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath,'utf8'),['module','require'],{filename:routesPath})(module,
    name=>name==='./services/googlePhotos.js'?{}:name==='./services/weather.js'?{}:routesRequire(name));
  const app=require('express')();app.use(require('express').json());
  module.exports({app,state:{},collections:{},getWeatherData:()=>null,setWeatherData:()=>{},
    dispatchCommand:async command=>{
      calls.push(command);
      const effect=command.type==='trigger-recrawl'?'start-recrawl-job':'start-vision-analysis-job';
      return {effectResults:[{effect:{type:effect},value:{job:{id:'fixture',status:'queued'},reused:false}}]};
    }});
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await new Promise(resolve=>server.once('listening',resolve));
  for(const name of ['recrawl','vision-analysis']) {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/jobs/'+name,
      {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({categories:['fixture']})});
    assert.equal(response.status,202);
    assert.equal((await response.json()).job.id,'fixture');
  }
  assert.deepEqual(calls.map(command=>command.type),['trigger-recrawl','trigger-vision-analysis']);
});

test('retired media-failure event cannot reach a notifier or dispatch', async t => {
  const notifications = [], commands = [];
  const server = http.createServer();
  const io = new Server(server);
  loadSockets(async () => '')({
    io, state: {}, getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: command => { commands.push(command); },
    notifyMediaFailure: (...args) => { notifications.push(args); }
  });
  let serverSocket;
  io.on('connection', socket => {
    serverSocket = socket;
    socket.on('fixture-barrier', acknowledge => setImmediate(acknowledge));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { reconnection: false });
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  assert.equal(serverSocket.listenerCount('report-media-failure'), 0);
  assert.equal(serverSocket.listenersAny().length, 0);
  client.emit('report-media-failure', { category: 'fixture', message: 'fixture', failedUrls: ['https://fixture.invalid/photo'] });
  await new Promise((resolve, reject) => client.timeout(2000).emit('fixture-barrier', error => error ? reject(error) : resolve()));
  assert.deepEqual(notifications, []);
  assert.deepEqual(commands, []);
});

test('viewport telemetry rejects invalid dimensions and ratios without broadcasting', async t => {
  const state = {};
  const server = http.createServer();
  const io = new Server(server);
  loadSockets(async () => '')({
    io, state, getLocalIpAddresses: () => [], port: 0,
    dispatchCommand: async () => {}, resolveTvDisplayInfo: async () => null
  });
  io.on('connection', socket => socket.on('fixture-barrier', acknowledge => setImmediate(acknowledge)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${server.address().port}`, { autoConnect: false, reconnection: false });
  t.after(async () => { client.disconnect(); await new Promise(resolve => io.close(resolve)); });
  const connected = new Promise((resolve, reject) => { client.once('state-sync', resolve); client.once('connect_error', reject); });
  client.connect(); await connected;
  const received = [];
  client.on('state-sync', snapshot => received.push(snapshot));
  client.emit('report-tv-viewport', { width: 'Infinity', height: 1080 });
  client.emit('report-tv-viewport', { width: '1e308', height: '1e-308' });
  client.emit('report-tv-viewport', { width: '1e-308', height: '1e308' });
  await new Promise((resolve, reject) => client.timeout(2000).emit('fixture-barrier', error => error ? reject(error) : resolve()));
  assert.equal(state.tvViewport, undefined);
  assert.deepEqual(received, []);
  const synced = new Promise(resolve => client.once('state-sync', resolve));
  client.emit('report-tv-viewport', { width: 1920, height: 1080 });
  await synced;
  assert.equal(state.tvViewport.width, 1920);
  assert.equal(state.tvViewport.height, 1080);
  assert.equal(state.tvViewport.aspectRatio, 1920 / 1080);
});

test('negotiated photo-list snapshots retain legacy and recovery behavior', async () => {
const {createStatePublisher} = require('./statePublisher');
const {publicSnapshot} = require('./domain/snapshot');
const photo = (id, rating = 7) => ({url:`/synthetic/${id}`,title:`Synthetic ${id}`,
  rating, source:'fixture', category:'fixture', isBroken:false});
const state = {photosList:[photo('a'), photo('b'), photo('a')],
  activePhoto:photo('a'), allowOpenAiFallback:false, theme:'one'};
const server = http.createServer(), io = new Server(server);
const publisher = createStatePublisher({io,readSnapshot:()=>publicSnapshot(state)});
const serverSockets = new Map();
io.on('connection', socket => { serverSockets.set(socket.id, socket); publisher.connect(socket); socket.on('request-state-sync', request => publisher.send(socket,request)); socket.on('fixture-barrier', acknowledge => acknowledge()); });
const seen = client => {
  const observations = [], recovered = [];
  let list, revision;
  client.on('disconnect', () => { list = undefined; revision = undefined; });
  client.on('state-sync', (packet, request) => {
    observations.push({packet, request});
    if (packet.photoListUnchanged === true && list && revision && revision === packet.photoListRevision) {
      recovered.push({...packet, photosList:list});
    } else if (packet.photoListUnchanged === true) {
      client.emit('request-state-sync', 91);
    } else if (Array.isArray(packet.photosList)) {
      list = packet.photosList; revision = packet.photoListRevision;
    } else { list = undefined; revision = undefined; }
  });
  return {observations, recovered, invalidate: () => { revision = 'deliberately-stale'; }};
};
const next = client => new Promise(resolve => client.once('state-sync', (packet, request) => resolve({packet,request})));
const barrier = client => client.timeout(2000).emitWithAck('fixture-barrier');


  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const old = connect(url, {autoConnect:false,reconnection:false});
  const modern = connect(url, {autoConnect:false,reconnection:false,auth:{compactPhotoList:1}});
  const modern2 = connect(url, {autoConnect:false,reconnection:false,auth:{compactPhotoList:1}});
  const oldSeen = seen(old), newSeen = seen(modern);
  try {
    let a = next(old), b = next(modern); old.connect(); modern.connect();
    assert.equal((await a).packet.photosList.length, 3);
    assert.equal((await b).packet.photosList.length, 3);

    a=next(old); b=next(modern); state.theme='two'; publisher.broadcast(publicSnapshot(state));
    const oldUpdate=(await a).packet, compactUpdate=(await b).packet;
    assert.equal(oldUpdate.photosList.length,3);
    assert.equal(Object.hasOwn(compactUpdate,'photosList'),false);
    assert.equal(newSeen.recovered.at(-1).photosList.length,3);
    assert.equal(newSeen.recovered.at(-1).theme,'two');
    const smallBytes=Buffer.byteLength(JSON.stringify(compactUpdate));
    const fullBytes=Buffer.byteLength(JSON.stringify(oldUpdate));
    assert.ok(smallBytes < fullBytes);

    // In-place metadata and ordering changes must send a fresh full list.
    state.photosList[1].rating=1; b=next(modern); publisher.broadcast(publicSnapshot(state));
    assert.equal((await b).packet.photosList[1].rating,1);
    [state.photosList[0],state.photosList[1]]=[state.photosList[1],state.photosList[0]];
    b=next(modern); publisher.broadcast(publicSnapshot(state));
    assert.equal((await b).packet.photosList[0].rating,1);

    // A missing baseline requests a full snapshot only for that socket.
    await Promise.all([barrier(modern),barrier(old)]);
    newSeen.invalidate(); const beforeOld=oldSeen.observations.length;
    b=next(modern); publisher.broadcast(publicSnapshot(state)); assert.equal(Object.hasOwn((await b).packet,'photosList'),false);
    await barrier(modern); await barrier(old);
    assert.equal(newSeen.observations.at(-1).request,91);
    assert.equal(newSeen.observations.at(-1).packet.photosList.length,3);
    assert.equal(oldSeen.observations.length,beforeOld+1);

    // A targeted newer list followed by a reverted broadcast must not reuse the older baseline.
    state.photosList[0].rating=3;
    b=next(modern); modern.emit('request-state-sync',77);
    assert.equal((await b).request,77);
    state.photosList[0].rating=1;
    b=next(modern); publisher.broadcast(publicSnapshot(state)); assert.equal((await b).packet.photosList[0].rating,1);

    // An unversioned full observation invalidates the compact baseline safely.
    b=next(modern); serverSockets.get(modern.id).emit('state-sync',publicSnapshot(state)); await b;
    b=next(modern); publisher.broadcast(publicSnapshot(state)); assert.equal(Object.hasOwn((await b).packet,'photosList'),false);
    await barrier(modern); assert.equal(newSeen.observations.at(-1).request,91);

    modern.disconnect(); await barrier(old);
    b=next(modern); modern.connect(); assert.equal((await b).packet.photosList.length,3);
    b=next(modern); publisher.broadcast(publicSnapshot(state));
    assert.equal(Object.hasOwn((await b).packet,'photosList'),false);

    // A second compact client receives its own full initial state, then compact updates.
    const secondSeen=seen(modern2); let c=next(modern2); modern2.connect();
    assert.equal((await c).packet.photosList.length,3);
    await Promise.all([barrier(modern),barrier(modern2),barrier(old)]);
    b=next(modern); c=next(modern2); publisher.broadcast(publicSnapshot(state));
    assert.equal(Object.hasOwn((await b).packet,'photosList'),false);
    assert.equal(Object.hasOwn((await c).packet,'photosList'),false);
    assert.equal(secondSeen.recovered.at(-1).photosList.length,3);

    // An invalid full-list observation is not a compact packet and cannot cause a resync loop.
    state.photosList=null; b=next(modern);
    publisher.broadcast({...publicSnapshot(state),photoListUnchanged:true});
    const invalid=await b;
    assert.equal(invalid.packet.photosList,null);
    assert.equal(Object.hasOwn(invalid.packet,'photoListUnchanged'),false);
    await Promise.all([barrier(modern),barrier(old)]);
    const requestedBefore=newSeen.observations.filter(item => item.request === 91).length;
    await barrier(modern);
    assert.equal(newSeen.observations.filter(item => item.request === 91).length,requestedBefore);

    // Use a large synthetic deck to compare serialized payloads, not physical wire traffic.
    state.photosList=Array.from({length:6427},(_,index)=>({
      ...photo(String(index)),url:`https://fixture.invalid/${index}/`+'x'.repeat(72),title:'Synthetic title '.repeat(3),
      author:'Fixture author',orientation:'landscape',width:1920,height:1080
    }));
    b=next(modern); publisher.broadcast(publicSnapshot(state)); assert.equal((await b).packet.photosList.length,6427);
    await Promise.all([barrier(modern),barrier(modern2),barrier(old)]);
    a=next(old); b=next(modern); publisher.broadcast(publicSnapshot(state));
    const largeFull=(await a).packet, largeCompact=(await b).packet;
    const largeFullBytes=Buffer.byteLength(JSON.stringify(largeFull));
    const largeCompactBytes=Buffer.byteLength(JSON.stringify(largeCompact));
    assert.ok(largeCompactBytes < largeFullBytes / 20);

    // If a broadcast throws after delivery, the next packet must be full.
    const to=io.to;
    io.to=function(target) {
      const operator=to.call(this,target), emit=operator.emit;
      operator.emit=function(...args) { emit.apply(this,args); throw new Error('fixture partial delivery'); };
      return operator;
    };
    b=next(modern);
    try { assert.throws(() => publisher.broadcast(publicSnapshot(state)), /fixture partial delivery/); }
    finally { io.to=to; }
    await b;
    b=next(modern); publisher.broadcast(publicSnapshot(state)); assert.equal((await b).packet.photosList.length,6427);
    await Promise.all([barrier(modern),barrier(modern2),barrier(old)]);

    // A failure after sending to legacy clients must not suppress the compact group.
    const except=io.except, beforeModern=newSeen.observations.length;
    io.except=function(target) {
      const operator=except.call(this,target), emit=operator.emit;
      operator.emit=function(...args) { emit.apply(this,args); throw new Error('fixture legacy delivery failure'); };
      return operator;
    };
    try { assert.throws(() => publisher.broadcast(publicSnapshot(state)), /fixture legacy delivery failure/); }
    finally { io.except=except; }
    await barrier(modern);
    assert.equal(newSeen.observations.length,beforeModern+1,'compact clients still receive an attempt');
    b=next(modern); publisher.broadcast(publicSnapshot(state)); assert.equal((await b).packet.photosList.length,6427);
    await Promise.all([barrier(modern),barrier(modern2),barrier(old)]);

  } finally {
    old.disconnect(); modern.disconnect(); modern2.disconnect(); await new Promise(resolve => io.close(resolve));
  }
});

test('configured socket and dispatcher share the negotiated snapshot publisher', async t => {
  const {createStatePublisher} = require('./statePublisher');
  const {publicSnapshot} = require('./domain/snapshot');
  const photo = {url:'/fixture.jpg',rating:7,title:'Fixture'};
  const state = {photosList:[photo],activePhoto:photo,currentCategory:'pool',config:{},widgets:{},
    searchKeywords:{pool:[]},feedConfigs:{},poolPolicies:{},excludedKeywords:[]};
  const collections = {pool:[photo]}, server = http.createServer(), io = new Server(server);
  const publisher = createStatePublisher({io,readSnapshot:()=>publicSnapshot(state)});
  const dispatcher = require('./domain/dispatch.js').createDomainDispatcher({
    state,collections,io,publishSnapshot:publisher.broadcast
  });
  loadSockets(async () => '')({io,state,getLocalIpAddresses:()=>[],port:0,statePublisher:publisher,
    dispatchCommand:dispatcher.dispatchCommand,broadcastStateSync:dispatcher.broadcastStateSync});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const modern = connect(url,{autoConnect:false,reconnection:false,auth:{compactPhotoList:1}});
  const old = connect(url,{autoConnect:false,reconnection:false});
  t.after(async () => { modern.disconnect(); old.disconnect(); await new Promise(resolve => io.close(resolve)); });
  const next = client => new Promise(resolve => client.once('state-sync',resolve));
  let modernPacket=next(modern), oldPacket=next(old); modern.connect(); old.connect();
  assert.equal((await modernPacket).photosList[0].rating,7);
  assert.equal((await oldPacket).photosList[0].rating,7);
  modernPacket=next(modern); oldPacket=next(old); dispatcher.broadcastStateSync();
  const compact=await modernPacket, full=await oldPacket;
  assert.equal(compact.photoListUnchanged,true);
  assert.equal(Object.hasOwn(compact,'photosList'),false);
  assert.equal(full.photosList[0].rating,7);
  modernPacket=next(modern); modern.emit('request-state-sync',42);
  assert.equal((await modernPacket).photosList[0].rating,7);
});

test('negotiated publisher preserves nullish send failures and attempts both groups', () => {
  const {createStatePublisher} = require('./statePublisher');
  const snapshot={photosList:[{url:'/fixture'}]}, compactPackets=[];
  let fail=true;
  const io={emit(){},except:()=>({emit:()=>{if(fail){fail=false;throw null;}}}),
    to:()=>({emit:(_event,packet)=>compactPackets.push(packet)})};
  const publisher=createStatePublisher({io,readSnapshot:()=>snapshot});
  const socket=(id,compact)=>({id,handshake:{auth:{compactPhotoList:compact ? 1 : 0}},
    on(){},join(){},leave(){},emit(){}});
  publisher.connect(socket('legacy',false)); publisher.connect(socket('compact',true));
  let caught=false,reason;
  try { publisher.broadcast(snapshot); } catch(error) { caught=true; reason=error; }
  assert.equal(caught,true); assert.equal(reason,null);
  assert.equal(compactPackets.length,1,'compact delivery is still attempted');
  publisher.broadcast(snapshot);
  assert.equal(Array.isArray(compactPackets[1].photosList),true,'next broadcast is full after any failure');
});
