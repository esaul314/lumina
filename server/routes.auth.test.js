const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');

const routesPath = path.join(__dirname, 'routes.js');
const callbackPath = '/api/auth/google/callback';
const stateCookieName = 'lumina_google_oauth_state';
const trustedRedirectUri = `https://photos.example.test${callbackPath}`;

function loadRoutes(googlePhotos) {
  const module = { exports: {} };
  const nativeRequire = createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath, 'utf8'), ['module', 'require'], { filename: routesPath })(
    module,
    name => name === './services/googlePhotos.js'
      ? googlePhotos
      : name === './services/weather.js' ? {} : nativeRequire(name)
  );
  return module.exports;
}

async function withAuthServer(run, {
  pickerReady = false,
  recoverMedia = async () => [{ id: 'safe-id', localStatus: 'missing' }],
  getPickerSessionImpl = async () => ({ mediaItemsSet: pickerReady }),
  configuredRedirectUri = trustedRedirectUri,
  providerConfigured = true,
  savedPicker = async () => ({ id: 'picker-session', pickerUri: 'https://photos.google.com/picker/session' }),
  now = () => Date.now(), externalCollections, externalReader, collections = {}, currentCategory = 'Scenic Nature', isManualCategory, captureCategories = false, stateOverrides = {}
} = {}) {
  const calls = { auth: [], exchanges: [], picker: 0, sandboxSyncs: 0, recoveries: [], recoveryEvents: [], googleReads: [], deletedSessions: [] };
  const googlePhotos = {
    getCachedMediaItems: options => { calls.googleReads.push(options); return []; },
    getGoogleAuthUrl(redirectUri, state) {
      calls.auth.push({ redirectUri, state });
      return providerConfigured
        ? `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ redirect_uri: redirectUri, state })}`
        : `/api/auth/google/sandbox-callback?redirect_uri=${encodeURIComponent(redirectUri)}`;
    },
    async exchangeGoogleCode(code, redirectUri) { calls.exchanges.push({ code, redirectUri }); },
    async createPickerSession() {
      calls.picker += 1;
      return { id: 'picker-session', pickerUri: 'https://photos.google.com/picker/session' };
    },
    async createPickerSessionUsingSavedAuthorization() { calls.picker += 1; return savedPicker(); },
    async syncGoogleAlbum() { calls.sandboxSyncs += 1; },
    async recoverSelectedGooglePhotosMedia(sessionId) { calls.recoveries.push(sessionId); return recoverMedia(sessionId); },
    async getPickerSession(...args) { return getPickerSessionImpl(...args); },
    async deletePickerSession(id) { calls.deletedSessions.push(id); }
  };
  const state = {
    currentCategory, photosList: [], activePhoto: null, widgets: {},
    searchKeywords: {}, feedConfigs: {}, poolPolicies: {}, excludedKeywords: [], manualLocation: {}, ...stateOverrides
  };
  const app = require('express')(), commands=[];
  let onConnection;
  const ioFixture = {
    on(event, handler) { if (event === 'connection') onConnection = handler; },
    emit(event, payload) { if (event === 'google-photos-recovery-result') calls.recoveryEvents.push(payload); }
  };
  const connect = () => {
    const handlers = new Map(), events = [];
    const socket = { connected: true, on: (event, handler) => handlers.set(event, handler), emit: (event, payload) => events.push({event, payload}) };
    onConnection(socket);
    return { socket, events, start: requestId => new Promise(resolve => handlers.get('google-photos-recovery-start')(requestId, resolve)) };
  };
  const dispatchFixture = async command => {
    commands.push(command);
    state.currentCategory = Array.isArray(command.payload.categories) ? command.payload.categories.join(',') : command.payload.categories;
    return { reducerResult: { events: [{ type: 'state-sync' }] } };
  };
  app.use(require('express').json());
  loadRoutes(googlePhotos)({
    app,
    state,
    collections,
    ...(externalReader || externalCollections ? { getExternalCollections: externalReader ?? (() => externalCollections) } : {}),
    ...(isManualCategory ? {isManualCategory} : {}),
    ...(captureCategories ? {dispatchCommand: dispatchFixture} : {}),
    getWeatherData: () => null,
    setWeatherData() {},
    io: ioFixture,
    port: 0,
    googleRedirectUri: configuredRedirectUri,
    now
  });
  const server = http.createServer(app);
  const intervalHandles = new Set();
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  global.setInterval = callback => {
    const handle = { callback };
    intervalHandles.add(handle);
    return handle;
  };
  global.clearInterval = handle => intervalHandles.delete(handle);

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    const request = (requestPath, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: address.port, path: requestPath,
        method, headers
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8')
        }));
      });
      req.once('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    await run({ request, calls, intervalHandles, commands, state, connect });
  } finally {
    intervalHandles.forEach(handle => global.clearInterval(handle));
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('HTTP state omits the internal library while preserving active public photos and settings', () => {
  const photo={url:'/api/google-photos/media/fixture',googleBaseUrl:'SYNTHETIC_SECRET',queryKeyword:'fixture-query',id:'fixture-id',rating:8};
  const library={collections:{pool:[{url:'internal-only'}]},externalCollections:{google:[photo]},photosList:[photo]};
  return withAuthServer(async ({request,state}) => {
    const response=await request('/api/state'); assert.equal(response.status,200);
    const snapshot=JSON.parse(response.body);
    assert.equal(Object.hasOwn(snapshot,'library'),false);
    assert.equal(Object.hasOwn(snapshot.photosList[0],'queryKeyword'),false);
    assert.equal(Object.hasOwn(snapshot.photosList[0],'id'),false);
    assert.equal(snapshot.photosList[0].rating,8);
    assert.equal(snapshot.config.theme,'fixture-theme');
    assert.doesNotMatch(response.body,/SYNTHETIC_SECRET|internal-only/);
    assert.equal(state.library,library);assert.equal(state.photosList[0].googleBaseUrl,'SYNTHETIC_SECRET');
  }, {stateOverrides:{library,photosList:[photo],config:{theme:'fixture-theme'}}});
});

const login = async request => {
  const response = await request('/api/auth/google/login', {
    Host: 'attacker.invalid', 'X-Forwarded-Host': 'forwarded-attacker.invalid',
    'X-Forwarded-Proto': 'http'
  });
  return { response, authUrl: new URL(response.headers.location, 'http://lumina.test'), cookie: response.headers['set-cookie']?.[0] || '' };
};
const getState = authUrl => authUrl.searchParams.get('state');
const getCookieValue = cookie => cookie.match(new RegExp(`^${stateCookieName}=([a-f0-9]+)`))?.[1] || '';
const cookieClear = response => response.headers['set-cookie']?.[0] || '';

test('Google login binds one-time state to the browser and uses the configured callback, never Host headers', () => withAuthServer(async f => {
  const { response, authUrl, cookie } = await login(f.request);
  const state = getState(authUrl);
  assert.equal(response.status, 302);
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.searchParams.get('redirect_uri'), trustedRedirectUri);
  assert.match(state || '', /^[a-f0-9]{64}$/);
  assert.equal(getCookieValue(cookie), state);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /Max-Age=600/);
  assert.deepEqual(f.calls.auth, [{ redirectUri: trustedRedirectUri, state }]);

  const callback = await f.request(`${callbackPath}?${new URLSearchParams({ code: 'one-use-code', state })}`, {
    Host: 'another-attacker.invalid', Cookie: `${stateCookieName}=${state}`
  });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.location, 'https://photos.google.com/picker/session/autoclose');
  assert.match(cookieClear(callback), /Max-Age=0/);
  assert.deepEqual(f.calls.exchanges, [{ code: 'one-use-code', redirectUri: trustedRedirectUri }]);
  assert.equal(f.calls.picker, 1);

  const replay = await f.request(`${callbackPath}?${new URLSearchParams({ code: 'replay-code', state })}`, {
    Cookie: `${stateCookieName}=${state}`
  });
  assert.equal(replay.status, 400);
  assert.match(replay.body, /already used/);
  assert.equal(f.calls.exchanges.length, 1);
  assert.equal(f.calls.picker, 1);
}));

test('missing, mismatched, malformed and expired state never reaches token exchange', () => withAuthServer(async f => {
  const { authUrl } = await login(f.request);
  const state = getState(authUrl);
  const cookie = `${stateCookieName}=${state}`;
  const cases = [
    { suffix: '', headers: { Cookie: cookie } },
    { suffix: `?${new URLSearchParams({ code: 'x', state: 'a'.repeat(64) })}`, headers: { Cookie: cookie } },
    { suffix: `?${new URLSearchParams({ code: 'x', state: 'not-a-token' })}`, headers: { Cookie: cookie } },
    { suffix: `?${new URLSearchParams({ code: 'x', state })}`, headers: {} }
  ];
  for (const { suffix, headers } of cases) {
    const response = await f.request(`${callbackPath}${suffix}`, headers);
    assert.equal(response.status, 400);
    assert.match(cookieClear(response), /Max-Age=0/);
  }
  assert.deepEqual(f.calls.exchanges, []);
  assert.equal(f.calls.picker, 0);
}));

test('expired pending state is rejected even if an old cookie is manually replayed', () => {
  let clock = 1_800_000_000_000;
  return withAuthServer(async f => {
    const { authUrl } = await login(f.request);
    const state = getState(authUrl);
    clock += 600_001;
    const response = await f.request(`${callbackPath}?${new URLSearchParams({ code: 'expired-code', state })}`, {
      Cookie: `${stateCookieName}=${state}`
    });
    assert.equal(response.status, 400);
    assert.match(response.body, /expired/);
    assert.deepEqual(f.calls.exchanges, []);
  }, { now: () => clock });
});

test('invalid trusted redirect configuration fails closed before creating a provider redirect', async () => {
  const invalidRedirectUris = [
    '',
    '/api/auth/google/callback',
    'ftp://photos.example.test/api/auth/google/callback',
    'http://photos.example.test/api/auth/google/callback',
    'https://photos.example.test/elsewhere',
    'https://user@photos.example.test/api/auth/google/callback',
    `${trustedRedirectUri}?next=/`,
    `${trustedRedirectUri}#callback`
  ];
  for (const configuredRedirectUri of invalidRedirectUris) {
    await withAuthServer(async f => {
      const response = await f.request('/api/auth/google/login', { Host: 'attacker.invalid' });
      assert.equal(response.status, 503);
      assert.match(response.body, /callback URI is not configured/);
      assert.equal(response.headers.location, undefined);
      assert.equal(response.headers['set-cookie'], undefined);
      assert.equal(f.calls.exchanges.length, 0);
    }, { configuredRedirectUri });
  }
});

test('loopback HTTP callback URLs remain available for local development without weakening remote callbacks', async () => {
  for (const configuredRedirectUri of [
    'http://localhost:5000/api/auth/google/callback',
    'http://127.0.0.1:5000/api/auth/google/callback',
    'http://[::1]:5000/api/auth/google/callback'
  ]) {
    await withAuthServer(async f => {
      const { response, authUrl, cookie } = await login(f.request);
      assert.equal(response.status, 302);
      assert.equal(authUrl.searchParams.get('redirect_uri'), configuredRedirectUri);
      assert.equal(getCookieValue(cookie), getState(authUrl));
      assert.doesNotMatch(cookie, /Secure/);
    }, { configuredRedirectUri });
  }
});

test('sandbox callback remains local and ignores untrusted Host redirect input', () => withAuthServer(async f => {
  const { response, authUrl, cookie } = await login(f.request);
  assert.equal(response.status, 302);
  assert.equal(authUrl.pathname, '/api/auth/google/sandbox-callback');
  assert.equal(authUrl.searchParams.has('state'), false);
  assert.equal(cookie, '');

  const sandbox = await f.request(`${authUrl.pathname}${authUrl.search}`, { Host: 'attacker.invalid' });
  assert.equal(sandbox.status, 302);
  assert.equal(sandbox.headers.location, '/?mode=remote&googleAuth=success');
  assert.deepEqual(f.calls.exchanges, [{ code: 'sandbox-code', redirectUri: '' }]);
  assert.equal(f.calls.sandboxSyncs, 1);
}, { configuredRedirectUri: '', providerConfigured: false }));

test('provider denial consumes a valid challenge without exchanging a code or starting a Picker session', () => withAuthServer(async f => {
  const { authUrl } = await login(f.request);
  const state = getState(authUrl);
  const denied = await f.request(`${callbackPath}?${new URLSearchParams({ error: 'access_denied', state })}`, {
    Cookie: `${stateCookieName}=${state}`
  });
  assert.equal(denied.status, 400);
  assert.match(denied.body, /authorization was not completed/);
  assert.deepEqual(f.calls.exchanges, []);
  assert.equal(f.calls.picker, 0);

  const pending = await login(f.request);
  const pendingState = getState(pending.authUrl);
  const missingCode = await f.request(`${callbackPath}?${new URLSearchParams({ state: pendingState })}`, {
    Cookie: `${stateCookieName}=${pendingState}`
  });
  assert.equal(missingCode.status, 400);
  assert.deepEqual(f.calls.exchanges, []);
}));

test('pending OAuth challenges are bounded and expired entries are retired on the next login', () => {
  let clock = 1_800_000_000_000;
  return withAuthServer(async f => {
  for (let index = 0; index < 256; index += 1) {
    const result = await f.request('/api/auth/google/login');
    assert.equal(result.status, 302);
  }
  const full = await f.request('/api/auth/google/login');
  assert.equal(full.status, 503);
  assert.equal(full.headers['set-cookie'], undefined);

  clock += 600_001;
  const recovered = await f.request('/api/auth/google/login');
  assert.equal(recovered.status, 302);
}, { now: () => clock });

});


test('Google Photos service carries OAuth state only in the real provider authorization URL', () => {
  const servicePath = path.join(__dirname, 'services/googlePhotos.js');
  const module = { exports: {} };
  const nativeRequire = createRequire(servicePath);
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-google-oauth-'));
  const oldCachePath = process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH;
  process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH = path.join(cacheRoot, 'cache.json');

  try {
    compileFunction(fs.readFileSync(servicePath, 'utf8'), ['module', 'require', '__dirname'], { filename: servicePath })(
      module,
      name => name === '../config/env.js'
        ? { readEnvVar: name => ({ GOOGLE_CLIENT_ID: 'test-client-id' })[name] || '', persistEnvVars() {} }
        : nativeRequire(name),
      path.dirname(servicePath)
    );
    const state = 'a'.repeat(64);
    const url = new URL(module.exports.getGoogleAuthUrl(trustedRedirectUri, state));
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('client_id'), 'test-client-id');
    assert.equal(url.searchParams.get('redirect_uri'), trustedRedirectUri);
    assert.equal(url.searchParams.get('state'), state);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly');
  } finally {
    if (oldCachePath === undefined) delete process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH;
    else process.env.LUMINA_GOOGLE_PHOTOS_CACHE_PATH = oldCachePath;
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  }
});


test('saved authorization starts Picker only on explicit POST and schedules existing sync', () => withAuthServer(async f => {
  const noPost = await f.request('/api/auth/google/picker');
  assert.equal(noPost.status,404); assert.equal(f.calls.picker,0);
  const result = await f.request('/api/auth/google/picker', {}, 'POST');
  assert.equal(result.status,303);
  assert.equal(result.headers.location,'https://photos.google.com/picker/session/autoclose');
  assert.equal(f.calls.picker,1); assert.equal(f.intervalHandles.size,1);
}));

const recoveryRequest = '11111111-1111-4111-8111-111111111111';
test('recovery is delivered only to the initiating socket', () => withAuthServer(async f => {
  const first = f.connect(), second = f.connect();
  const result = await first.start(recoveryRequest);
  assert.equal(result.ok, true); assert.match(result.pickerUrl, /autoclose$/);
  assert.equal(f.calls.picker,1); assert.equal(f.intervalHandles.size,1);
  await [...f.intervalHandles][0].callback();
  assert.deepEqual(f.calls.recoveries,['picker-session']); assert.equal(f.calls.sandboxSyncs,0);
  assert.deepEqual(first.events,[{event:'google-photos-recovery-result', payload:{requestId:recoveryRequest,ok:true,items:[{index:1,filename:'fixture.jpg',localStatus:'missing'}]}}]);
  assert.deepEqual(second.events,[]); assert.deepEqual(f.calls.recoveryEvents,[]);
},{pickerReady:true,recoverMedia:async()=>[{id:'safe-id',filename:'fixture.jpg',localStatus:'missing'}]}));

test('disconnect while Picker session is being created prevents recovery', () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  return withAuthServer(async f => {
    const client=f.connect(); void client.start(recoveryRequest);
    client.socket.connected=false;
    release({id:'picker-session',pickerUri:'https://photos.google.com/picker/session'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.deletedSessions,['picker-session']);
    assert.equal(f.intervalHandles.size,0); assert.deepEqual(f.calls.recoveries,[]); assert.deepEqual(client.events,[]);
  },{savedPicker:()=>pending});
});

test('recovery failure is private and excludes provider details', () => withAuthServer(async f => {
  const first=f.connect(), second=f.connect(); await first.start(recoveryRequest);
  await [...f.intervalHandles][0].callback();
  assert.equal(first.events[0].payload.ok,false); assert.equal(first.events[0].payload.requestId,recoveryRequest);
  assert.match(first.events[0].payload.message,/could not be confirmed/);
  assert.doesNotMatch(JSON.stringify(first.events),/PRIVATE|fixture secret/); assert.deepEqual(second.events,[]);
},{pickerReady:true,recoverMedia:async()=>{throw new Error('PRIVATE provider detail');}}));

test('overlapping Picker poll ticks cannot run concurrent recovery workers', () => {
  let release, checks = 0;
  const barrier = new Promise(resolve => { release = resolve; });
  return withAuthServer(async f => {
    const first=f.connect(); await first.start(recoveryRequest);
    const tick = [...f.intervalHandles][0].callback;
    const pending = tick(), overlapping = tick();
    await Promise.resolve(); assert.equal(checks,1); release();
    await Promise.all([pending,overlapping]); assert.deepEqual(f.calls.recoveries,['picker-session']);
  },{getPickerSessionImpl:async()=>{checks++;await barrier;return {mediaItemsSet:true};}});
});

test('stalled Picker requests time out and late completion cannot trigger writes', async () => {
  for (const recovery of [false, true]) {
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const realNow = Date.now;
    let clock = 1000;
    Date.now = () => clock;
    try {
      await withAuthServer(async f => {
        const client = f.connect();
        if (recovery) await client.start(recoveryRequest);
        else await f.request('/api/auth/google/picker', {}, 'POST');
        const tick = [...f.intervalHandles][0].callback;
        const pending = tick(); clock += 300001; await tick();
        assert.equal(f.intervalHandles.size, 0);
        if (recovery) assert.match(client.events[0].payload.message, /timed out/);
        release({ mediaItemsSet: true }); await pending;
        assert.equal(f.calls.sandboxSyncs, 0); assert.equal(f.calls.recoveries.length, 0);
      }, { getPickerSessionImpl: () => barrier });
    } finally { Date.now = realNow; }
  }
});

test('real Socket.IO clients receive only their own recovery result', {timeout:12000}, async () => {
  const app = require('express')(), server = http.createServer(app);
  const {Server} = require('socket.io');
  const {io: connect} = require('../client/node_modules/socket.io-client');
  const io = new Server(server);
  let sequence = 0;
  const google = {
    createPickerSessionUsingSavedAuthorization: async () => ({id:`session-${++sequence}`,pickerUri:'https://photos.google.com/picker/session'}),
    getPickerSession: async () => ({mediaItemsSet:true}),
    recoverSelectedGooglePhotosMedia: async id => [{id,filename:`${id}.jpg`,localStatus:'nonempty'}],
    deletePickerSession: async () => {}, getCachedMediaItems: () => []
  };
  loadRoutes(google)({app,io,state:{currentCategory:'Scenic',photosList:[],widgets:{},searchKeywords:{},feedConfigs:{},poolPolicies:{},excludedKeywords:[],manualLocation:{}},collections:{},getWeatherData:()=>null,setWeatherData(){},port:0});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}`;
  const a=connect(url,{transports:['websocket']}), b=connect(url,{transports:['websocket']});
  const connected = socket => new Promise((resolve,reject) => { socket.once('connect',resolve); socket.once('connect_error',reject); });
  try {
    await Promise.all([connected(a),connected(b)]);
    const seenA=[],seenB=[];
    a.on('google-photos-recovery-result', data=>seenA.push(data));
    b.on('google-photos-recovery-result', data=>seenB.push(data));
    const idA='11111111-1111-4111-8111-111111111111', idB='22222222-2222-4222-8222-222222222222';
    const start=(socket,id)=>new Promise((resolve,reject)=>socket.timeout(2000).emit('google-photos-recovery-start',id,(err,data)=>err?reject(err):resolve(data)));
    assert.equal((await start(a,idA)).ok,true); assert.equal((await start(b,idB)).ok,true);
    await new Promise(resolve=>setTimeout(resolve,3500));
    assert.equal(seenA.length,1); assert.equal(seenB.length,1);
    assert.equal(seenA[0].requestId,idA); assert.equal(seenB[0].requestId,idB);
    assert.equal(seenA[0].items[0].filename,'session-1.jpg'); assert.equal(seenB[0].items[0].filename,'session-2.jpg');
  } finally {
    a.disconnect(); b.disconnect(); await new Promise(resolve=>io.close(resolve));
  }
});

test('saved Picker rejects untrusted redirect and provider failure without leaking details', async () => {
  for (const savedPicker of [
    async()=>({id:'valid',pickerUri:'https://photos.google.com.evil.test/picker/x'}),
    async()=>({id:'valid',pickerUri:'http://photos.google.com/picker/x'}),
    async()=>({id:'valid',pickerUri:'https://user@photos.google.com/picker/x'}),
    async()=>({id:'valid',pickerUri:'https://photos.google.com/picker/x?next=evil'}),
    async()=>({id:'valid',pickerUri:'https://photos.google.com/'}),
    async()=>{throw new Error('fixture secret');}
  ]) {
    await withAuthServer(async f=>{
      const result=await f.request('/api/auth/google/picker',{},'POST');
      assert.equal(result.status,503);assert.equal(result.headers.location,undefined);
      assert.doesNotMatch(result.body,/fixture secret/);assert.equal(f.intervalHandles.size,0);
    },{savedPicker});
  }
});


test('saved Picker accepts a trusted Google Photos non-root path without assuming its layout',()=>withAuthServer(async f=>{
  const result=await f.request('/api/auth/google/picker',{},'POST');
  assert.equal(result.status,303);
  assert.equal(result.headers.location,'https://photos.google.com/other/layout/session/autoclose');
  assert.equal(f.intervalHandles.size,1);
},{savedPicker:async()=>({id:'fixture-session',pickerUri:'https://photos.google.com/other/layout/session'})}));


test('photo route honors registered external feed and does not substitute a local photo for an empty one', async () => {
  const name='manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  const local={Scenic:[{url:'local-fixture',title:'Local',rating:8}]};
  const external={ [name]:[{url:'manual-fixture',title:'External',rating:8}] };
  await withAuthServer(async ({request})=>{
    let response=await request('/api/photos');
    assert.equal(response.status,200);assert.equal(JSON.parse(response.body)[0].url,'manual-fixture');
    external[name]=[];
    response=await request('/api/photos');
    assert.equal(response.status,200);assert.deepEqual(JSON.parse(response.body),[]);
  },{collections:local,externalCollections:external,currentCategory:name});
});

test('legacy Google empty-feed fallback remains unchanged when no external owner is supplied', async () => {
  await withAuthServer(async ({request})=>{
    const response=await request('/api/photos');
    assert.equal(response.status,200);assert.equal(JSON.parse(response.body)[0].url,'local-fixture');
  },{collections:{Scenic:[{url:'local-fixture',title:'Local',rating:8}]},currentCategory:'Google Photos'});
});


test('unavailable external owner is reported without falling back or leaking its error', async () => {
  for (const externalReader of [() => { throw new Error('PRIVATE-OWNER-DETAIL'); }, () => null]) {
    await withAuthServer(async ({request})=>{
      const response=await request('/api/photos');
      assert.equal(response.status,500); assert(!response.body.includes('PRIVATE-OWNER-DETAIL'));
      assert(!response.body.includes('local-fixture'));
    },{collections:{Scenic:[{url:'local-fixture',title:'Local',rating:8}]},
      currentCategory:'manual:75f2a975-826c-4cb2-8813-f30c94ff7031',externalReader});
  }
});

test('display read of current manual category leaves the selection untouched', async () => {
  const manual='manual:75f2a975-826c-4cb2-8813-f30c94ff7031';
  await withAuthServer(async ({request,commands}) => {
    const response=await request('/api/photos?category='+encodeURIComponent(manual));
    assert.equal(response.status,200);assert.equal(commands.length,0);
  },{collections:{Scenic:[{url:'local',rating:8}]},currentCategory:manual,
    isManualCategory:value=>value===manual,captureCategories:true});
});


test('photo GET projects requested categories without dispatch or state changes', async () => {
  const collections = { A: [{url:'photo-a',rating:8}], B: [{url:'photo-b',rating:8}] };
  for (const captureCategories of [false,true]) {
    await withAuthServer(async ({request,commands,state,calls}) => {
      const before=structuredClone(state);
      const response=await request('/api/photos?category=B');
      assert.equal(response.status,200);
      assert.deepEqual(JSON.parse(response.body).map(photo=>photo.url),['photo-b']);
      assert.equal(commands.length,0);assert.deepEqual(state,before);
      assert.ok(calls.googleReads.length > 0 && calls.googleReads.every(options=>options?.readOnly===true));
      const current=await request('/api/photos');
      assert.deepEqual(JSON.parse(current.body).map(photo=>photo.url),['photo-a']);
      if (captureCategories) {
        const selected=await request('/api/state/categories',{'Content-Type':'application/json'},'POST',{categories:'B'});
        assert.equal(selected.status,200);assert.equal(commands.length,1);assert.equal(state.currentCategory,'B');
      }
    },{collections,currentCategory:'A',captureCategories});
  }
});

test('photo GET requests a manual projection and never substitutes local for an unknown manual feed', async () => {
  const manual='manual:75f2a975-826c-4cb2-8813-f30c94ff7031',missing='manual:75f2a975-826c-4cb2-8813-f30c94ff7032';
  const seen=[];
  const externalReader=options=>{seen.push(options);return {[manual]:[{url:'manual-photo',rating:8}]};};
  await withAuthServer(async ({request,commands,state}) => {
    const before=structuredClone(state);
    let response=await request('/api/photos?category='+encodeURIComponent(manual));
    assert.equal(response.status,200);assert.deepEqual(JSON.parse(response.body).map(photo=>photo.url),['manual-photo']);
    assert.ok(seen.some(options=>options?.requestedCategories===manual && options.readOnly===true));
    response=await request('/api/photos?category='+encodeURIComponent(missing));
    assert.equal(response.status,200);assert.deepEqual(JSON.parse(response.body),[]);
    response=await request('/api/photos?category='+encodeURIComponent('A,'+missing));
    assert.equal(response.status,200);assert.deepEqual(JSON.parse(response.body),[]);
    assert.equal(commands.length,0);assert.deepEqual(state,before);
  },{collections:{A:[{url:'local-photo',rating:8}]},currentCategory:'A',externalReader,
    isManualCategory:value=>value.startsWith('manual:'),captureCategories:true});
});
