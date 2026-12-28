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
const fixtureReviewItem = {id:'fixture-id',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/fixture',mimeType:'image/jpeg'}};
const fixtureReviewReceipt = (preview,item=fixtureReviewItem) => ({id:'fixture-id',providerDigest:require('node:crypto').createHash('sha256').update(JSON.stringify(item)).digest('hex'),previewDigest:require('node:crypto').createHash('sha256').update(Buffer.isBuffer(preview)?preview:Buffer.alloc(0)).digest('hex')});
const fixtureReferenceInventory = callback => callback({status:'available',complete:true,googleIds:[],localIds:[]},
  {list:()=>({complete:true,feeds:[]}),read:()=>null});

function loadRoutes(googlePhotos, logger = console) {
  const module = { exports: {} };
  const nativeRequire = createRequire(routesPath);
  compileFunction(fs.readFileSync(routesPath, 'utf8'), ['module', 'require', 'console'], { filename: routesPath })(
    module,
    name => name === './services/googlePhotos.js'
      ? googlePhotos
      : name === './services/weather.js' ? {} : nativeRequire(name),
    logger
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
  exchangeImpl, pickerImpl, retryTokenSaveImpl, authUrlImpl, syncImpl, deletePickerSessionImpl = async () => {}, referenceInventory = fixtureReferenceInventory, realAccessBoundary = false, logger = console,
  reviewPreview = async (_session, index) => ({index,total:1,preview:Buffer.from('synthetic-image')}),
  reviewReceipt = result => fixtureReviewReceipt(result.preview,result.item ?? fixtureReviewItem),
  reviewComment = photo => ({key:`google:${photo.url.split('/').pop()}`,comment:'PRIVATE_NOTE',precondition:'exact-comment-v1'}),
  reviewGoogle = () => ({cache:null,media:{status:'absent'}}),
  reviewLocalPreview = async () => Buffer.from('fixture-local'), reviewEmitLocalDigest = true,
  reviewDelete = async () => true,
  reviewAssociate = item => ({id:item.id}), reviewDownload = async () => {},
  reviewPending = () => ({pending:false}), reviewResolve = id => ({id}), reviewLocalIds = () => new Set(),
  reviewBatch = async (_session,options) => options.observeSelected([fixtureReviewItem]),
  reviewBatchAppend = items => ({rows:items,reviewIndexes:[],nonPhotos:0}), reviewKeys = () => new Set(),
  reviewRecoveryIds = () => new Set(), reviewFileStatus = () => 'unavailable',
  now = () => Date.now(), externalCollections, externalReader, broadcastImpl, googleRows = () => [], collections = {}, currentCategory = 'Scenic Nature', isManualCategory, captureCategories = false, stateOverrides = {}, readLocalPoolExport, readSavedPhotoNotes
} = {}) {
  const calls = { auth: [], exchanges: [], picker: 0, sandboxSyncs: 0, syncOptions: [], importEvents: [], recoveries: [], recoveryOptions: [], recoveryEvents: [], googleReads: [], deletedSessions: [], reviewDeletes: [], reviewAssociations: [], pendingReads: [], pendingResolutions: [], reviewBatchAppends: [], reviewBatches: [], reviewDownloads: [], reviewPreviews: [], reviewComments: [], reviewGoogle: [] };
  let authEpoch = 0;
  const googlePhotos = {
    getGoogleAuthorizationEpoch: () => authEpoch,
    ...(({getGooglePhotoMediaItemId,buildGooglePhotoProxyUrl})=>({getGooglePhotoMediaItemId,buildGooglePhotoProxyUrl}))(require('./services/googlePhotosCache.js')),
    getPendingSourceReview(id) { calls.pendingReads.push(id); return reviewPending(id); },
    observeGoogleReviewOwners(id) { return reviewGoogle(id); },
    resolvePendingSourceReview(id,epoch,revision,choice) { calls.pendingResolutions.push({id,epoch,revision,choice}); return reviewResolve(id,epoch,revision,choice); },
    getCachedMediaItems: options => { calls.googleReads.push(options); return googleRows(options); },
    getRecoveryReviewCacheIds: () => reviewRecoveryIds(),
    inspectLocalMedia: id => reviewFileStatus(id),
    getGoogleAuthUrl(redirectUri, state) {
      calls.auth.push({ redirectUri, state });
      if (authUrlImpl) return authUrlImpl(redirectUri, state);
      return providerConfigured
        ? `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ redirect_uri: redirectUri, state })}`
        : `/api/auth/google/sandbox-callback?redirect_uri=${encodeURIComponent(redirectUri)}`;
    },
    async exchangeGoogleCode(code, redirectUri) { authEpoch++; calls.exchanges.push({ code, redirectUri }); const result=exchangeImpl ? await exchangeImpl(code,redirectUri) : undefined; return result === undefined ? {accessToken:'fixture-access',refreshToken:'fixture-refresh'} : result; },
    retryGoogleRefreshTokenSave() { return retryTokenSaveImpl?.(); },
    async createPickerSession(options) {
      calls.picker += 1;
      return pickerImpl ? pickerImpl(options) : { id: 'picker-session', pickerUri: 'https://photos.google.com/picker/session' };
    },
    async createPickerSessionUsingSavedAuthorization(options) { calls.picker += 1; return savedPicker(options); },
    async syncGoogleAlbum(_session, options) { calls.sandboxSyncs += 1; calls.syncOptions.push(options); return syncImpl?.(); },
    async recoverSelectedGooglePhotosMedia(sessionId,options) { calls.recoveries.push(sessionId); calls.recoveryOptions.push(options); return recoverMedia(sessionId,options); },
    async getPickerSession(...args) { return getPickerSessionImpl(...args); },
    async getPickerReviewPreview(sessionId,index,options) { calls.reviewPreviews.push({sessionId,index,signal:options.signal}); const result=await reviewPreview(sessionId,index,options); options.observeSelected(reviewReceipt(result),result.item ?? fixtureReviewItem,result.preview); return result; },
    associateReviewedExistingMediaItem(item,sessionId,epoch,row,digest,options) { calls.reviewAssociations.push({id:item.id,sessionId,epoch,row,digest}); return reviewAssociate(item,sessionId,epoch,row,digest,options); },
    async withPickerReviewItems(sessionId,options) { calls.reviewBatches.push({sessionId,signal:options.signal}); return reviewBatch(sessionId,options); },
    appendReviewedNewMediaItems(items,sessionId,epoch,protectedIds) { calls.reviewBatchAppends.push({items,sessionId,epoch,protectedIds}); return reviewBatchAppend(items,sessionId,epoch,protectedIds); },
    async downloadSyncMediaItems(items,priority,options) { calls.reviewDownloads.push({items,priority,options}); return reviewDownload(items,priority,options); },
    async fetchLocalReviewThumbnail(id,options) { const result=await reviewLocalPreview(id,options); if (reviewEmitLocalDigest) options.observeInput?.(require('node:crypto').createHash('sha256').update(result).digest('hex')); return result; },
    async deletePickerSession(id) { calls.deletedSessions.push(id); return deletePickerSessionImpl(id); },
    async deletePickerReviewSession(id,epoch) { calls.reviewDeletes.push({id,epoch}); return reviewDelete(id,epoch); }
  };
  const state = {
    currentCategory, photosList: [], activePhoto: null, widgets: {},
    searchKeywords: {}, feedConfigs: {}, poolPolicies: {}, excludedKeywords: [], manualLocation: {}, ...stateOverrides
  };
  const app = require('express')(), commands=[];
  let onConnection;
  const ioFixture = {
    on(event, handler) { if (event === 'connection') onConnection = handler; },
    emit(event, payload) { if (event === 'google-photos-recovery-result') calls.recoveryEvents.push(payload); if (event === 'google-photos-import-result') calls.importEvents.push(payload); }
  };
  const connect = () => {
    const handlers = new Map(), events = [];
    const socket = { connected: true, on: (event, handler) => handlers.set(event, handler), emit: (event, payload) => events.push({event, payload}) };
    onConnection(socket);
    const invoke = (name, ...args) => handlers.get(name)(...args);
    return {
      socket, events, invoke,
      start: requestId => new Promise(resolve => invoke('google-photos-recovery-start',requestId,resolve)),
      startReview: requestId => new Promise(resolve => invoke('google-photos-review-start',requestId,resolve)),
      previewReview: (requestId,index) => new Promise(resolve => invoke('google-photos-review-preview',requestId,index,resolve)),
      scanRecovery: requestId => new Promise(resolve => invoke('google-photos-review-find-missing',requestId,resolve)),
      previewRecoveryMatch: (requestId,index) => new Promise(resolve => invoke('google-photos-review-preview-match',requestId,index,resolve)),
      confirmExisting: (requestId,index,missing=false) => new Promise(resolve => invoke('google-photos-review-confirm-existing',requestId,index,missing,resolve)),
      confirmNewBatch: (requestId,options) => new Promise(resolve => options === undefined
        ? invoke('google-photos-review-confirm-new-batch',requestId,resolve)
        : invoke('google-photos-review-confirm-new-batch',requestId,options,resolve)),
      cancelReview: requestId => new Promise(resolve => invoke('google-photos-review-cancel',requestId,resolve)),
      disconnect: () => { socket.connected = false; invoke('disconnect'); }
    };
  };
  const dispatchFixture = async command => {
    commands.push(command);
    state.currentCategory = Array.isArray(command.payload.categories) ? command.payload.categories.join(',') : command.payload.categories;
    return { reducerResult: { events: [{ type: 'state-sync' }] } };
  };
  let server;
  if (realAccessBoundary) app.use(require('./accessBoundary.js').createAccessBoundary({ getPort: () => server.address().port }).middleware);
  app.use(require('express').json());
  server = http.createServer(app);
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
    const origin = 'http://127.0.0.1:' + address.port;
    loadRoutes(googlePhotos, logger)({
      app,
      state,
      collections,
      ...(externalReader || externalCollections ? { getExternalCollections: externalReader ?? (() => externalCollections) } : {}),
      ...(broadcastImpl ? {broadcastStateSync:broadcastImpl} : {}),
      ...(isManualCategory ? {isManualCategory} : {}),
      ...(referenceInventory ? {withManualReferenceInventory:referenceInventory} : {}),
      ...(readLocalPoolExport ? {readLocalPoolExport} : {}),
      ...(readSavedPhotoNotes ? {readSavedPhotoNotes} : {}),
      readPhotoCommentForReview: photo => { calls.reviewComments.push(photo); return reviewComment(photo); },
      readPhotoCommentKeysForReview: () => reviewKeys(),
      readLocalGoogleIdsForReview: () => reviewLocalIds(),
      readGoogleForReview: id => { calls.reviewGoogle.push(id); return reviewGoogle(id); },
      ...(captureCategories ? {dispatchCommand: dispatchFixture} : {}),
      getWeatherData: () => null,
      setWeatherData() {},
      io: ioFixture,
      port: 0,
      googleRedirectUri: typeof configuredRedirectUri === 'function' ? configuredRedirectUri(origin) : configuredRedirectUri,
      now
    });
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
    await run({ request, calls, intervalHandles, commands, state, connect, changeCredentials: () => authEpoch++, origin });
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

const login = async (request, origin = new URL(trustedRedirectUri).origin) => {
  const response = await request('/api/auth/google/login', {
    Origin: origin, Host: 'attacker.invalid', 'X-Forwarded-Host': 'forwarded-attacker.invalid',
    'X-Forwarded-Proto': 'http'
  }, 'POST');
  return { response, authUrl: new URL(response.headers.location, 'http://lumina.test'), cookie: response.headers['set-cookie']?.[0] || '' };
};
const getState = authUrl => authUrl.searchParams.get('state');
const getCookieValue = cookie => cookie.match(new RegExp(`^${stateCookieName}=([a-f0-9]+)`))?.[1] || '';

// Compile the real service with disposable adapters; no Google traffic or disk writes.
function syntheticGoogleExchange(fetchResponse, persistEnvVars = () => assert.fail('unexpected fixture credential write'), sharpImpl = { concurrency() {}, cache() {} }, fsImpl, cachePath = '/synthetic/google-cache.json', fixtureEnv = {}, credentialOverrides = {}) {
  const serviceLogs = [];
  const servicePath = path.join(__dirname, 'services/googlePhotos.js');
  const nativeRequire = createRequire(servicePath);
  const module = { exports: {} };
  const fakeConsole = { log() {}, warn() {}, error: (...args) => serviceLogs.push(args) };
  const fakeFs = fsImpl ?? { existsSync: () => true, mkdirSync: () => assert.fail('unexpected fixture write') };
  const fakeSharp = sharpImpl;
  const fakeEnv = {
    readEnvVar: key => ({ GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret', GOOGLE_REFRESH_TOKEN: 'fixture-old', ...credentialOverrides })[key] || '',
    persistEnvVars
  };
  const fixtureRequire = name => name === 'fs' ? fakeFs : name === 'sharp' ? fakeSharp
    : name === '../config/env.js' ? fakeEnv : nativeRequire(name);
  compileFunction(fs.readFileSync(servicePath, 'utf8'), ['module', 'require', '__dirname', 'process', 'fetch', 'console', 'setTimeout', 'clearTimeout'], { filename: servicePath })(
    module, fixtureRequire, path.dirname(servicePath),
    { env: { NODE_ENV: 'test', LUMINA_GOOGLE_PHOTOS_CACHE_PATH: cachePath, ...fixtureEnv } },
    fetchResponse, fakeConsole, setTimeout, clearTimeout
  );
  return { service: module.exports, serviceLogs };
}

test('assembled Google callback and exchange do not leak provider failure details', async () => {
  const sentinel = 'SYNTHETIC_TOKEN_HEADER.payload.signature';
  const routeLogs = [], serviceErrors = [];
  let providerCalls = 0;
  const { service, serviceLogs } = syntheticGoogleExchange(async () => {
    providerCalls++;
    return { ok: false, status: 400, text: async () => sentinel };
  });
  const logger = { ...console, error: (...args) => routeLogs.push(args) };
  await withAuthServer(async ({ request, calls }) => {
    const { authUrl, cookie } = await login(request);
    const result = await request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) }), { Cookie: cookie });
    assert.equal(result.status, 500);
    assert.equal(calls.picker, 0);
    assert.equal(providerCalls, 1);
    assert.equal(serviceErrors.length, 1);
    assert.doesNotMatch(serviceErrors[0].message, /SYNTHETIC_TOKEN/);
    assert.doesNotMatch(JSON.stringify(serviceLogs), /SYNTHETIC_TOKEN/);
    assert.doesNotMatch(JSON.stringify(routeLogs), /SYNTHETIC_TOKEN/);
    assert.doesNotMatch(result.body, /SYNTHETIC_TOKEN/);
    assert.equal(result.headers['set-cookie'], undefined);
    const replay = await request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) }), { Cookie: cookie });
    assert.equal(replay.status, 400);
    assert.equal(providerCalls, 1);
  }, {
    logger,
    exchangeImpl: async () => {
      try { return await service.exchangeGoogleCode('synthetic-code', trustedRedirectUri); }
      catch (error) { serviceErrors.push(error); throw error; }
    }
  });
});

test('assembled callback rejects an unpaired grant and preserves saved authorization', async () => {
  const sentinel = 'SYNTHETIC_PRIVATE_ACCESS';
  let providerCalls = 0, writes = 0;
  const { service, serviceLogs } = syntheticGoogleExchange(async (url, options) => {
    providerCalls++;
    if (url === 'https://oauth2.googleapis.com/token') {
      const fields = new URLSearchParams(options.body);
      if (fields.get('grant_type') === 'authorization_code') {
        return { ok: true, json: async () => ({ access_token: sentinel, expires_in: 3600 }) };
      }
      assert.equal(fields.get('grant_type'), 'refresh_token');
      assert.equal(fields.get('refresh_token'), 'fixture-old');
      return { ok: true, json: async () => ({ access_token: 'fixture-old-access', expires_in: 3600 }) };
    }
    assert.equal(url, 'https://photospicker.googleapis.com/v1/sessions');
    assert.equal(options.headers.Authorization, 'Bearer fixture-old-access');
    return { ok: true, json: async () => ({ id: 'old-picker', pickerUri: 'https://photos.google.com/picker/old' }) };
  }, () => { writes++; });
  const routeLogs = [];
  await withAuthServer(async ({ request, calls }) => {
    const { authUrl, cookie } = await login(request);
    const path = callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) });
    const result = await request(path, { Cookie: cookie });
    assert.equal(result.status, 409);
    assert.match(result.body, /No new authorization was saved/);
    assert.match(result.body, /saved authorization/);
    assert.equal(calls.picker, 0);
    assert.equal(providerCalls, 1);
    assert.equal(writes, 0);
    assert.equal(service.isAuthenticated(), false);
    assert.doesNotMatch(result.body, /SYNTHETIC_PRIVATE_ACCESS|fixture-old/);
    assert.doesNotMatch(JSON.stringify(serviceLogs), /SYNTHETIC_PRIVATE_ACCESS|fixture-old/);
    assert.doesNotMatch(JSON.stringify(routeLogs), /SYNTHETIC_PRIVATE_ACCESS|fixture-old/);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal((await request(path, { Cookie: cookie })).status, 400);
    assert.equal(providerCalls, 1);
    const savedPicker = await request('/api/auth/google/picker', {}, 'POST');
    assert.equal(savedPicker.status, 303);
    assert.equal(calls.picker, 1);
    assert.equal(providerCalls, 3);
    assert.equal(writes, 0);
  }, {
    logger: { ...console, error: (...args) => routeLogs.push(args) },
    exchangeImpl: () => service.exchangeGoogleCode('synthetic-code', trustedRedirectUri),
    savedPicker: () => service.createPickerSessionUsingSavedAuthorization()
  });
});

test('assembled callback refuses malformed token responses without replacing the saved grant', async () => {
  const valid = { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 60 };
  const variants = [
    { access_token: undefined }, { access_token: 'bad' + String.fromCharCode(10) + 'token' },
    { refresh_token: 'bad' + String.fromCharCode(10) + 'token' }, { refresh_token: ' padded' },
    { expires_in: 0 }, { token_type: 'Basic' }
  ];
  for (const variant of variants) {
    let writes = 0;
    const { service, serviceLogs } = syntheticGoogleExchange(
      async () => ({ ok: true, json: async () => ({ ...valid, ...variant }) }),
      () => { writes++; }
    );
    const routeLogs = [];
    await withAuthServer(async ({ request, calls }) => {
      const { authUrl, cookie } = await login(request);
      const path = callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) });
      const result = await request(path, { Cookie: cookie });
      assert.equal(result.status, 409);
      assert.match(result.body, /No new authorization was saved/);
      assert.equal(writes, 0);
      assert.equal(calls.picker, 0);
      assert.equal(service.isAuthenticated(), false);
      assert.doesNotMatch(result.body + JSON.stringify(serviceLogs) + JSON.stringify(routeLogs), /synthetic-access|synthetic-refresh|fixture-old/);
      assert.equal((await request(path, { Cookie: cookie })).status, 400);
    }, {
      logger: { ...console, error: (...args) => routeLogs.push(args) },
      exchangeImpl: () => service.exchangeGoogleCode('synthetic-code', trustedRedirectUri)
    });
  }
});

test('assembled callback retains uncertain authorization for an explicit private retry', async () => {
  const sentinel = 'SYNTHETIC_TOKEN_HEADER.payload.signature';
  const routeLogs = [];
  let providerCalls = 0, writes = 0, failSave = true;
  const { service, serviceLogs } = syntheticGoogleExchange(
    async () => { providerCalls++; return { ok: true, json: async () => ({
      access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 60
    }) }; },
    () => { writes++; if (failSave) throw new Error(sentinel); }
  );
  const logger = { ...console, error: (...args) => routeLogs.push(args) };
  await withAuthServer(async ({ request, calls }) => {
    const { authUrl, cookie } = await login(request);
    const result = await request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) }), { Cookie: cookie });
    assert.equal(result.status, 503);
    assert.match(result.body, /retry-token-save/);
    assert.match(result.body, /Do not restart/);
    assert.equal(calls.picker, 0);
    assert.equal(providerCalls, 1);
    assert.equal(writes, 1);
    assert.doesNotMatch(result.body, /SYNTHETIC_TOKEN|synthetic-refresh/);
    assert.doesNotMatch(JSON.stringify(serviceLogs), /SYNTHETIC_TOKEN|synthetic-refresh/);
    assert.doesNotMatch(JSON.stringify(routeLogs), /SYNTHETIC_TOKEN|synthetic-refresh/);
    failSave = false;
    assert.equal((await request('/api/auth/google/retry-token-save', {}, 'POST')).status, 200);
    assert.equal(writes, 2);
    assert.equal(providerCalls, 1);
    assert.equal(calls.exchanges.length, 1);
  }, {
    logger,
    exchangeImpl: () => service.exchangeGoogleCode('synthetic-code', trustedRedirectUri),
    retryTokenSaveImpl: () => service.retryGoogleRefreshTokenSave()
  });
});

test('explicit Quick Picker failure does not log a provider response body', async () => {
  const sentinel='SYNTHETIC_TOKEN_HEADER.payload.signature';let providerCalls=0;
  const {service,serviceLogs}=syntheticGoogleExchange(async () => {
    providerCalls++;
    return providerCalls===1
      ? {ok:true,json:async()=>({access_token:'synthetic-access',expires_in:3600})}
      : {ok:false,status:403,text:async()=>sentinel};
  });
  const routeLogs=[];
  await withAuthServer(async ({request})=>{
    const result=await request('/api/auth/google/picker',{},'POST');
    assert.equal(result.status,503);assert.equal(providerCalls,2);
    assert.doesNotMatch(result.body+JSON.stringify(serviceLogs)+JSON.stringify(routeLogs),/SYNTHETIC_TOKEN/);
  },{logger:{...console,error:(...args)=>routeLogs.push(args)},
    savedPicker:options=>service.createPickerSessionUsingSavedAuthorization(options)});
});

test('spoofed unpaired-grant code remains a generic private failure', async () => {
  const sentinel = 'SYNTHETIC_PRIVATE_PROVIDER_FAILURE';
  const { service, serviceLogs } = syntheticGoogleExchange(async () => {
    throw Object.assign(new Error(sentinel), { code: 'GOOGLE_GRANT_INCOMPLETE' });
  });
  const routeLogs = [];
  await withAuthServer(async ({ request, calls }) => {
    const { authUrl, cookie } = await login(request);
    const result = await request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) }), { Cookie: cookie });
    assert.equal(result.status, 500);
    assert.doesNotMatch(result.body, /No new authorization was saved|SYNTHETIC_PRIVATE/);
    assert.doesNotMatch(JSON.stringify(serviceLogs), /SYNTHETIC_PRIVATE/);
    assert.doesNotMatch(JSON.stringify(routeLogs), /SYNTHETIC_PRIVATE/);
    assert.equal(calls.picker, 0);
  }, {
    logger: { ...console, error: (...args) => routeLogs.push(args) },
    exchangeImpl: () => service.exchangeGoogleCode('synthetic-code', trustedRedirectUri)
  });
});

test('spoofed uncertain-save code never offers retained-token recovery', async () => {
  const sentinel = 'SYNTHETIC_TOKEN_HEADER.payload.signature';
  const { service, serviceLogs } = syntheticGoogleExchange(async () => {
    throw Object.assign(new Error(sentinel), { code: 'GOOGLE_TOKEN_SAVE_UNCONFIRMED' });
  });
  const routeLogs = [];
  await withAuthServer(async ({ request, calls }) => {
    const { authUrl, cookie } = await login(request);
    const result = await request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic-code', state: getState(authUrl) }), { Cookie: cookie });
    assert.equal(result.status, 500);
    assert.doesNotMatch(result.body, /retry-token-save|SYNTHETIC_TOKEN/);
    assert.doesNotMatch(JSON.stringify(serviceLogs), /SYNTHETIC_TOKEN/);
    assert.doesNotMatch(JSON.stringify(routeLogs), /SYNTHETIC_TOKEN/);
    assert.equal(calls.picker, 0);
  }, {
    logger: { ...console, error: (...args) => routeLogs.push(args) },
    exchangeImpl: () => service.exchangeGoogleCode('synthetic-code', trustedRedirectUri)
  });
});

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
  assert.equal(callback.status, 200);
  assert.equal(callback.headers.location, undefined);
  assert.match(callback.body, /authorization saved/i);assert.match(callback.body, /Choose photos with review/);
  assert.equal(callback.headers['set-cookie'], undefined);
  assert.deepEqual(f.calls.exchanges, [{ code: 'one-use-code', redirectUri: trustedRedirectUri }]);
  assert.equal(f.calls.picker, 0);assert.equal(f.intervalHandles.size, 0);

  const replay = await f.request(`${callbackPath}?${new URLSearchParams({ code: 'replay-code', state })}`, {
    Cookie: `${stateCookieName}=${state}`
  });
  assert.equal(replay.status, 400);
  assert.match(replay.body, /already used/);
  assert.equal(f.calls.exchanges.length, 1);
  assert.equal(f.calls.picker, 0);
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
    assert.equal(response.headers['set-cookie'], undefined);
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
      const response = await f.request('/api/auth/google/login', { Host: 'attacker.invalid' }, 'POST');
      assert.equal(response.status, 503);
      assert.match(response.body, /callback URI is not configured/);
      assert.equal(response.headers.location, undefined);
      assert.equal(response.headers['set-cookie'], undefined);
      assert.equal(f.calls.exchanges.length, 0);
    }, { configuredRedirectUri });
  }
});

test('callback URL syntax accepts loopback HTTP examples; listener support is checked separately', async () => {
  for (const configuredRedirectUri of [
    'http://localhost:5000/api/auth/google/callback',
    'http://127.0.0.1:5000/api/auth/google/callback',
    'http://[::1]:5000/api/auth/google/callback'
  ]) {
    await withAuthServer(async f => {
      const { response, authUrl, cookie } = await login(f.request, new URL(configuredRedirectUri).origin);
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
  assert.equal(sandbox.status, 200);assert.match(sandbox.body,/authorization was not saved/i);
  assert.equal(sandbox.headers.location,undefined);assert.doesNotMatch(sandbox.body,/googleAuth=success/);
  assert.deepEqual(f.calls.exchanges,[]);assert.equal(f.calls.picker,0);assert.equal(f.calls.sandboxSyncs,0);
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

test('only the latest pending OAuth challenge survives and expiry allows a fresh login', () => {
  let clock = 1_800_000_000_000;
  return withAuthServer(async f => {
    const first = await login(f.request), second = await login(f.request);
    const old = await f.request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic', state: getState(first.authUrl) }), { Cookie: first.cookie });
    assert.equal(old.status, 400);
    assert.equal(old.headers['set-cookie'], undefined);
    clock += 600_001;
    const expired = await f.request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic', state: getState(second.authUrl) }), { Cookie: second.cookie });
    assert.equal(expired.status, 400);
    assert.equal(expired.headers['set-cookie'], undefined);
    const fresh = await login(f.request);
    assert.equal(fresh.response.status, 302);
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
        ? { readEnvVar: name => ({ GOOGLE_CLIENT_ID: 'test-client-id', GOOGLE_CLIENT_SECRET: 'test-client-secret' })[name] || '', persistEnvVars() {} }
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


test('unconfigured quick import directs to review before opening Google',()=>withAuthServer(async f=>{
  const result=await f.request('/api/auth/google/picker',{},'POST');
  assert.equal(result.status,409);assert.match(result.body,/Choose photos with review/);
  assert.doesNotMatch(result.body,/googleAuth=success/,'the fallback does not claim authorization');
  assert.equal(f.calls.picker,0);assert.equal(f.calls.sandboxSyncs,0);assert.equal(f.intervalHandles.size,0);
},{referenceInventory:null}));

test('configured sandbox never starts a mock exchange or real-cache sync',()=>withAuthServer(async f=>{
  const result=await f.request('/api/auth/google/sandbox-callback');
  assert.equal(result.status,200);assert.match(result.body,/authorization was not saved/i);
  assert.doesNotMatch(result.body,/googleAuth=success/);
  assert.equal(f.calls.exchanges.length,0);assert.equal(f.calls.picker,0);assert.equal(f.calls.sandboxSyncs,0);
}));

test('configured OAuth callback refuses a mock grant before opening Picker',()=>withAuthServer(async f=>{
  const {authUrl,cookie}=await login(f.request),state=getState(authUrl);
  const result=await f.request(callbackPath+'?'+new URLSearchParams({code:'fixture-code',state}),{Cookie:cookie});
  assert.equal(result.status,200);assert.match(result.body,/authorization was not saved/i);
  assert.doesNotMatch(result.body,/googleAuth=success/);assert.equal(f.calls.picker,0);assert.equal(f.intervalHandles.size,0);
},{exchangeImpl:()=>({accessToken:'MOCK_ACCESS',refreshToken:'MOCK_REFRESH'})}));

test('unconfigured OAuth callback saves authorization without starting quick import',()=>withAuthServer(async f=>{
  const {authUrl,cookie}=await login(f.request),state=getState(authUrl);
  const result=await f.request(callbackPath+'?'+new URLSearchParams({code:'fixture-code',state}),{Cookie:cookie});
  assert.equal(result.status,200);assert.match(result.body,/authorization saved/i);assert.match(result.body,/Choose photos with review/);
  assert.equal(result.headers['cache-control'],'no-store');assert.equal(result.headers['referrer-policy'],'no-referrer');
  assert.equal(f.calls.exchanges.length,1);assert.equal(f.calls.picker,0);assert.equal(f.intervalHandles.size,0);
},{referenceInventory:null}));

test('unconfigured sandbox authorization directs to review without sync',()=>withAuthServer(async f=>{
  const result=await f.request('/api/auth/google/sandbox-callback');
  assert.equal(result.status,200);assert.match(result.body,/Choose photos with review/);
  assert.doesNotMatch(result.body,/authorization saved|googleAuth=success/i);
  assert.equal(f.calls.exchanges.length,0);assert.equal(f.calls.picker,0);assert.equal(f.calls.sandboxSyncs,0);
},{configuredRedirectUri:'',providerConfigured:false,referenceInventory:null}));

test('configured OAuth callback saves a short-lived grant without starting a Picker',async()=>{
  let providerCalls=0,writes=0;
  const service=syntheticGoogleExchange(async (url,options)=>{
    providerCalls++;assert.equal(url,'https://oauth2.googleapis.com/token');
    assert.equal(new URLSearchParams(options.body).get('grant_type'),'authorization_code');
    return {ok:true,json:async()=>({access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:1})};
  },()=>{writes++;}).service;
  await withAuthServer(async f=>{
    const {authUrl,cookie}=await login(f.request),state=getState(authUrl);
    const result=await f.request(callbackPath+'?'+new URLSearchParams({code:'fixture-code',state}),{Cookie:cookie});
    assert.equal(result.status,200);assert.match(result.body,/authorization saved/i);assert.match(result.body,/Choose photos with review/);
    assert.match(result.body,/googleAuth=success/);assert.equal(result.headers['referrer-policy'],'no-referrer');
    assert.equal(writes,1);assert.equal(providerCalls,1);assert.equal(f.calls.picker,0);assert.equal(f.intervalHandles.size,0);
    assert.doesNotMatch(result.body,/fixture-refresh/);
  },{authUrlImpl:(redirect,state)=>service.getGoogleAuthUrl(redirect,state),
    exchangeImpl:(code,redirect)=>service.exchangeGoogleCode(code,redirect),pickerImpl:options=>service.createPickerSession(options)});
});

test('incomplete credentials never start Google or mock import in either feed mode',async()=>{
  for (const credentials of [
    {GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:'',GOOGLE_REFRESH_TOKEN:''},
    {GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:'',GOOGLE_REFRESH_TOKEN:''}
  ]) for (const referenceInventory of [null,fixtureReferenceInventory]) {
    let providerCalls=0,writes=0;
    const service=syntheticGoogleExchange(()=>{providerCalls++;assert.fail('No Google request expected');},
      ()=>{writes++;},undefined,undefined,undefined,{},credentials).service;
    await withAuthServer(async f=>{
      const {authUrl}=await login(f.request);
      assert.equal(authUrl.pathname,'/api/auth/google/sandbox-callback');
      const result=await f.request(authUrl.pathname+authUrl.search);
      assert.equal(result.status,200);assert.match(result.body,/authorization was not saved/i);
      assert.doesNotMatch(result.body,/authorization saved\.|googleAuth=success/i);
      assert.equal(result.headers['cache-control'],'no-store');assert.equal(result.headers['referrer-policy'],'no-referrer');
      assert.equal(f.calls.exchanges.length,0);assert.equal(f.calls.picker,0);assert.equal(f.calls.sandboxSyncs,0);
      assert.equal(f.intervalHandles.size,0);assert.equal(providerCalls,0);assert.equal(writes,0);assert.equal(service.isAuthenticated(),false);
    },{referenceInventory,authUrlImpl:(redirect,state)=>service.getGoogleAuthUrl(redirect,state),
      exchangeImpl:(code,redirect)=>service.exchangeGoogleCode(code,redirect)});
  }
});

test('quick import refuses incomplete credentials even with a retained real access token',async()=>{
  let pickerCalls=0;
  const service=syntheticGoogleExchange(async url=>{
    if (url==='https://oauth2.googleapis.com/token') return {ok:true,json:async()=>({access_token:'fixture-access',expires_in:3600})};
    assert.equal(url,'https://photospicker.googleapis.com/v1/sessions');pickerCalls++;
    return {ok:true,json:async()=>({id:'fixture-session',pickerUri:'https://photos.google.com/picker/session'})};
  },()=>{}).service;
  await service.createPickerSessionUsingSavedAuthorization({requireCompleteAuthorization:true});
  assert.equal(service.saveGoogleCredentials('fixture-client',' '),true);pickerCalls=0;
  await withAuthServer(async f=>{
    const denied=await f.request('/api/auth/google/picker',{},'POST');
    assert.equal(denied.status,409);assert.match(denied.body,/configure both Google client credentials/i);
    assert.doesNotMatch(denied.body,/googleAuth=success|authorization was not saved/i);
    assert.equal(pickerCalls,0);assert.equal(f.intervalHandles.size,0);assert.equal(f.calls.sandboxSyncs,0);
    const recovery=await f.connect().start(recoveryRequest);
    assert.equal(recovery.ok,true,'explicit recovery remains available');assert.equal(pickerCalls,1);
  },{savedPicker:options=>service.createPickerSessionUsingSavedAuthorization(options)});
});

test('quick import rejects a mock or absent token produced by near-expiry refresh',async()=>{
  for (const refreshed of ['MOCK_REFRESHED',undefined]) {
    let pickerCalls=0,credentialWrites=0,refreshReads=0;
    const grantTypes=[];
    const service=syntheticGoogleExchange(async (url,options)=>{
      if (url==='https://oauth2.googleapis.com/token') {
        const grant=new URLSearchParams(options.body).get('grant_type');
        grantTypes.push(grant);
        return {ok:true,json:async()=>{
          if (grant==='authorization_code') return {access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:1};
          refreshReads++;
          return {access_token:refreshed,expires_in:3600};
        }};
      }
      grantTypes.push('unexpected');
      if (url==='https://photospicker.googleapis.com/v1/sessions') {pickerCalls++;return {ok:true,json:async()=>({id:'fixture-session',pickerUri:'https://photos.google.com/picker/session'})};}
      assert.fail('Unexpected synthetic provider request');
    },()=>{credentialWrites++;}).service;
    await service.exchangeGoogleCode('fixture-code',trustedRedirectUri);
    const grantWrites=credentialWrites;
    assert.ok(grantWrites>0,'the initial synthetic grant was persisted');
    assert.deepEqual(grantTypes,['authorization_code']);assert.equal(refreshReads,0);
    await withAuthServer(async f=>{
      const denied=await f.request('/api/auth/google/picker',{},'POST');
      assert.equal(denied.status,503);assert.match(denied.body,/selection could not start/i);
      assert.deepEqual(grantTypes,['authorization_code','refresh_token']);assert.equal(refreshReads,1);
      assert.equal(pickerCalls,0);assert.equal(f.intervalHandles.size,0);assert.equal(f.calls.sandboxSyncs,0);
      assert.equal(credentialWrites,grantWrites,'malformed refresh does not persist another credential');
      assert.doesNotMatch(denied.body,/MOCK_REFRESHED|fixture-(?:access|refresh)/);
    },{savedPicker:options=>service.createPickerSessionUsingSavedAuthorization(options)});
  }
});

test('quick import refuses a saved mock refresh token without provider access',async()=>{
  let providerCalls=0;
  const service=syntheticGoogleExchange(()=>{providerCalls++;assert.fail('No Google request expected');},undefined,undefined,undefined,undefined,{},
    {GOOGLE_REFRESH_TOKEN:'MOCK_FIXTURE'}).service;
  await withAuthServer(async f=>{
    const denied=await f.request('/api/auth/google/picker',{},'POST');
    assert.equal(denied.status,409);assert.equal(providerCalls,0);assert.equal(f.intervalHandles.size,0);
  },{savedPicker:options=>service.createPickerSessionUsingSavedAuthorization(options)});
});

test('quick import refuses whitespace-only client credentials',()=>withAuthServer(async f=>{
  const result=await f.request('/api/auth/google/credentials',{'Content-Type':'application/json'},'POST',{clientId:'client',clientSecret:'  '});
  assert.equal(result.status,400);assert.equal(f.calls.picker,0);
}));

test('saved authorization starts Picker only on explicit POST and schedules existing sync', () => withAuthServer(async f => {
  const noPost = await f.request('/api/auth/google/picker');
  assert.equal(noPost.status,404); assert.equal(f.calls.picker,0);
  const result = await f.request('/api/auth/google/picker', {}, 'POST');
  assert.equal(result.status,303);
  assert.equal(result.headers.location,'https://photos.google.com/picker/session/autoclose');
  assert.equal(f.calls.picker,1); assert.equal(f.intervalHandles.size,1);
},{referenceInventory:callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]})}));

for (const success of [true,false]) {
  test(`Picker import forwards feed admission and reports ${success?'success':'uncertainty'} without details`, () => {
    const referenceInventory=callback=>callback({status:'available',complete:true,localIds:[],googleIds:[]});
    return withAuthServer(async f=>{
      const result=await f.request('/api/auth/google/picker',{},'POST');assert.equal(result.status,303);
      await [...f.intervalHandles][0].callback();
      assert.equal(f.calls.syncOptions.length,1);
      assert.equal(f.calls.syncOptions[0].withReferenceInventory,referenceInventory);
      assert.deepEqual(f.calls.importEvents,[{ok:success}]);
      assert.doesNotMatch(JSON.stringify(f.calls.importEvents),/PRIVATE|secret/);
    },{pickerReady:true,referenceInventory,syncImpl:success?undefined:()=>{throw new Error('PRIVATE provider detail');}});
  });
}

test('Picker lifecycle diagnostic privacy: poller messages omit identifiers', async () => {
  const session = 'PRIVATE_FIXTURE_SESSION', detail = 'PRIVATE_PROVIDER_DETAIL';
  for (const outcome of ['success', 'failure', 'timeout']) {
    const logs = [];
    const logger = Object.fromEntries(['log', 'warn', 'error'].map(level => [level, (...args) => logs.push(args)]));
    const realNow = Date.now;
    try {
      await withAuthServer(async f => {
        const response = await f.request('/api/auth/google/picker', {}, 'POST');
        assert.equal(response.status, 303);
        if (outcome === 'timeout') Date.now = () => realNow() + 301000;
        await [...f.intervalHandles][0].callback();
        assert.deepEqual(f.calls.importEvents, [{ ok: outcome === 'success' }]);
        if (outcome === 'timeout') assert.deepEqual(f.calls.deletedSessions, [session]);
        const diagnostics = JSON.stringify(logs);
        assert.ok(!diagnostics.includes(session), 'session identifier stays out of diagnostics');
        assert.ok(!diagnostics.includes(detail), 'provider details stay out of diagnostics');
        assert.match(diagnostics, /Picker Poller/);
      }, {
        pickerReady: true,
        logger,
        savedPicker: async () => ({ id: session, pickerUri: 'https://photos.google.com/picker/session' }),
        syncImpl: outcome === 'failure' ? () => { throw new Error(`${session}: ${detail}`); } : undefined,
        deletePickerSessionImpl: outcome === 'timeout' ? () => { throw new Error(`${session}: ${detail}`); } : undefined
      });
    } finally {
      Date.now = realNow;
    }
  }
});

const recoveryRequest = '11111111-1111-4111-8111-111111111111';
test('guarded legacy Picker reports review-required without exposing identity', async () => {
  for(const recovery of [false,true]) {
    const referenceInventory=callback=>callback({status:'available',complete:true,localIds:[],googleIds:[]});
    const failure=()=>{throw Object.assign(new Error('PRIVATE fixture'),{code:'GOOGLE_REVIEW_REQUIRED'});};
    await withAuthServer(async f=>{
      const client=f.connect();
      if(recovery) assert.equal((await client.start(recoveryRequest)).ok,true);
      else assert.equal((await f.request('/api/auth/google/picker',{},'POST')).status,303);
      await [...f.intervalHandles][0].callback();
      const options=recovery?f.calls.recoveryOptions[0]:f.calls.syncOptions[0];
      assert.equal(options.withReferenceInventory,referenceInventory);
      assert.deepEqual([...options.readReviewProtectedIds()].sort(),['ABS_NOTE','LOCAL','NOTE','URL_NOTE']);
      if(recovery) {
        assert.equal(client.events[0].payload.ok,false);assert.match(client.events[0].payload.message,/review flow/);
        assert.doesNotMatch(JSON.stringify(client.events),/PRIVATE|LOCAL|NOTE/);
      } else assert.deepEqual(f.calls.importEvents,[{ok:false,reviewRequired:true}]);
    },{pickerReady:true,referenceInventory,reviewLocalIds:()=>new Set(['LOCAL']),
      reviewKeys:()=>new Set(['google:NOTE','url:/api/google-photos/media/URL_NOTE?w=64','url:https://other.invalid/api/google-photos/media/ABS_NOTE?w=64']),
      ...(recovery?{recoverMedia:failure}:{syncImpl:failure})});
  }
});
test('unconfigured no-cleanup shortcut directs to review before opening Picker', async () => {
  for (const referenceInventory of [null, 'not-callable']) {
    await withAuthServer(async f => {
      const client=f.connect(),result=await client.start(recoveryRequest);
      assert.equal(result.ok,false);assert.match(result.message,/manual-feed inventory.*Choose photos with review/);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE|picker-session|fixture-id/);
      assert.equal(f.calls.picker,0);assert.equal(f.intervalHandles.size,0);
      assert.deepEqual(f.calls.recoveries,[]);assert.deepEqual(f.calls.recoveryEvents,[]);assert.deepEqual(client.events,[]);
    },{referenceInventory,pickerReady:true});
  }
});

test('unavailable configured inventory fails recovery without publication',()=>{
  let reads=0,writes=0,downloads=0;
  const referenceInventory=()=>{reads++;throw new Error('PRIVATE_INVENTORY_FIXTURE');};
  return withAuthServer(async f=>{
    const client=f.connect();assert.equal((await client.start(recoveryRequest)).ok,true);
    await [...f.intervalHandles][0].callback();
    assert.equal(client.events[0].payload.ok,false);
    assert.match(client.events[0].payload.message,/could not be confirmed/);
    assert.doesNotMatch(JSON.stringify(client.events),/PRIVATE_INVENTORY_FIXTURE/);
    assert.equal(reads,1);assert.equal(writes,0);assert.equal(downloads,0);
  },{pickerReady:true,referenceInventory,recoverMedia:async (_session,options)=>{
    options.withReferenceInventory(()=>{writes++;});downloads++;return [];
  }});
});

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
    getGoogleAuthorizationEpoch: () => 0,
    createPickerSessionUsingSavedAuthorization: async () => ({id:`session-${++sequence}`,pickerUri:'https://photos.google.com/picker/session'}),
    getPickerSession: async () => ({mediaItemsSet:true}),
    recoverSelectedGooglePhotosMedia: async id => [{id,filename:`${id}.jpg`,localStatus:'nonempty'}],
    getPickerReviewPreview: async (_session,index,{observeSelected}) => { const preview=Buffer.from('fixture-binary');observeSelected(fixtureReviewReceipt(preview));return {index,total:1,preview,id:'PRIVATE_ID',baseUrl:'PRIVATE_URL'}; },
    deletePickerSession: async () => {}, getCachedMediaItems: () => []
  };
  loadRoutes(google)({app,io,state:{currentCategory:'Scenic',photosList:[],widgets:{},searchKeywords:{},feedConfigs:{},poolPolicies:{},excludedKeywords:[],manualLocation:{}},collections:{},withManualReferenceInventory:callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]},{list:()=>({complete:true,feeds:[]}),read:()=>null}),readPhotoCommentKeysForReview:()=>new Set(),readPhotoCommentForReview:()=>({key:'google:fixture-id',comment:'PRIVATE_NOTE',precondition:'exact-comment-v1'}),readLocalGoogleIdsForReview:()=>new Set(),readGoogleForReview:()=>({cache:null,media:{status:'absent'}}),getWeatherData:()=>null,setWeatherData(){},port:0});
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
    const emit=(socket,event,...args)=>new Promise((resolve,reject)=>socket.timeout(2000).emit(event,...args,(err,data)=>err?reject(err):resolve(data)));
    assert.equal((await emit(a,'google-photos-review-start',idA)).ok,true);
    assert.equal((await emit(b,'google-photos-review-preview',idA,0)).ok,false);
    const preview=await emit(a,'google-photos-review-preview',idA,0);
    assert.deepEqual(preview,{ok:true,index:0,total:1,preview:Buffer.from('fixture-binary'),legacy:{cache:'absent',media:'absent',commentPresent:true,feedInventory:'available',memberships:[],comparisonReady:false,recoveryReady:true,previewStatus:'not-present',preview:null}});
    assert.doesNotMatch(JSON.stringify(preview),/PRIVATE_ID|PRIVATE_URL/);
    await emit(a,'google-photos-review-cancel',idA);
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

test('OAuth token save uncertainty offers a private retained-token retry, without replaying the code', () => {
  let retries = 0;
  return withAuthServer(async ({request, calls}) => {
    const {authUrl, cookie} = await login(request);
    const callback = await request(callbackPath + '?' + new URLSearchParams({code:'synthetic-code', state:getState(authUrl)}), {Cookie:cookie});
    assert.equal(callback.status, 503);
    assert.match(callback.body, /Do not restart/);
    assert.match(callback.body, /retry-token-save/);
    assert.doesNotMatch(callback.body, /synthetic-code|synthetic-secret/);
    assert.equal(calls.picker, 0);
    const retry = await request('/api/auth/google/retry-token-save', {}, 'POST');
    assert.equal(retry.status, 200);
    assert.equal(retries, 1);
    assert.equal(calls.exchanges.length, 1);
  }, {exchangeImpl: () => { throw Object.assign(new Error('synthetic-secret'), {code:'GOOGLE_TOKEN_SAVE_UNCONFIRMED'}); }, retryTokenSaveImpl: () => { retries++; }});
});
test('OAuth retained-token retry failure is sanitized', () => withAuthServer(async ({request}) => {
  const retry = await request('/api/auth/google/retry-token-save', {}, 'POST');
  assert.equal(retry.status, 503);
  assert.doesNotMatch(retry.body, /synthetic-secret/);
}, {retryTokenSaveImpl: () => { throw new Error('synthetic-secret'); }}));

test('token retry crosses the real origin boundary before reaching the owner', () => {
  let retries = 0;
  return withAuthServer(async ({request, origin}) => {
    const response = await request('/api/auth/google/retry-token-save', {origin: 'https://evil.example.test'}, 'POST');
    assert.equal(response.status, 403);
    assert.equal((await request('/api/auth/google/retry-token-save', {}, 'POST')).status, 403);
    assert.equal(retries, 0);
    assert.equal((await request('/api/auth/google/retry-token-save', {origin}, 'POST')).status, 200);
    assert.equal(retries, 1);
  }, {realAccessBoundary: true, retryTokenSaveImpl: () => { retries++; }});
});

test('busy login returns recovery guidance without issuing OAuth state', async () => {
  await withAuthServer(async ({request}) => {
    const result = await request('/api/auth/google/login', {}, 'POST');
    assert.equal(result.status, 409);
    assert.match(result.body, /retry saving the retained authorization/);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(result.headers.location, undefined);
  }, {authUrlImpl: () => {const error=new Error('private');error.code='GOOGLE_AUTH_BUSY';throw error;}});
});

test('newer admitted sign-in supersedes an older callback before either exchanges', () => withAuthServer(async f => {
  const older = await login(f.request), newer = await login(f.request);
  const callback = entry => f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic', state: getState(entry.authUrl)
  }), { Cookie: entry.cookie });
  const stale = await callback(older);
  assert.equal(stale.status, 400);
  assert.equal(stale.headers['set-cookie'], undefined);
  const oldStateWithNewCookie = await f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic', state: getState(older.authUrl)
  }), { Cookie: newer.cookie });
  assert.equal(oldStateWithNewCookie.status, 400);
  assert.equal(oldStateWithNewCookie.headers['set-cookie'], undefined);
  assert.equal(f.calls.exchanges.length, 0);
  assert.equal((await callback(newer)).status, 200);
  assert.equal(f.calls.exchanges.length, 1);
}));

test('HEAD readiness neither creates nor supersedes a pending sign-in', () => withAuthServer(async f => {
  const pending = await login(f.request);
  const readiness = await f.request('/api/auth/google/login', { Host: 'photos.example.test' }, 'HEAD');
  assert.equal(readiness.status, 409);
  assert.equal(readiness.headers['set-cookie'], undefined);
  assert.equal(readiness.headers.location, undefined);
  assert.equal(readiness.body, '');
  const result = await f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic', state: getState(pending.authUrl)
  }), { Cookie: pending.cookie });
  assert.equal(result.status, 200);
  assert.equal(f.calls.exchanges.length, 1);
}));

test('HEAD readiness is sanitized on busy, uncertain and unexpected failures', async () => {
  const cases = [
    ['GOOGLE_AUTH_BUSY', 409], ['GOOGLE_CREDENTIALS_UNCERTAIN', 503], ['SYNTHETIC_OTHER', 500]
  ];
  for (const [code, status] of cases) {
    await withAuthServer(async f => {
      const result = await f.request('/api/auth/google/login', {}, 'HEAD');
      assert.equal(result.status, status);
      assert.equal(result.headers['set-cookie'], undefined);
      assert.equal(result.headers.location, undefined);
      assert.equal(result.body, '');
      assert.equal(f.calls.exchanges.length, 0);
    }, { authUrlImpl: () => { throw Object.assign(new Error('SYNTHETIC_PRIVATE'), { code }); } });
  }
});

test('HEAD readiness respects the real origin boundary', () => withAuthServer(async f => {
  const forbidden = await f.request('/api/auth/google/login', {
    Origin: 'https://attacker.invalid', 'Sec-Fetch-Site': 'cross-site'
  }, 'HEAD');
  assert.equal(forbidden.status, 403);
  const allowed = await f.request('/api/auth/google/login', { 'Sec-Fetch-Site': 'same-origin' }, 'HEAD');
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['set-cookie'], undefined);
  assert.equal(f.calls.exchanges.length, 0);
}, { realAccessBoundary: true, configuredRedirectUri: origin => origin + callbackPath }));

test('a later login is refused while the earlier exchange is in flight', async () => {
  let entered, release, busy = false;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  await withAuthServer(async f => {
    const older = await login(f.request);
    const callback = f.request(callbackPath + '?' + new URLSearchParams({
      code: 'synthetic', state: getState(older.authUrl)
    }), { Cookie: older.cookie });
    await started;
    const newer = await f.request('/api/auth/google/login', {}, 'POST');
    assert.equal(newer.status, 409);
    assert.equal(newer.headers['set-cookie'], undefined);
    release();
    assert.equal((await callback).status, 200);
    assert.equal(f.calls.exchanges.length, 1);
  }, {
    authUrlImpl: (redirectUri, state) => {
      if (busy) throw Object.assign(new Error('private'), { code: 'GOOGLE_AUTH_BUSY' });
      return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ redirect_uri: redirectUri, state });
    },
    exchangeImpl: async () => { busy = true; entered(); await gate; busy = false; }
  });
});

test('plain GET is a frame-denied confirmation and does not supersede a pending login', () => withAuthServer(async f => {
  const pending = await login(f.request);
  const page = await f.request('/api/auth/google/login');
  assert.equal(page.status, 200);
  assert.match(page.body, /method="post"/i);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['set-cookie'], undefined);
  const callback = await f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic', state: getState(pending.authUrl)
  }), { Cookie: pending.cookie });
  assert.equal(callback.status, 200);
}));

test('isolated browser can confirm a synthetic same-origin Google login without provider access',
  { skip: process.env.LUMINA_TEST_AUTH_BROWSER !== '1' }, async () => {
    // Require a fresh namespace and reject any non-loopback route or listener.
    const parentNamespace = process.env.LUMINA_TEST_PARENT_NETNS;
    assert.match(parentNamespace || '', /^net:\[\d+\]$/);
    assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), parentNamespace);
    assert.deepEqual(Object.keys(os.networkInterfaces()).filter(name => name !== 'lo'), []);
    const execFileSync = require('node:child_process').execFileSync;
    for (const family of ['-4', '-6']) {
      const routes = JSON.parse(execFileSync('ip', ['-j', family, 'route', 'show', 'table', 'all'], { encoding: 'utf8' }));
      assert.ok(routes.every(route => route.dev === 'lo' && ['local', 'broadcast'].includes(route.type)));
    }
    assert.equal(execFileSync('ss', ['-H', '-lntu'], { encoding: 'utf8' }).trim(), '');
    const { chromium } = require('playwright');
    const executablePath = fs.existsSync('/usr/bin/chromium-browser') ? '/usr/bin/chromium-browser' : undefined;
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}), headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
    });
    try {
      await withAuthServer(async f => {
        const context = await browser.newContext();
        try {
          const page = await context.newPage(), unexpected = [];
          let cspBlocked = false;
          page.on('console', message => { if (message.text().includes('Content Security Policy')) cspBlocked = true; });
          page.on('request', request => {
            const origin = new URL(request.url()).origin;
            if (origin !== f.origin && origin !== 'https://accounts.google.com' && origin !== 'https://photos.google.com') unexpected.push(origin);
          });
          const pageResponse = await page.goto(f.origin + '/api/auth/google/login');
          assert.equal(pageResponse.status(), 200);
          const post = page.waitForResponse(response => response.request().method() === 'POST'
            && new URL(response.url()).origin === f.origin, { timeout: 10000 });
          const accountFailure = page.waitForEvent('requestfailed', {
            predicate: request => new URL(request.url()).origin === 'https://accounts.google.com', timeout: 15000
          });
          await page.getByRole('button', { name: 'Continue to Google' }).click({ noWaitAfter: true });
          assert.equal((await post).status(), 302);
          const failedAccount = await accountFailure;
          assert.doesNotMatch(failedAccount.failure()?.errorText || '', /BLOCKED_BY_CSP/);
          assert.equal(cspBlocked, false);
          const { state, redirectUri } = f.calls.auth.at(-1);
          assert.match(state, /^[a-f0-9]{64}$/);
          assert.equal(redirectUri, f.origin + callbackPath);
          const cookies = await context.cookies(f.origin + callbackPath);
          assert.equal(cookies.find(cookie => cookie.name === stateCookieName)?.value, state);

          // The blocked provider navigation may still finish on the first tab.
          const callbackPage=await context.newPage();
          callbackPage.on('request',request=>{if(new URL(request.url()).origin!==f.origin)unexpected.push(new URL(request.url()).origin);});
          const callback = await callbackPage.goto(redirectUri + '?' + new URLSearchParams({ code: 'synthetic', state }), { timeout: 15000 });
          assert.equal(callback.status(), 200);
          await callbackPage.getByText('Google authorization saved.').waitFor();
          assert.match(await callbackPage.getByRole('link',{name:'Return to Lumina'}).getAttribute('href'),/googleAuth=success/);
          assert.equal(f.calls.exchanges.length, 1);
          assert.equal(f.calls.picker, 0);assert.equal(f.intervalHandles.size,0);
          assert.deepEqual(unexpected, []);
        } finally {
          await context.close();
        }
      }, { realAccessBoundary: true, configuredRedirectUri: origin => origin + callbackPath });
    } finally {
      await browser.close();
    }
  });

test('only same-origin POST can start a Google login at the real access boundary', () => withAuthServer(async f => {
  const missingOrigin = await f.request('/api/auth/google/login', {}, 'POST');
  const crossOrigin = await f.request('/api/auth/google/login', { Origin: 'https://attacker.invalid' }, 'POST');
  assert.equal(missingOrigin.status, 403);
  assert.equal(crossOrigin.status, 403);
  assert.equal(missingOrigin.headers['set-cookie'], undefined);
  const accepted = await f.request('/api/auth/google/login', { Origin: f.origin }, 'POST');
  assert.equal(accepted.status, 302);
  assert.ok(accepted.headers['set-cookie']);
}, { realAccessBoundary: true, configuredRedirectUri: origin => origin + callbackPath }));

test('wrong callback origin fails before redirect without cancelling a pending sign-in', () => withAuthServer(async f => {
  const matching = { Host: 'localhost:5000', Origin: 'http://localhost:5000' };
  const pending = await f.request('/api/auth/google/login', matching, 'POST');
  assert.equal(pending.status, 302);
  const mismatched = [
    { Host: '127.0.0.1:5000', Origin: 'http://127.0.0.1:5000' },
    { Host: 'localhost:5000', Origin: 'https://localhost:5000' },
    { Host: 'localhost:5000', Origin: 'http://localhost:5001' }
  ];
  for (const headers of mismatched) {
    const result = await f.request('/api/auth/google/login', headers, 'POST');
    assert.equal(result.status, 421);
    assert.match(result.body, /scheme, host and port must match/);
    assert.equal(result.headers.location, undefined);
    assert.equal(result.headers['set-cookie'], undefined);
  }
  assert.equal((await f.request('/api/auth/google/login', { Host: '127.0.0.1:5000' }, 'HEAD')).status, 421);
  assert.equal((await f.request('/api/auth/google/login', matching, 'HEAD')).status, 409);
  const state = getState(new URL(pending.headers.location));
  const result = await f.request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic', state }),
    { Cookie: pending.headers['set-cookie'][0] });
  assert.equal(result.status, 200);
  assert.equal(f.calls.exchanges.length, 1);
}, { configuredRedirectUri: 'http://localhost:5000' + callbackPath }));

test('wrong callback origin is rejected behind the real origin boundary', () => withAuthServer(async f => {
  const localhost = f.origin.replace('127.0.0.1', 'localhost');
  const matching = { Host: new URL(localhost).host, Origin: localhost };
  assert.equal((await f.request('/api/auth/google/login', matching, 'HEAD')).status, 204);
  const pending = await f.request('/api/auth/google/login', matching, 'POST');
  assert.equal(pending.status, 302);
  const wrong = { Host: new URL(f.origin).host, Origin: f.origin };
  const result = await f.request('/api/auth/google/login', wrong, 'POST');
  assert.equal(result.status, 421);
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal((await f.request('/api/auth/google/login', { Host: new URL(f.origin).host }, 'HEAD')).status, 421);
  assert.equal((await f.request('/api/auth/google/login', matching, 'HEAD')).status, 409);
  const state = getState(new URL(pending.headers.location));
  const callback = await f.request(callbackPath + '?' + new URLSearchParams({ code: 'synthetic', state }), {
    Host: matching.Host, Cookie: pending.headers['set-cookie'][0], 'Sec-Fetch-Site': 'cross-site'
  });
  assert.equal(callback.status, 200);
  assert.equal(f.calls.exchanges.length, 1);
}, { realAccessBoundary: true, configuredRedirectUri: origin => origin.replace('127.0.0.1', 'localhost') + callbackPath }));

test('a delayed older authorization cannot supersede a newer login', async () => {
  let entered,release,calls=0;
  const started=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  await withAuthServer(async f=>{
    const older=await login(f.request);
    const oldCallback=f.request(callbackPath+'?'+new URLSearchParams({code:'synthetic-old',state:getState(older.authUrl)}),{Cookie:older.cookie});
    await started;const newer=await login(f.request);release();
    const oldResult=await oldCallback;assert.equal(oldResult.status,409);assert.equal(oldResult.headers.location,undefined);
    const next=await f.request(callbackPath+'?'+new URLSearchParams({code:'synthetic-new',state:getState(newer.authUrl)}),{Cookie:newer.cookie});
    assert.equal(next.status,200);assert.equal(f.calls.picker,0);assert.equal(f.intervalHandles.size,0);
  },{exchangeImpl:async()=>{if(++calls===1){entered();await gate;}return {accessToken:'fixture-access',refreshToken:'fixture-refresh'};}});
});

test('reversed login-cookie delivery refuses stale state and supports a fresh attempt', () => withAuthServer(async f => {
  const older = await login(f.request), newer = await login(f.request);
  // Model a newer response delivered first, then an older response overwriting the same browser cookie.
  const result = await f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic-new', state: getState(newer.authUrl)
  }), { Cookie: older.cookie });
  assert.equal(result.status, 400);
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(f.calls.exchanges.length, 0);
  const fresh = await login(f.request);
  const recovered = await f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic-fresh', state: getState(fresh.authUrl)
  }), { Cookie: fresh.cookie });
  assert.equal(recovered.status, 200);
  assert.equal(f.calls.exchanges.length, 1);
}));

test('HEAD callback cannot consume a valid login or exchange a code', () => withAuthServer(async f => {
  const pending = await login(f.request);
  const path = callbackPath + '?' + new URLSearchParams({ code: 'synthetic', state: getState(pending.authUrl) });
  const head = await f.request(path, { Cookie: pending.cookie }, 'HEAD');
  assert.equal(head.status, 405);
  assert.equal(head.headers.allow, 'GET');
  assert.equal(head.headers['set-cookie'], undefined);
  assert.equal(f.calls.exchanges.length, 0);
  const accepted = await f.request(path, { Cookie: pending.cookie });
  assert.equal(accepted.status, 200);
  assert.equal(f.calls.exchanges.length, 1);
}));

test('a Picker already handed to the user may finish until the authorization changes', () => withAuthServer(async f => {
  const older = await login(f.request);
  const callback = await f.request(callbackPath + '?' + new URLSearchParams({
    code: 'synthetic', state: getState(older.authUrl)
  }), { Cookie: older.cookie });
  assert.equal(callback.status, 200);assert.equal(f.intervalHandles.size, 0);
  assert.equal((await f.request('/api/auth/google/picker',{},'POST')).status,303);
  assert.equal(f.intervalHandles.size, 1);
  const newer = await login(f.request);
  assert.equal(newer.response.status, 302);
  await [...f.intervalHandles][0].callback();
  assert.equal(f.calls.sandboxSyncs, 1);
}, { pickerReady: true }));

test('a failed later login does not cancel an earlier admitted sign-in', () => {
  let launches = 0;
  return withAuthServer(async f => {
    const pending = await login(f.request);
    const refused = await f.request('/api/auth/google/login', {}, 'POST');
    assert.equal(refused.status, 409);
    const result = await f.request(callbackPath + '?' + new URLSearchParams({
      code: 'synthetic', state: getState(pending.authUrl)
    }), { Cookie: pending.cookie });
    assert.equal(result.status, 200);
    assert.equal(f.calls.exchanges.length, 1);
  }, { authUrlImpl: (redirectUri, state) => {
    if (++launches === 2) throw Object.assign(new Error('synthetic private failure'), { code: 'GOOGLE_AUTH_BUSY' });
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ redirect_uri: redirectUri, state });
  } });
});

test('older browser callback cannot replace newer authorization',()=>withAuthServer(async f=>{
  const a=await login(f.request),b=await login(f.request);
  const callback=async entry=>f.request(callbackPath+'?'+new URLSearchParams({code:'synthetic',state:getState(entry.authUrl)}),{Cookie:entry.cookie});
  assert.equal((await callback(b)).status,200);
  assert.equal((await callback(a)).status,400);assert.equal(f.calls.exchanges.length,1);
}));

test('callback created before credential replacement cannot exchange',()=>withAuthServer(async f=>{
  const old=await login(f.request);f.changeCredentials();
  const response=await f.request(callbackPath+'?'+new URLSearchParams({code:'synthetic',state:getState(old.authUrl)}),{Cookie:old.cookie});
  assert.equal(response.status,400);assert.equal(f.calls.exchanges.length,0);
}));

test('stale Picker creation never redirects or starts a poller', async () => {
  for (const recovery of [false, true]) {
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    await withAuthServer(async f => {
      const client = f.connect();
      const pending = recovery ? client.start(recoveryRequest) : f.request('/api/auth/google/picker', {}, 'POST');
      await started; f.changeCredentials(); release();
      const result = await pending;
      if (recovery) assert.equal(result.ok, false);
      else { assert.equal(result.status, 503); assert.equal(result.headers.location, undefined); }
      assert.equal(f.intervalHandles.size, 0);
    }, { savedPicker: async () => { entered(); await gate; return {id:'old-session',pickerUri:'https://photos.google.com/picker/old'}; } });
  }
});

test('stale Picker poll never starts sync or recovery', async () => {
  for (const recovery of [false, true]) {
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    await withAuthServer(async f => {
      const client = f.connect();
      if (recovery) await client.start(recoveryRequest);
      else await f.request('/api/auth/google/picker', {}, 'POST');
      const pending = [...f.intervalHandles][0].callback();
      await started; f.changeCredentials(); release();
      await pending;
      assert.equal(f.intervalHandles.size, 0);
      assert.equal(f.calls.sandboxSyncs, 0);
      assert.deepEqual(f.calls.recoveries, []);
      assert.equal(client.events.length, recovery ? 1 : 0);
      if (recovery) assert.equal(client.events[0].payload.ok, false);
      assert.deepEqual(f.calls.deletedSessions, []);
    }, { getPickerSessionImpl: async () => { entered(); await gate; return {mediaItemsSet:true}; } });
  }
});

test('authorization change reports one private unconfirmed recovery result', async () => {
  for (const phase of ['before-poll', 'during-poll', 'during-recovery']) {
    let release, started;
    const entered = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    await withAuthServer(async f => {
      const first=f.connect(), second=f.connect(); await first.start(recoveryRequest);
      const tick=[...f.intervalHandles][0].callback;
      let pending;
      if (phase === 'before-poll') { f.changeCredentials(); await tick(); }
      else { pending=tick(); await entered; f.changeCredentials(); release(); await pending; }
      assert.equal(f.intervalHandles.size,0);
      assert.equal(first.events.length,1); assert.equal(first.events[0].payload.ok,false);
      assert.match(first.events[0].payload.message,/could not be confirmed/);
      assert.equal(first.events[0].payload.requestId,recoveryRequest);
      assert.deepEqual(second.events,[]);
    }, {getPickerSessionImpl:async()=>{if(phase==='during-poll'){started();await gate;}return {mediaItemsSet:true};},
      recoverMedia:async()=>{if(phase==='during-recovery'){started();await gate;}return [];}});
  }
});


test('uncertain credential login fails closed with sanitized recovery guidance', async () => {
  await withAuthServer(async ({request}) => {
    const result = await request('/api/auth/google/login', {}, 'POST');
    assert.equal(result.status, 503);
    assert.match(result.body, /Do not restart; inspect the server/);
    assert.doesNotMatch(result.body, /private/);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(result.headers.location, undefined);
  }, {authUrlImpl: () => { const error = new Error('private'); error.code = 'GOOGLE_CREDENTIALS_UNCERTAIN'; throw error; }});
});

test('review start checks known owners with or without configured manual feeds',async()=>{
  await withAuthServer(async f=>{
    const client=f.connect(),result=await client.startReview(recoveryRequest);
    assert.equal(result.ok,true);assert.equal(result.manualFeedInventory,'unconfigured');
    assert.equal(f.calls.picker,1);await client.cancelReview(recoveryRequest);
  },{referenceInventory:null});
  await withAuthServer(async f=>{
    assert.deepEqual(await f.connect().startReview(recoveryRequest),{ok:false,reason:'review-unavailable'});
    assert.equal(f.calls.picker,0,'unavailable local owners do not open Google');
  },{reviewKeys:()=>null});
  const inventory=callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]},
    {list:()=>({complete:true,feeds:[]}),read:()=>null});
  await withAuthServer(async f=>{
    const client=f.connect(),started=await client.startReview(recoveryRequest);
    assert.equal(started.ok,true);assert.equal(started.manualFeedInventory,undefined);assert.equal(f.calls.picker,1);
    await client.cancelReview(recoveryRequest);
  },{referenceInventory:inventory});
});

// Review tests default to the configured, empty owner; explicit null tests unconfigured mode.
const withReviewAuthServer = (run,options={}) => withAuthServer(run,{
  referenceInventory:fixtureReferenceInventory,...options
});
// Synthetic private preview: the client never supplies a session ID or URL.
test('private Picker missing-match scan is read-only and binds selection positions', () => {
  const make=(id,type='PHOTO')=>({id,type,mediaFile:{baseUrl:'https://lh3.googleusercontent.com/fixture',mimeType:'image/jpeg'}});
  const selected=[make('NEW'),make('MATCH'),make('PRESENT'),make('UNCHECKED'),make('VIDEO','VIDEO')];
  const saved=new Set(['MATCH','PRESENT','UNCHECKED','VIDEO']);
  return withReviewAuthServer(async f=>{
    const a=f.connect(),b=f.connect(),id=recoveryRequest;
    assert.equal((await a.startReview(id)).ok,true);
    assert.equal((await b.scanRecovery(id)).ok,false,'another socket cannot inspect the selection');
    const scan=await a.scanRecovery(id);
    assert.deepEqual(scan,{ok:true,total:5,indexes:[1],unchecked:1});
    assert.doesNotMatch(JSON.stringify(scan),/MATCH|PRESENT|UNCHECKED|PRIVATE/);
    assert.equal(f.calls.reviewBatchAppends.length,0);assert.equal(f.calls.reviewAssociations.length,0);assert.equal(f.calls.reviewDownloads.length,0);
    assert.equal((await a.previewRecoveryMatch(id,1)).ok,true);
    [selected[0],selected[1]]=[selected[1],selected[0]];
    assert.equal((await a.previewRecoveryMatch(id,1)).ok,false,'a same-count reorder cannot change the matched photo');
    assert.equal(f.calls.reviewAssociations.length,0);
    assert.equal((await a.previewReview(id,0)).ok,true,'ordinary review remains usable after the scan');
    await a.cancelReview(id);
  },{
    reviewBatch:async (_session,options)=>options.observeSelected(selected),
    reviewRecoveryIds:()=>saved,
    reviewFileStatus:id=>id==='MATCH'?'missing':id==='PRESENT'?'nonempty':'unavailable',
    reviewPreview:async (_session,index)=>({index,total:selected.length,preview:Buffer.from('synthetic-image'),item:selected[index]}),
    reviewReceipt:result=>({...fixtureReviewReceipt(result.preview,result.item),id:result.item.id}),
    reviewGoogle:id=>({cache:{id},media:{status:'absent'}})
  });
});

test('a failed recovery scan keeps ordinary review available without leaking its cause', () => withReviewAuthServer(async f => {
  const a=f.connect(), id=recoveryRequest;
  assert.equal((await a.startReview(id)).ok,true);
  const result=await a.scanRecovery(id);
  assert.deepEqual(result,{ok:false,message:'Recovery scan unavailable. Review all selections or try again.'});
  assert.equal((await a.previewReview(id,0)).ok,true);
  assert.equal(f.calls.reviewAssociations.length,0);assert.equal(f.calls.reviewDownloads.length,0);
  await a.cancelReview(id);
}, {reviewRecoveryIds:()=>{throw new Error('PRIVATE_SCAN_FAILURE');}}));

test('private Picker review delivers only projected bytes to its initiating socket', () => withReviewAuthServer(async f => {
  const a = f.connect(), b = f.connect(), id = recoveryRequest;
  const started = await a.startReview(id);
  assert.deepEqual(started, {ok:true,pickerUrl:'https://photos.google.com/picker/session/autoclose'});
  const denied = await b.previewReview(id, 0);
  assert.equal(denied.ok, false);
  const preview = await a.previewReview(id, 0);
  assert.deepEqual(preview, {ok:true,index:0,total:1,preview:Buffer.from('synthetic-image'),legacy:{cache:'absent',media:'absent',commentPresent:true,feedInventory:'available',memberships:[],comparisonReady:false,recoveryReady:true,previewStatus:'not-present',preview:null}});
  assert.deepEqual(Object.keys(preview).sort(), ['index','legacy','ok','preview','total']);
  assert.equal(f.calls.reviewPreviews.length, 1);
  assert.equal(f.calls.reviewPreviews[0].sessionId, 'picker-session');
  assert.deepEqual(f.calls.reviewComments,[{url:'/api/google-photos/media/fixture-id'},{url:'/api/google-photos/media/fixture-id'}]);
  assert.deepEqual(f.calls.reviewGoogle,['fixture-id','fixture-id']);
  assert.doesNotMatch(JSON.stringify(preview),/PRIVATE_NOTE/);
  assert.deepEqual(a.events, []); assert.deepEqual(b.events, []);
  assert.deepEqual(f.calls.recoveryEvents, []); assert.deepEqual(f.calls.importEvents, []);
  assert.equal(f.calls.sandboxSyncs, 0); assert.equal(f.intervalHandles.size, 0);
  await a.cancelReview(id);
}, {reviewPreview:async (_session,index) => ({index,total:1,preview:Buffer.from('synthetic-image'),id:'PRIVATE_ID',baseUrl:'PRIVATE_URL'})}));

test('private Picker review rejects invalid and concurrent preview requests', () => {
  let release, started;
  const barrier = new Promise(resolve => { release = resolve; });
  const began = new Promise(resolve => { started = resolve; });
  return withReviewAuthServer(async f => {
    const a=f.connect(), id=recoveryRequest;
    await a.startReview(id);
    for (const index of [-1,2000,1.5,'0']) assert.equal((await a.previewReview(id,index)).ok,false);
    const first=a.previewReview(id,0); await began;
    assert.equal((await a.previewReview(id,0)).ok,false);
    assert.equal((await a.startReview(id)).ok,false);
    release(); assert.equal((await first).ok,true);
    assert.equal(f.calls.reviewPreviews.length,1);
    await a.cancelReview(id);
  }, {reviewPreview:async (_session,index) => { started(); await barrier; return {index,total:1,preview:Buffer.from('fixture')}; }});
});

test('private Picker review cancellation and disconnect discard late preview results', async () => {
  for (const end of ['cancel','disconnect']) {
    let release, started, observedSignal;
    const barrier = new Promise(resolve => { release=resolve; });
    const began = new Promise(resolve => { started=resolve; });
    await withReviewAuthServer(async f => {
      const a=f.connect(), id=recoveryRequest, responses=[];
      await a.startReview(id);
      const pending=a.invoke('google-photos-review-preview',id,0,response=>responses.push(response));
      await began;
      if (end==='cancel') await a.cancelReview(id); else a.disconnect();
      assert.equal(observedSignal.aborted,true);
      release(); await pending;
      assert.deepEqual(responses,[]); assert.deepEqual(a.events,[]);
      assert.equal(f.calls.sandboxSyncs,0);
    }, {reviewPreview:async (_session,index,{signal}) => {observedSignal=signal;started();await barrier;return {index,total:1,preview:Buffer.from('fixture')};}});
  }
});

test('private Picker existing confirmation is explicit, selected-only and revalidates owners', async () => {
  for (const mode of ['existing','other-client','skip','provider-changed','owner-changed','feed-changed','source-changed',
    'async-admission','rowless','rowless-missing','rowless-empty','missing-image','missing-confirm','false-missing-confirm','no-digest','unconfigured','uncertain']) {
    let changed=false,admissions=0;
    const referenceInventory=callback=>{
      const hasFeed=mode==='feed-changed' && changed;
      const observe=()=>callback({status:'available',complete:true,localIds:[],googleIds:hasFeed?['fixture-id']:[]},
        {list:()=>({complete:true,feeds:hasFeed?[{id:'private-feed'}]:[]}),
          read:()=>({id:'private-feed',name:'Private feed',playbackEnabled:false,members:[{source:'google',id:'fixture-id'}]})});
      return mode==='async-admission' && ++admissions>3 ? Promise.resolve().then(observe) : observe();
    };
    const old={id:'fixture-id',googleBaseUrl:'https://lh3.googleusercontent.com/old',rating:4};
    await withReviewAuthServer(async f=>{
      const client=f.connect(),other=f.connect(),started=await client.startReview(recoveryRequest);
      if (mode==='unconfigured') {assert.equal(started.ok,true);assert.equal(started.manualFeedInventory,'unconfigured');}
      const preview=await client.previewReview(recoveryRequest,0);assert.equal(preview.ok,true);
      assert.doesNotMatch(JSON.stringify(preview),/picker-session|googleusercontent|fixture-id|PRIVATE_NOTE|localDigest/);
      changed=true;
      if (mode==='skip') {
        await client.cancelReview(recoveryRequest);assert.deepEqual(f.calls.reviewAssociations,[]);return;
      }
      if (mode==='other-client') assert.equal((await other.confirmExisting(recoveryRequest,0)).ok,false);
      const result=await client.confirmExisting(recoveryRequest,0,['missing-confirm','false-missing-confirm','rowless-missing','rowless-empty'].includes(mode));
      if (['existing','other-client','missing-confirm','rowless','rowless-missing'].includes(mode)) {
        assert.deepEqual(result,{ok:true,localStatus:'existing',undoAvailable:true});
        assert.equal(f.calls.reviewAssociations.length,1);
        const call=f.calls.reviewAssociations[0];
        assert.deepEqual({...call,digest:undefined},{id:'fixture-id',sessionId:'picker-session',epoch:0,row:mode.startsWith('rowless')?null:old,digest:undefined});
        assert.equal(call.digest,['missing-confirm','rowless-missing'].includes(mode)?'absent':require('node:crypto').createHash('sha256').update('fixture-local').digest('hex'));
      } else {
        assert.equal(result.ok,false,mode);assert.equal(Boolean(result.uncertain),mode==='uncertain',mode);
        assert.equal(f.calls.reviewAssociations.length,mode==='uncertain'?1:0,mode);
      }
      assert.deepEqual(f.calls.reviewBatchAppends,[]);assert.deepEqual(f.calls.reviewDownloads,[]);
      assert.equal((await client.confirmExisting(recoveryRequest,0,mode==='false-missing-confirm')).ok,false);
      await client.cancelReview(recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.calls.reviewDeletes.length,['existing','other-client','missing-confirm','rowless','rowless-missing','uncertain'].includes(mode)?0:1,mode);
    },{referenceInventory:mode==='unconfigured'?null:referenceInventory,reviewEmitLocalDigest:mode!=='no-digest',
      reviewComment:photo=>({key:`google:${photo.url.split('/').pop()}`,comment:mode==='rowless-empty'?'':mode==='owner-changed' && changed?'CHANGED':'PRIVATE_NOTE',precondition:'exact-comment-v1'}),
      reviewGoogle:()=>({cache:mode.startsWith('rowless')?null:mode==='source-changed'&&changed?{...old,rating:8}:old,
        media:['missing-image','missing-confirm','rowless-missing','rowless-empty'].includes(mode)?{status:'absent'}:{status:'nonempty',stamp:['1','2','3','4','5']}}),
      reviewReceipt:result=>({...fixtureReviewReceipt(result.preview),...(mode==='provider-changed'&&changed?{providerDigest:'b'.repeat(64)}:{})}),
      reviewAssociate:item=>{if(mode==='uncertain')throw new Error('PRIVATE');return {id:item.id};}});
  }
});

test('pending source review HTTP requires same origin and a fresh explicit decision', async () => {
  for (const mode of ['keep','undo','uncertain']) {
    let pending=true;const revision='a'.repeat(64),url='/api/google-photos/media/fixture-id?w=2560&h=1440';
    await withReviewAuthServer(async f=>{
      const headers={Origin:f.origin,'Content-Type':'application/json'},path='/api/admin/google-photos/review-status';
      assert.equal((await f.request(path,{'Content-Type':'application/json'},'POST',{url})).status,403);
      assert.equal((await f.request(path,{Origin:'https://other.invalid','Content-Type':'application/json'},'POST',{url})).status,403);
      assert.deepEqual(f.calls.pendingReads,[]);
      assert.equal((await f.request(path,headers,'POST',{url:'/api/google-photos/media/../bad'})).status,400);
      const seen=await f.request(path,headers,'POST',{url});assert.equal(seen.status,200);
      assert.deepEqual(JSON.parse(seen.body),{pending:true,revision});assert.doesNotMatch(seen.body,/PRIVATE|googleusercontent|session/);
      const resolve='/api/admin/google-photos/review-resolve';
      assert.equal((await f.request(resolve,headers,'POST',{url,choice:'delete',revision})).status,400);
      assert.equal((await f.request(resolve,headers,'POST',{url,choice:'keep',revision:'b'.repeat(64)})).status,409);
      assert.deepEqual(f.calls.pendingResolutions,[]);
      const result=await f.request(resolve,headers,'POST',{url,choice:mode==='uncertain'?'undo':mode,revision});
      if(mode==='uncertain') {
        assert.equal(result.status,503);assert.equal(JSON.parse(result.body).uncertain,true);assert.doesNotMatch(result.body,/PRIVATE/);
      } else {assert.equal(result.status,200);assert.deepEqual(JSON.parse(result.body),{ok:true});}
      assert.deepEqual(f.calls.pendingResolutions,[{id:'fixture-id',epoch:0,revision,choice:mode==='uncertain'?'undo':mode}]);
      assert.deepEqual(JSON.parse((await f.request(path,headers,'POST',{url})).body),{pending:false});
      assert.equal((await f.request(resolve,headers,'POST',{url,choice:'undo',revision})).status,409);
      assert.equal(f.calls.pendingResolutions.length,1);
    },{realAccessBoundary:true,reviewPending:()=>pending?{pending:true,revision,private:'PRIVATE'}:{pending:false},
      reviewResolve:id=>{pending=false;if(mode==='uncertain')throw new Error('PRIVATE');return {id};}});
  }
});

test('rowless pending review refuses destructive undo after edits and can keep them', async () => {
  const revision='a'.repeat(64),url='/api/google-photos/media/fixture-id?w=2560&h=1440';let pending=true;
  await withReviewAuthServer(async f=>{
    const headers={Origin:f.origin,'Content-Type':'application/json'},status='/api/admin/google-photos/review-status',resolve='/api/admin/google-photos/review-resolve';
    assert.deepEqual(JSON.parse((await f.request(status,headers,'POST',{url})).body),{pending:true,revision,created:true,undoAvailable:false});
    assert.equal((await f.request(resolve,headers,'POST',{url,revision,choice:'undo'})).status,409);
    assert.deepEqual(f.calls.pendingResolutions,[]);
    const result=await f.request(resolve,headers,'POST',{url,revision,choice:'keep'});
    assert.deepEqual(JSON.parse(result.body),{ok:true,feedStatus:'not-selected'});
    assert.deepEqual(f.calls.pendingResolutions,[{id:'fixture-id',epoch:0,revision,choice:'keep'}]);
  },{realAccessBoundary:true,reviewPending:()=>pending?{pending:true,revision,created:true,undoAvailable:false}:{pending:false},
    reviewResolve:id=>{pending=false;return {id,needsRefresh:true};}});
});

test('keeping a reviewed missing image starts only a preserve-existing download', async () => {
  for(const choice of ['keep','undo']){
    const revision='a'.repeat(64),url='/api/google-photos/media/fixture-id?w=2560&h=1440';let pending=true;
    await withReviewAuthServer(async f=>{
      const headers={Origin:f.origin,'Content-Type':'application/json'},status='/api/admin/google-photos/review-status',resolve='/api/admin/google-photos/review-resolve';
      assert.deepEqual(JSON.parse((await f.request(status,headers,'POST',{url})).body),{pending:true,revision,missing:true});
      const result=await f.request(resolve,headers,'POST',{url,revision,choice});
      assert.equal(result.status,200);
      assert.deepEqual(JSON.parse(result.body),choice==='keep'?{ok:true,localStatus:'pending',feedStatus:'not-selected'}:{ok:true});
      assert.equal(f.calls.reviewDownloads.length,choice==='keep'?1:0);
      if(choice==='keep'){assert.deepEqual(f.calls.reviewDownloads[0].options,{preserveExisting:true});assert.deepEqual([...f.calls.reviewDownloads[0].priority],['fixture-id']);}
    },{realAccessBoundary:true,reviewPending:()=>pending?{pending:true,revision,missing:true}:{pending:false},
      reviewGoogle:()=>({cache:{id:'fixture-id'},media:{status:'absent'}}),reviewResolve:id=>{pending=false;return choice==='keep'?{id,needsDownload:true}:{id};}});
  }
});

test('private Picker review cleans up only its own same-authorization session', async () => {
  for (const end of ['cancel','disconnect','delete-failure']) {
    await withReviewAuthServer(async f=>{
      const client=f.connect();await client.startReview(recoveryRequest);
      if (end==='disconnect') client.disconnect();
      else assert.deepEqual(await client.cancelReview(recoveryRequest),{ok:true});
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(f.calls.reviewDeletes,[{id:'picker-session',epoch:0}]);
      assert.deepEqual(f.calls.deletedSessions,[]);assert.equal(f.calls.sandboxSyncs,0);
    },{reviewDelete:async()=>{if(end==='delete-failure')throw new Error('PRIVATE');return true;}});
  }
  await withReviewAuthServer(async f=>{
    const client=f.connect();await client.startReview(recoveryRequest);f.changeCredentials();
    await client.cancelReview(recoveryRequest);
    assert.deepEqual(f.calls.reviewDeletes,[]);assert.equal(f.calls.sandboxSyncs,0);
  });
  for (const changed of [false,true]) {
    let release,started;
    const barrier=new Promise(resolve=>{release=resolve;}),began=new Promise(resolve=>{started=resolve;});
    await withReviewAuthServer(async f=>{
      const client=f.connect(),responses=[];
      const pending=client.invoke('google-photos-review-start',recoveryRequest,result=>responses.push(result));
      await began;await client.cancelReview(recoveryRequest);await client.cancelReview(recoveryRequest);
      if (changed) f.changeCredentials();
      release({id:'picker-session',pickerUri:'https://photos.google.com/picker/session'});
      await pending;await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(responses,[]);assert.deepEqual(f.calls.reviewDeletes,changed?[]:[{id:'picker-session',epoch:0}]);
    },{savedPicker:async()=>{started();return barrier;}});
  }
});

test('private Picker review rejects stale authorization and sanitizes errors', async () => {
  for (const mode of ['changed-authorization','provider-error','invalid-result']) {
    await withReviewAuthServer(async f => {
      const a=f.connect(), id=recoveryRequest;
      await a.startReview(id);
      if (mode==='changed-authorization') f.changeCredentials();
      const result=await a.previewReview(id,0);
      assert.equal(result.ok,false);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE|fixture-secret|picker-session/);
      assert.deepEqual(a.events,[]); assert.equal(f.calls.sandboxSyncs,0);
      await a.cancelReview(id);
    }, {reviewPreview:async (_session,index) => {
      if (mode==='provider-error') throw new Error('PRIVATE fixture-secret');
      return {index,total:1,preview: mode==='invalid-result' ? 'PRIVATE' : Buffer.from('fixture')};
    }});
  }
});

test('private Picker review does not acknowledge a session that finishes after cancellation', () => {
  let release, started;
  const barrier=new Promise(resolve=>{release=resolve;});
  const began=new Promise(resolve=>{started=resolve;});
  return withReviewAuthServer(async f => {
    const a=f.connect(), responses=[];
    const pending=a.invoke('google-photos-review-start',recoveryRequest,result=>responses.push(result));
    await began; await a.cancelReview(recoveryRequest);
    release({id:'picker-session',pickerUri:'https://photos.google.com/picker/session'});
    await pending; assert.deepEqual(responses,[]); assert.equal(f.calls.sandboxSyncs,0);
  }, {savedPicker:async()=>{started();return barrier;}});
});

test('private new-only batch returns counts, protects notes and feeds, and does not replay',()=>{
  const items=[{id:'FRESH'},{id:'NOTE'},{id:'FEED'},{id:'VIDEO'}];
  const inventory=callback=>callback({status:'available',complete:true,googleIds:['FEED']},{});
  return withReviewAuthServer(async f=>{
    const a=f.connect(),b=f.connect();await a.startReview(recoveryRequest);
    assert.equal((await b.confirmNewBatch(recoveryRequest)).ok,false);
    const result=await a.confirmNewBatch(recoveryRequest);
    assert.deepEqual(result,{ok:true,addedCount:1,reviewIndexes:[1,2],nonPhotoCount:1,localStatus:'pending',feedStatus:'not-selected'});
    assert.doesNotMatch(JSON.stringify(result),/FRESH|NOTE|FEED|VIDEO|PRIVATE|fixture/);
    assert.equal(f.calls.reviewBatches.length,1);assert.equal(f.calls.reviewBatchAppends.length,1);
    assert.deepEqual([...f.calls.reviewBatchAppends[0].protectedIds].sort(),['FEED','NOTE','URL_NOTE']);
    assert.deepEqual(f.calls.reviewDownloads[0].items,[{id:'FRESH'}]);
    assert.equal(f.calls.reviewDownloads[0].options.preserveExisting,true);
    assert.equal((await a.confirmNewBatch(recoveryRequest)).ok,false);
    await a.cancelReview(recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.reviewDeletes.length,0);assert.deepEqual(b.events,[]);
  },{referenceInventory:inventory,reviewKeys:()=>new Set(['google:NOTE','url:/api/google-photos/media/URL_NOTE?w=5']),
    reviewBatch:async (_session,{observeSelected})=>observeSelected(items),
    reviewBatchAppend:(_items,_session,_epoch,protectedIds)=>{
      assert.deepEqual([...protectedIds].sort(),['FEED','NOTE','URL_NOTE']);
      return {rows:[{id:'FRESH'}],reviewIndexes:[1,2],nonPhotos:1};
    }});
});

test('unconfigured reviewed batch requires explicit unknown-feed acknowledgement and protects known owners',()=>{
  const items=[{id:'FRESH'},{id:'NOTE'},{id:'LOCAL'},{id:'VIDEO'}];
  return withReviewAuthServer(async f=>{
    const a=f.connect(),b=f.connect(),started=await a.startReview(recoveryRequest);
    assert.equal(started.manualFeedInventory,'unconfigured');
    assert.equal((await b.confirmNewBatch(recoveryRequest,{acknowledgeUnknownManualFeeds:true})).ok,false);
    for (const options of [undefined,{}, {acknowledgeUnknownManualFeeds:false}, {acknowledgeUnknownManualFeeds:'true'}]) {
      assert.deepEqual(await a.confirmNewBatch(recoveryRequest,options),{ok:false,reason:'manual-feeds-unchecked'});
    }
    assert.equal(f.calls.reviewBatches.length,0);assert.equal(f.calls.reviewBatchAppends.length,0);assert.equal(f.calls.reviewDownloads.length,0);
    const result=await a.confirmNewBatch(recoveryRequest,{acknowledgeUnknownManualFeeds:true});
    assert.deepEqual(result,{ok:true,addedCount:1,reviewIndexes:[1,2],nonPhotoCount:1,localStatus:'pending',feedStatus:'not-selected'});
    assert.doesNotMatch(JSON.stringify(result),/FRESH|NOTE|LOCAL|VIDEO|PRIVATE/);
    assert.equal(f.calls.reviewBatches.length,1);assert.equal(f.calls.reviewBatchAppends.length,1);
    assert.deepEqual([...f.calls.reviewBatchAppends[0].protectedIds].sort(),['LOCAL','NOTE']);
    assert.deepEqual(f.calls.reviewDownloads[0].options,{preserveExisting:true});
    assert.equal((await a.confirmNewBatch(recoveryRequest,{acknowledgeUnknownManualFeeds:true})).ok,false);
    await a.cancelReview(recoveryRequest);assert.deepEqual(b.events,[]);
  },{referenceInventory:null,reviewKeys:()=>new Set(['google:NOTE']),reviewLocalIds:()=>new Set(['LOCAL']),
    reviewBatch:async (_session,{observeSelected})=>observeSelected(items),
    reviewBatchAppend:(_items,_session,_epoch,protectedIds)=>{
      assert.deepEqual([...protectedIds].sort(),['LOCAL','NOTE']);
      return {rows:[{id:'FRESH'}],reviewIndexes:[1,2],nonPhotos:1};
    }});
});

test('unconfigured reviewed batch preserves real fixture rows, files and known owners',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-unconfigured-'));
  const cache=path.join(directory,'cache.json'),media=path.join(directory,'google_photos_media');
  fs.mkdirSync(media);
  const old={id:'CACHED',url:'/api/google-photos/media/CACHED',custom:{untouched:true}};
  fs.writeFileSync(cache,JSON.stringify([old]));fs.writeFileSync(path.join(media,'FILE.jpg'),'old synthetic image');
  const before=fs.readFileSync(cache);
  const service=syntheticGoogleExchange(()=>assert.fail('no provider access'),undefined,undefined,fs,cache,
    {NODE_ENV:'isolated-review-fixture'}).service;
  const photo=id=>({id,type:'PHOTO',mediaFile:{baseUrl:`https://lh3.googleusercontent.com/${id}`,mimeType:'image/jpeg'}});
  const items=['NEW','CACHED','FILE','NOTE','LOCAL'].map(photo).concat([{id:'VIDEO',type:'VIDEO'}]);
  try {
    await withReviewAuthServer(async f=>{
      const client=f.connect();assert.equal((await client.startReview(recoveryRequest)).manualFeedInventory,'unconfigured');
      assert.equal((await client.confirmNewBatch(recoveryRequest)).reason,'manual-feeds-unchecked');
      assert.deepEqual(fs.readFileSync(cache),before);
      const result=await client.confirmNewBatch(recoveryRequest,{acknowledgeUnknownManualFeeds:true});
      assert.deepEqual(result,{ok:true,addedCount:1,reviewIndexes:[1,2,3,4],nonPhotoCount:1,localStatus:'pending',feedStatus:'not-selected'});
      const rows=JSON.parse(fs.readFileSync(cache,'utf8'));
      assert.deepEqual(rows[0],old);assert.equal(rows[1].id,'NEW');assert.equal(rows.length,2);
      assert.equal(fs.readFileSync(path.join(media,'FILE.jpg'),'utf8'),'old synthetic image');
      await client.cancelReview(recoveryRequest);
    },{referenceInventory:null,reviewKeys:()=>new Set(['google:NOTE']),reviewLocalIds:()=>new Set(['LOCAL']),
      reviewBatch:async (_session,{observeSelected})=>observeSelected(items),
      reviewBatchAppend:(...args)=>service.appendReviewedNewMediaItems(...args)});
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('unconfigured existing overlap requires acknowledged batch and preserves real owner data',async()=>{
  for (const {missing,rowless,choice} of [
    {missing:false,rowless:false,choice:'undo'}, {missing:true,rowless:false,choice:'undo'},
    {missing:false,rowless:true,choice:'undo'}, {missing:false,rowless:true,choice:'keep'}
  ]) {
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-existing-'));
    const cache=path.join(directory,'cache.json'),media=path.join(directory,'google_photos_media');
    fs.mkdirSync(media);
    const service=syntheticGoogleExchange(()=>assert.fail('no provider access'),undefined,undefined,fs,cache,
      {NODE_ENV:'isolated-review-fixture'}).service;
    const id='fixture-id',epoch=service.getGoogleAuthorizationEpoch();
    const old=rowless?null:{id,url:service.buildGooglePhotoProxyUrl(id),source:'google_photos',googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7,custom:{preserved:true}};
    const other={id:'OTHER',url:'/api/google-photos/media/OTHER',custom:'untouched'},original=rowless?[other]:[old,other];
    const file=path.join(media,id+'.jpg');fs.writeFileSync(cache,JSON.stringify(original));
    if(!missing)fs.writeFileSync(file,'old-image');
    const before=fs.readFileSync(cache),digest=missing?'absent':require('node:crypto').createHash('sha256').update('old-image').digest('hex');
    try {
      assert.throws(()=>service.associateReviewedExistingMediaItem(fixtureReviewItem,'picker-session',epoch,old,digest));
      assert.deepEqual(fs.readFileSync(cache),before);
      await withReviewAuthServer(async f=>{
        const client=f.connect(),otherClient=f.connect();
        assert.equal((await client.startReview(recoveryRequest)).manualFeedInventory,'unconfigured');
        const unacknowledged=await client.previewReview(recoveryRequest,0);
        assert.equal(unacknowledged.legacy.comparisonReady,false);
        assert.notEqual(unacknowledged.legacy.recoveryReady,true);
        assert.equal((await client.confirmExisting(recoveryRequest,0,missing)).ok,false);
        assert.equal((await client.confirmNewBatch(recoveryRequest)).reason,'manual-feeds-unchecked');
        assert.deepEqual(fs.readFileSync(cache),before);
        const batch=await client.confirmNewBatch(recoveryRequest,{acknowledgeUnknownManualFeeds:true});
        assert.deepEqual(batch.reviewIndexes,[0]);assert.equal(batch.addedCount,0);
        const preview=await client.previewReview(recoveryRequest,0);
        assert.equal(preview.legacy.feedInventory,'unconfigured');assert.equal(preview.legacy.memberships,null);
        assert.equal(missing ? preview.legacy.recoveryReady : preview.legacy.comparisonReady,true);
        assert.equal((await otherClient.confirmExisting(recoveryRequest,0,missing)).ok,false);
        assert.deepEqual(await client.confirmExisting(recoveryRequest,0,missing),{ok:true,localStatus:'existing',undoAvailable:true});
        const pending=service.getPendingSourceReview(id);assert.equal(pending.pending,true);
        assert.equal(Boolean(pending.missing),missing);assert.equal(Boolean(pending.created),rowless);
        assert.deepEqual(JSON.parse(fs.readFileSync(cache,'utf8')).find(row=>row.id==='OTHER'),other);
        if(missing)assert.equal(fs.existsSync(file),false);else assert.equal(fs.readFileSync(file,'utf8'),'old-image');
        assert.deepEqual(service.resolvePendingSourceReview(id,epoch,pending.revision,choice),rowless?{id,needsRefresh:true}:{id});
        const resolved=JSON.parse(fs.readFileSync(cache,'utf8'));
        if(choice==='undo')assert.deepEqual(resolved,original);
        else {assert.deepEqual(resolved.find(row=>row.id==='OTHER'),other);assert.equal(resolved.find(row=>row.id===id).googleBaseUrl,fixtureReviewItem.mediaFile.baseUrl);}
        assert.deepEqual(f.calls.reviewDownloads,[]);await client.cancelReview(recoveryRequest);
      },{referenceInventory:null,reviewKeys:()=>new Set(['google:fixture-id']),
        reviewGoogle:value=>service.observeGoogleReviewOwners(value),reviewLocalPreview:async()=>Buffer.from('old-image'),
        reviewBatchAppend:(...args)=>service.appendReviewedNewMediaItems(...args),
        reviewAssociate:(...args)=>service.associateReviewedExistingMediaItem(...args)});
    } finally {fs.rmSync(directory,{recursive:true,force:true});}
  }
});

test('unconfigured existing overlap refuses a changed local owner before association',async()=>{
  let changed=false;
  const old={id:'fixture-id',googleBaseUrl:'https://lh3.googleusercontent.com/old',rating:4};
  await withReviewAuthServer(async f=>{
    const client=f.connect();await client.startReview(recoveryRequest);
    await client.confirmNewBatch(recoveryRequest,{acknowledgeUnknownManualFeeds:true});
    assert.equal((await client.previewReview(recoveryRequest,0)).legacy.comparisonReady,true);
    changed=true;assert.equal((await client.confirmExisting(recoveryRequest,0)).ok,false);
    assert.deepEqual(f.calls.reviewAssociations,[]);await client.cancelReview(recoveryRequest);
  },{referenceInventory:null,reviewKeys:()=>new Set(['google:fixture-id']),
    reviewLocalIds:()=>new Set(changed?['fixture-id']:[]),
    reviewGoogle:()=>({cache:old,media:{status:'nonempty',stamp:['1','2','3','4','5']}}),
    reviewBatchAppend:()=>({rows:[],reviewIndexes:[0],nonPhotos:0})});
});

test('reviewed new batch announces a selected Google feed without hiding refresh failure', async () => {
  for (const fail of [false,true]) {
    let rows=[],broadcasts=0;
    const inventory=callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]},
      {list:()=>({complete:true,feeds:[]}),read:()=>null});
    await withReviewAuthServer(async f=>{
      const client=f.connect();await client.startReview(recoveryRequest);
      const result=await client.confirmNewBatch(recoveryRequest);
      assert.equal(result.ok,true);assert.equal(result.addedCount,1);assert.equal(result.feedStatus,fail?'unavailable':'announced');
      assert.equal(broadcasts,1);assert.equal(f.state.photosList[0].url,'/fixtures/new.svg');
      assert.equal(f.calls.reviewBatchAppends.length,1);assert.equal(f.calls.reviewDownloads.length,1);
      await client.cancelReview(recoveryRequest);
    },{referenceInventory:inventory,currentCategory:'Google Photos',externalReader:()=>({'Google Photos':rows}),
      broadcastImpl:()=>{broadcasts++;if(fail)throw new Error('fixture broadcast failure');},
      reviewBatchAppend:items=>{rows=[{url:'/fixtures/new.svg',title:'New fixture',rating:7,source:'google_photos'}];return {rows:items,reviewIndexes:[],nonPhotos:0};}});
  }
});

test('reviewed new batch applies playback policy without pruning the retained cache', async () => {
  const now=new Date().toISOString();
  const rows=Array.from({length:13},(_,index)=>({id:`old-${index}`,url:`/fixtures/old-${index}.svg`,title:`Old ${index}`,source:'google_photos',addedAt:now}));
  const inventory=callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]},
    {list:()=>({complete:true,feeds:[]}),read:()=>null});
  await withReviewAuthServer(async f=>{
    const client=f.connect();await client.startReview(recoveryRequest);
    const result=await client.confirmNewBatch(recoveryRequest);
    assert.equal(result.ok,true);assert.equal(result.feedStatus,'announced');
    assert.equal(rows.length,14,'retained rows are not pruned');assert.equal(f.state.photosList.length,12,'playback observes the configured cap');
    assert.equal(f.state.photosList.some(photo=>photo.url==='/fixtures/new.svg'),true);
    assert.deepEqual(f.calls.googleReads,[{readOnly:true}]);await client.cancelReview(recoveryRequest);
  },{referenceInventory:inventory,currentCategory:'Google Photos',googleRows:()=>rows,
    stateOverrides:{poolPolicies:{'Google Photos':{maxPhotos:12,retentionDays:3650}}},
    reviewBatchAppend:items=>{rows.push({id:'fixture-id',url:'/fixtures/new.svg',title:'New fixture',source:'google_photos',addedAt:now});return {rows:items,reviewIndexes:[],nonPhotos:0};}});
});

test('reviewed new batch finishes feed update after the saving socket disconnects', async () => {
  let rows=[],broadcasts=0,release,started;
  const gate=new Promise(resolve=>{release=resolve;}),began=new Promise(resolve=>{started=resolve;});
  const inventory=callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]},
    {list:()=>({complete:true,feeds:[]}),read:()=>null});
  await withReviewAuthServer(async f=>{
    const client=f.connect(),responses=[];await client.startReview(recoveryRequest);
    const running=client.invoke('google-photos-review-confirm-new-batch',recoveryRequest,value=>responses.push(value));
    await began;client.disconnect();release();await running;
    assert.deepEqual(responses,[]);assert.equal(broadcasts,1);assert.equal(f.state.photosList[0].url,'/fixtures/new.svg');
    assert.equal(f.calls.reviewBatchAppends.length,1);assert.equal(f.calls.reviewDownloads.length,1);assert.deepEqual(f.calls.reviewDeletes,[]);
  },{referenceInventory:inventory,currentCategory:'Google Photos',externalReader:()=>({'Google Photos':rows}),
    broadcastImpl:()=>{broadcasts++;},reviewBatch:async (_session,options)=>{const result=options.observeSelected([fixtureReviewItem]);started();await gate;return result;},
    reviewBatchAppend:items=>{rows=[{url:'/fixtures/new.svg',title:'New fixture',rating:7,source:'google_photos'}];return {rows:items,reviewIndexes:[],nonPhotos:0};}});
});

test('batch overlap review rejects a reordered provider selection',()=>{
  const item=id=>({id,type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/private'}});
  const original=[item('FRESH'),item('OLD')];let next=item('OLD');
  const inventory=callback=>callback({status:'available',complete:true,googleIds:[]},
    {list:()=>({complete:true,feeds:[]}),read:()=>null});
  return withReviewAuthServer(async f=>{
    const a=f.connect();await a.startReview(recoveryRequest);
    assert.deepEqual((await a.confirmNewBatch(recoveryRequest)).reviewIndexes,[1]);
    assert.equal((await a.previewReview(recoveryRequest,1)).ok,true);
    next=item('DIFFERENT');
    const changed=await a.previewReview(recoveryRequest,1);
    assert.equal(changed.ok,false);assert.doesNotMatch(JSON.stringify(changed),/DIFFERENT|OLD|PRIVATE/);
    assert.equal((await a.previewReview(recoveryRequest,0)).ok,false);
    assert.equal(f.calls.reviewAssociations.length,0);
    await a.cancelReview(recoveryRequest);
  },{referenceInventory:inventory,reviewKeys:()=>new Set(),
    reviewBatch:async (_session,{observeSelected})=>observeSelected(original),
    reviewBatchAppend:()=>({rows:[{id:'FRESH'}],reviewIndexes:[1],nonPhotos:0}),
    reviewPreview:async (_session,index)=>({index,total:2,preview:Buffer.from('image'),item:next}),
    reviewReceipt:result=>({id:result.item.id,providerDigest:require('node:crypto').createHash('sha256').update(JSON.stringify(result.item)).digest('hex'),
      previewDigest:require('node:crypto').createHash('sha256').update(result.preview).digest('hex')}),
    reviewGoogle:()=>({cache:null,media:{status:'nonempty',stamp:['1','2','3','4','5']}})});
});

test('private new-only batch fails closed on missing owners and uncertain publication',async()=>{
  for(const mode of ['bad-notes','async-inventory','uncertain']) {
    const inventory=callback=>mode==='async-inventory'
      ? Promise.resolve().then(()=>callback({status:'available',complete:true,googleIds:[]},{}))
      : callback({status:'available',complete:true,googleIds:[]},{});
    await withReviewAuthServer(async f=>{
      const a=f.connect(),started=await a.startReview(recoveryRequest);
      if(mode!=='uncertain'){assert.deepEqual(started,{ok:false,reason:'review-unavailable'});assert.equal(f.calls.picker,0);return;}
      const result=await a.confirmNewBatch(recoveryRequest);
      assert.equal(result.ok,false);assert.equal(Boolean(result.uncertain),mode==='uncertain');
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE|fixture-session/);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.calls.reviewBatchAppends.length,mode==='uncertain'?1:0);
      assert.equal(f.calls.reviewDownloads.length,0);
      if(mode==='uncertain') assert.equal((await a.confirmNewBatch(recoveryRequest)).ok,false);
      await a.cancelReview(recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.calls.reviewDeletes.length,mode==='uncertain'?0:1);
    },{referenceInventory:inventory,
      reviewKeys:()=>mode==='bad-notes'?null:new Set(),
      reviewBatchAppend:()=>{throw new Error('PRIVATE uncertain');}});
  }
});

test('assembled private Picker review preserves old owners and handles new and uncertain saves', {timeout:12000}, async () => {
  const sharp=require('sharp'), png=await sharp({create:{width:4,height:4,channels:3,background:'#2196f3'}}).png().toBuffer();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-assembled-'));
  const cachePath=path.join(dir,'cache.json'), jsonPath=path.join(dir,'comments.json'), mediaDir=path.join(dir,'google_photos_media');
  fs.writeFileSync(cachePath,'[]');fs.writeFileSync(jsonPath,'{}');fs.mkdirSync(mediaDir);
  const oldMedia=path.join(mediaDir,'PRIVATE_ITEM.jpg');
  const oldImage=await sharp({create:{width:4,height:4,channels:3,background:'#d06020'}}).png().toBuffer();
  fs.writeFileSync(oldMedia,oldImage);
  const commentStore=require('./services/photoComments.js').createPhotoCommentStore({jsonPath});
  commentStore.write({url:'/api/google-photos/media/PRIVATE_ITEM'},'PRIVATE_NOTE','');
  commentStore.write({url:'/api/google-photos/media/NOTE_ONLY'},'PRIVATE_NOTE_ONLY','');
  const {DatabaseSync}=require('node:sqlite'), {initializeManualFeedStore}=require('./services/manualFeedStore.js');
  const db=new DatabaseSync(':memory:'), feedStore=initializeManualFeedStore(db);
  const feed=feedStore.create({requestId:'33333333-3333-4333-8333-333333333333',name:'PRIVATE_FEED',members:[{source:'google',id:'PRIVATE_ITEM'}]},()=>true);
  const beforeCache=fs.readFileSync(cachePath), beforeComment=fs.readFileSync(jsonPath), beforeMedia=fs.readFileSync(oldMedia);
  const beforeChanges=db.prepare('SELECT total_changes() AS count').get().count, requests=[];
  let sessions=0,failAfterRename=false,selection='all';
  const fixtureFs={...fs,renameSync:(from,to)=>{
    const result=fs.renameSync(from,to);
    if (failAfterRename && to===cachePath) {failAfterRename=false;throw new Error('synthetic post-rename failure');}
    return result;
  }};
  const {service}=syntheticGoogleExchange(async (url,options={}) => {
    requests.push(String(url));
    if (url==='https://oauth2.googleapis.com/token') return new Response(JSON.stringify({access_token:'fixture-access',expires_in:3600}));
    if (url==='https://photospicker.googleapis.com/v1/sessions') return new Response(JSON.stringify({id:++sessions===1?'PRIVATE_SESSION':`PRIVATE_SESSION_${sessions}`,pickerUri:'https://photos.google.com/picker/session'}));
    if (String(url).startsWith('https://photospicker.googleapis.com/v1/mediaItems?')) {
      assert.equal(options.headers.Authorization,'Bearer fixture-access');
      const all=[
        {id:'PRIVATE_ITEM',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/PRIVATE_IMAGE',mimeType:'image/png'}},
        {id:'NEW_ITEM',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/NEW_IMAGE',mimeType:'image/png'}},
        {id:'UNCERTAIN_ITEM',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/UNCERTAIN_IMAGE',mimeType:'image/png'}},
        {id:'BATCH_NEW',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/BATCH_IMAGE',mimeType:'image/png'}},
        {id:'NOTE_ONLY',type:'PHOTO',mediaFile:{baseUrl:'https://lh3.googleusercontent.com/NOTE_IMAGE',mimeType:'image/png'}},
        {id:'VIDEO_ONLY',type:'VIDEO'}
      ];
      return new Response(JSON.stringify({mediaItems:selection==='new'?[all[1]]:selection==='uncertain'?[all[2]]:all}));
    }
    if (['PRIVATE_IMAGE','NEW_IMAGE','UNCERTAIN_IMAGE','BATCH_IMAGE'].some(name=>String(url).startsWith(`https://lh3.googleusercontent.com/${name}=`))) {
      assert.equal(options.headers.Authorization,'Bearer fixture-access');assert.equal(options.redirect,'error');return new Response(png);
    }
    if (url==='https://photospicker.googleapis.com/v1/sessions/PRIVATE_SESSION' && options.method==='DELETE') {
      assert.equal(options.headers.Authorization,'Bearer fixture-access');assert.equal(options.redirect,'error');return new Response(null,{status:204});
    }
    assert.fail('unexpected synthetic provider request');
  }, undefined, sharp, fixtureFs, cachePath, {NODE_ENV:'isolated-review-fixture',LUMINA_MANUAL_FEEDS_DIR:dir});
  const originalDownload=service.downloadSyncMediaItems;let download;
  service.downloadSyncMediaItems=(...args)=>{download=originalDownload(...args);return download;};
  let observed;
  const withManualReferenceInventory=callback=>feedStore.withReferenceInventory((inventory,reader)=>{observed=callback(inventory,reader);return observed;});
  const app=require('express')(),server=http.createServer(app),{Server}=require('socket.io');
  app.use(require('express').json());
  const {io:connect}=require('../client/node_modules/socket.io-client'),io=new Server(server);
  loadRoutes(service)({app,io,state:{currentCategory:'Scenic',photosList:[],widgets:{},searchKeywords:{},feedConfigs:{},poolPolicies:{},excludedKeywords:[],manualLocation:{}},collections:{},withManualReferenceInventory,readPhotoCommentForReview:photo=>commentStore.readForReview(photo),readPhotoCommentKeysForReview:()=>commentStore.reviewKeys(),readLocalGoogleIdsForReview:()=>new Set(),readGoogleForReview:id=>service.observeGoogleReviewOwners(id),getWeatherData:()=>null,setWeatherData(){},port:0});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}`,a=connect(url,{transports:['websocket']}),b=connect(url,{transports:['websocket']});
  const connected=socket=>new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
  const emit=(socket,event,...args)=>new Promise((resolve,reject)=>socket.timeout(2000).emit(event,...args,(err,data)=>err?reject(err):resolve(data)));
  try {
    await Promise.all([connected(a),connected(b)]);
    assert.deepEqual(await emit(a,'google-photos-review-start',recoveryRequest),{ok:true,pickerUrl:'https://photos.google.com/picker/session/autoclose'});
    assert.equal((await emit(b,'google-photos-review-preview',recoveryRequest,0)).ok,false);
    const result=await emit(a,'google-photos-review-preview',recoveryRequest,0);
    assert.equal(result.ok,true);assert.equal(result.index,0);assert.equal(result.total,6);
    assert.ok(Buffer.isBuffer(result.preview));assert.deepEqual([...result.preview.subarray(0,3)],[0xff,0xd8,0xff]);
    assert.deepEqual(Object.keys(result).sort(),['index','legacy','ok','preview','total']);
    assert.ok(Buffer.isBuffer(result.legacy.preview));assert.equal(result.legacy.previewStatus,'available');
    assert.notDeepEqual(result.legacy.preview,result.preview);
    assert.deepEqual({...result.legacy,preview:null},{cache:'absent',media:'nonempty',commentPresent:true,feedInventory:'available',memberships:[{name:'PRIVATE_FEED',playbackEnabled:false,position:1}],comparisonReady:true,previewStatus:'available',preview:null});
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_SESSION|PRIVATE_ITEM|PRIVATE_IMAGE|PRIVATE_NOTE|fixture-access/);
    assert.equal(observed.id,'PRIVATE_ITEM');assert.equal(observed.comment,'PRIVATE_NOTE');
    assert.equal(observed.google.cache,null);assert.equal(observed.google.media.status,'nonempty');assert.equal(observed.google.media.stamp.length,5);
    assert.deepEqual(observed.memberships,[{feedId:feed.id,name:'PRIVATE_FEED',playbackEnabled:false,ordinal:0}]);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    assert.deepEqual(fs.readFileSync(cachePath),beforeCache);assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);assert.deepEqual(fs.readFileSync(oldMedia),beforeMedia);
    assert.equal(requests.length,4);await emit(a,'google-photos-review-cancel',recoveryRequest);
    await new Promise(resolve=>setImmediate(resolve));assert.equal(requests.length,5);
    selection='new';assert.equal((await emit(a,'google-photos-review-start',recoveryRequest)).ok,true);
    assert.equal((await emit(b,'google-photos-review-confirm-new-batch',recoveryRequest)).ok,false);
    assert.deepEqual(fs.readFileSync(cachePath),beforeCache);
    const saved=await emit(a,'google-photos-review-confirm-new-batch',recoveryRequest);
    assert.deepEqual(saved,{ok:true,addedCount:1,reviewIndexes:[],nonPhotoCount:0,localStatus:'pending',feedStatus:'not-selected'});assert.ok(download);await download;
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath,'utf8')).map(row=>row.id),['NEW_ITEM']);
    assert.deepEqual(fs.readFileSync(path.join(mediaDir,'NEW_ITEM.jpg')),png);
    assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);assert.deepEqual(fs.readFileSync(oldMedia),beforeMedia);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    assert.equal((await emit(a,'google-photos-review-confirm-new-batch',recoveryRequest)).ok,false);
    assert.equal((await emit(a,'google-photos-review-preview',recoveryRequest,0)).ok,false,'a new item is not an overlap in the completed batch');
    const beforeNewSession=requests.length;
    await emit(a,'google-photos-review-cancel',recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.length,beforeNewSession,'a published session is retained, not deleted');
    assert.equal((await emit(a,'google-photos-review-start',recoveryRequest)).ok,true);
    const again=await emit(a,'google-photos-review-preview',recoveryRequest,0);
    assert.equal(again.ok,true);assert.equal(again.legacy.cache,'present');
    const beforeExisting=fs.readFileSync(cachePath), oldDownload=download;
    assert.deepEqual(await emit(a,'google-photos-review-confirm-existing',recoveryRequest,0,false),{ok:true,localStatus:'existing',undoAvailable:true});
    assert.equal(download,oldDownload,'reviewed association does not download or replace the old image');
    const associated=service.observeGoogleReviewOwners('NEW_ITEM').cache;
    assert.ok(associated.__luminaGoogleSourceUndoV1);assert.equal(associated.__luminaGoogleSourceUndoV1.mediaDigest,require('node:crypto').createHash('sha256').update(png).digest('hex'));
    assert.deepEqual(fs.readFileSync(path.join(mediaDir,'NEW_ITEM.jpg')),png);
    assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    const selectedUrl=service.buildGooglePhotoProxyUrl('NEW_ITEM');
    const post=async (route,body)=>{const response=await fetch(url+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:url},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
    const pending=await post('/api/admin/google-photos/review-status',{url:selectedUrl});
    assert.equal(pending.status,200);assert.equal(pending.body.pending,true);assert.match(pending.body.revision,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(pending),/PRIVATE|googleusercontent|SESSION|NEW_ITEM/);
    const freshService=syntheticGoogleExchange(()=>assert.fail('pending recovery must not contact the provider'),undefined,sharp,fixtureFs,cachePath,
      {NODE_ENV:'isolated-review-fixture',LUMINA_MANUAL_FEEDS_DIR:dir}).service;
    assert.deepEqual(freshService.getPendingSourceReview('NEW_ITEM'),pending.body,'a new service instance derives the same pending decision from disk');
    assert.deepEqual(await post('/api/admin/google-photos/review-resolve',{url:selectedUrl,choice:'undo',revision:pending.body.revision}),{status:200,body:{ok:true}});
    assert.deepEqual(await post('/api/admin/google-photos/review-status',{url:selectedUrl}),{status:200,body:{pending:false}});
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath,'utf8')),JSON.parse(beforeExisting));assert.deepEqual(fs.readFileSync(path.join(mediaDir,'NEW_ITEM.jpg')),png);
    const beforeRetainedCancel=requests.length;
    await emit(a,'google-photos-review-cancel',recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.length,beforeRetainedCancel,'a published session is retained, not deleted');
    selection='uncertain';assert.equal((await emit(a,'google-photos-review-start',recoveryRequest)).ok,true);
    const priorDownload=download;failAfterRename=true;
    const uncertain=await emit(a,'google-photos-review-confirm-new-batch',recoveryRequest);
    assert.equal(uncertain.ok,false);assert.equal(uncertain.uncertain,true);assert.equal(download,priorDownload);
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath,'utf8')).map(row=>row.id),['NEW_ITEM','UNCERTAIN_ITEM']);
    assert.equal(fs.existsSync(path.join(mediaDir,'UNCERTAIN_ITEM.jpg')),false);
    const rechecked=await emit(a,'google-photos-review-preview',recoveryRequest,0);
    assert.equal(rechecked.ok,true);assert.equal(rechecked.legacy.cache,'present');assert.equal(rechecked.legacy.comparisonReady,false);assert.equal(rechecked.legacy.recoveryReady,true);
    assert.equal((await emit(a,'google-photos-review-confirm-new-batch',recoveryRequest)).ok,false);
    assert.equal((await emit(a,'google-photos-review-confirm-existing',recoveryRequest,0,false)).ok,false,'missing image needs explicit acknowledgment');
    const missingUrl=service.buildGooglePhotoProxyUrl('UNCERTAIN_ITEM'),missingBefore=service.observeGoogleReviewOwners('UNCERTAIN_ITEM').cache;
    assert.deepEqual(await emit(a,'google-photos-review-confirm-existing',recoveryRequest,0,true),{ok:true,localStatus:'existing',undoAvailable:true});
    let missingStatus=await post('/api/admin/google-photos/review-status',{url:missingUrl});
    assert.equal(missingStatus.body.pending,true);assert.equal(missingStatus.body.missing,true);assert.equal(fs.existsSync(path.join(mediaDir,'UNCERTAIN_ITEM.jpg')),false);
    assert.deepEqual(await post('/api/admin/google-photos/review-resolve',{url:missingUrl,choice:'undo',revision:missingStatus.body.revision}),{status:200,body:{ok:true}});
    assert.deepEqual(service.observeGoogleReviewOwners('UNCERTAIN_ITEM').cache,missingBefore);assert.equal(fs.existsSync(path.join(mediaDir,'UNCERTAIN_ITEM.jpg')),false);
    assert.equal((await emit(a,'google-photos-review-preview',recoveryRequest,0)).legacy.recoveryReady,true);
    assert.deepEqual(await emit(a,'google-photos-review-confirm-existing',recoveryRequest,0,true),{ok:true,localStatus:'existing',undoAvailable:true});
    missingStatus=await post('/api/admin/google-photos/review-status',{url:missingUrl});
    assert.deepEqual(await post('/api/admin/google-photos/review-resolve',{url:missingUrl,choice:'keep',revision:missingStatus.body.revision}),{status:200,body:{ok:true,localStatus:'pending',feedStatus:'not-selected'}});
    await download;assert.deepEqual(fs.readFileSync(path.join(mediaDir,'UNCERTAIN_ITEM.jpg')),png);
    const beforeUncertainCancel=requests.length;
    await emit(a,'google-photos-review-cancel',recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.length,beforeUncertainCancel,'an unconfirmed publication retains its session');
    assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);assert.deepEqual(fs.readFileSync(oldMedia),beforeMedia);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    selection='all';assert.equal((await emit(a,'google-photos-review-start',recoveryRequest)).ok,true);
    assert.equal((await emit(b,'google-photos-review-confirm-new-batch',recoveryRequest)).ok,false);
    const beforeBatch=requests.length;
    const batch=await emit(a,'google-photos-review-confirm-new-batch',recoveryRequest);
    assert.deepEqual(batch,{ok:true,addedCount:1,reviewIndexes:[0,1,2,4],nonPhotoCount:1,localStatus:'pending',feedStatus:'not-selected'});
    assert.doesNotMatch(JSON.stringify(batch),/PRIVATE|BATCH_NEW|NOTE_ONLY|VIDEO_ONLY|fixture-access/);
    await download;
    assert.equal(requests.slice(beforeBatch).filter(url=>url.startsWith('https://photospicker.googleapis.com/v1/mediaItems?')).length,1);
    assert.equal(requests.slice(beforeBatch).filter(url=>url.startsWith('https://lh3.googleusercontent.com/BATCH_IMAGE=')).length,1);
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath,'utf8')).map(row=>row.id),['NEW_ITEM','UNCERTAIN_ITEM','BATCH_NEW']);
    assert.deepEqual(fs.readFileSync(path.join(mediaDir,'BATCH_NEW.jpg')),png);
    assert.equal(fs.existsSync(path.join(mediaDir,'NOTE_ONLY.jpg')),false);
    assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);assert.deepEqual(fs.readFileSync(oldMedia),beforeMedia);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    assert.equal((await emit(a,'google-photos-review-confirm-new-batch',recoveryRequest)).ok,false);
    // The old file, note and feed membership exist, but this ID has no cache row.
    const beforeRowless=JSON.parse(fs.readFileSync(cachePath,'utf8'));
    const rowless=await emit(a,'google-photos-review-preview',recoveryRequest,0);
    assert.equal(rowless.ok,true);assert.equal(rowless.legacy.cache,'absent');assert.equal(rowless.legacy.comparisonReady,true);
    assert.equal(rowless.legacy.commentPresent,true);assert.equal(rowless.legacy.memberships.length,1);
    assert.deepEqual(await emit(a,'google-photos-review-confirm-existing',recoveryRequest,0,false),{ok:true,localStatus:'existing',undoAvailable:true});
    const rowlessUrl=service.buildGooglePhotoProxyUrl('PRIVATE_ITEM');
    let rowlessStatus=await post('/api/admin/google-photos/review-status',{url:rowlessUrl});
    assert.equal(rowlessStatus.body.created,true);assert.equal(rowlessStatus.body.undoAvailable,true);
    assert.deepEqual(await post('/api/admin/google-photos/review-resolve',{url:rowlessUrl,choice:'undo',revision:rowlessStatus.body.revision}),
      {status:200,body:{ok:true,feedStatus:'not-selected'}});
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath,'utf8')),beforeRowless);
    assert.deepEqual(fs.readFileSync(oldMedia),beforeMedia);assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    assert.equal((await emit(a,'google-photos-review-preview',recoveryRequest,0)).ok,true);
    assert.equal((await emit(a,'google-photos-review-confirm-existing',recoveryRequest,0,false)).ok,true);
    service.updateCachedMediaItemMetadata('PRIVATE_ITEM',{rating:9});
    rowlessStatus=await post('/api/admin/google-photos/review-status',{url:rowlessUrl});
    assert.equal(rowlessStatus.body.created,true);assert.equal(rowlessStatus.body.undoAvailable,false);
    assert.equal((await post('/api/admin/google-photos/review-resolve',{url:rowlessUrl,choice:'undo',revision:rowlessStatus.body.revision})).status,409);
    assert.deepEqual(await post('/api/admin/google-photos/review-resolve',{url:rowlessUrl,choice:'keep',revision:rowlessStatus.body.revision}),
      {status:200,body:{ok:true,feedStatus:'not-selected'}});
    assert.equal(service.observeGoogleReviewOwners('PRIVATE_ITEM').cache.rating,9);
    assert.deepEqual(fs.readFileSync(oldMedia),beforeMedia);assert.deepEqual(fs.readFileSync(jsonPath),beforeComment);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,beforeChanges);
    await emit(a,'google-photos-review-cancel',recoveryRequest);
  } finally {a.disconnect();b.disconnect();await new Promise(resolve=>io.close(resolve));db.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('private review defers local proxy collisions and refuses changed or unavailable local owners', async () => {
  const inventory=callback=>callback({status:'available',complete:true,googleIds:[],localIds:[]},
    {list:()=>({complete:true,feeds:[]}),read:()=>null});
  for (const mode of ['collision','changed','unavailable']) {
    let changed=false;
    await withReviewAuthServer(async f=>{
      const client=f.connect(),started=await client.startReview(recoveryRequest);
      if(mode==='unavailable') {assert.deepEqual(started,{ok:false,reason:'review-unavailable'});assert.equal(f.calls.picker,0);return;}
      const batch=await client.confirmNewBatch(recoveryRequest);
      assert.equal(batch.ok,true);
      if(mode==='collision') assert.deepEqual(batch.reviewIndexes,[0]);
      const preview=await client.previewReview(recoveryRequest,0);assert.equal(preview.ok,true);
      if(mode==='collision') {assert.equal(preview.legacy.localConflict,true);assert.equal(preview.legacy.comparisonReady,false);}
      changed=true;
      assert.equal((await client.confirmExisting(recoveryRequest,0,false)).ok,false);
      assert.deepEqual(f.calls.reviewAssociations,[]);await client.cancelReview(recoveryRequest);
    },{referenceInventory:inventory,reviewLocalIds:()=>mode==='unavailable'?null:new Set(mode==='collision'||changed?['fixture-id']:[]),
      reviewBatchAppend:(_items,_session,_epoch,ids)=>{
        if(mode==='collision') assert.equal(ids.has('fixture-id'),true);
        return {rows:[],reviewIndexes:[0],nonPhotos:0};
      },
      reviewGoogle:()=>({cache:{id:'fixture-id'},media:{status:'nonempty',stamp:['1','2','3','4','5']}})});
  }
});

test('private Picker recovery projects only creation-date clues', () => {
  let savedTime, selectedTime;
  return withReviewAuthServer(async f => {
    const client = f.connect(), id = recoveryRequest;
    assert.equal((await client.startReview(id)).ok, true);
    for (const [saved, selected, expected] of [
      ['2020-01-01T23:30:00-05:00', '2020-01-02T08:15:00Z', {saved:'2020-01-02',selected:'2020-01-02'}],
      ['2020-01-02T00:00:00Z', '2020-01-03T00:00:00Z', {saved:'2020-01-02',selected:'2020-01-03'}],
      ['2020-02-30T00:00:00Z', 'PRIVATE_INVALID_DATE', undefined]
    ]) {
      savedTime = saved; selectedTime = selected;
      const result = await client.previewReview(id, 0);
      assert.equal(result.ok, true); assert.equal(result.legacy.recoveryReady, true);
      assert.deepEqual(result.legacy.creationDates, expected);
      assert.doesNotMatch(JSON.stringify(result), /fixture-id|PRIVATE_NOTE|PRIVATE_INVALID_DATE|googleusercontent/);
    }
    assert.equal(f.calls.reviewAssociations.length, 0);
    await client.cancelReview(id);
  }, {
    reviewGoogle: () => ({cache:{id:'fixture-id',createTime:savedTime},media:{status:'absent'}}),
    reviewPreview: async (_session, index) => ({index,total:1,preview:Buffer.from('synthetic-image'),item:{...fixtureReviewItem,createTime:selectedTime}})
  });
});

test('private Picker review withholds preview if the selected comment owner is unavailable', () => withReviewAuthServer(async f => {
  const a=f.connect(), id=recoveryRequest;
  assert.equal((await a.startReview(id)).ok,true);
  const result=await a.previewReview(id,0);
  assert.equal(result.ok,false);assert.doesNotMatch(JSON.stringify(result),/PRIVATE_NOTE|PRIVATE_FAILURE|fixture-id/);
  assert.deepEqual(a.events,[]);assert.equal(f.calls.sandboxSyncs,0);
  await a.cancelReview(id);
}, {reviewComment:()=>{throw new Error('PRIVATE_FAILURE');}}));

test('private Picker review observes selected comments and disabled feed references under admission', async () => {
  const {DatabaseSync}=require('node:sqlite'), {initializeManualFeedStore}=require('./services/manualFeedStore.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-owners-')), db=new DatabaseSync(':memory:');
  const store=initializeManualFeedStore(db), jsonPath=path.join(dir,'comments.json');fs.writeFileSync(jsonPath,'{}');
  const comments=require('./services/photoComments.js').createPhotoCommentStore({jsonPath});
  comments.write({url:'/api/google-photos/media/fixture-id'},'PRIVATE_NOTE','');
  const a=store.create({requestId:'11111111-1111-4111-8111-111111111111',name:'Disabled',members:[{source:'local',id:'other'},{source:'google',id:'fixture-id'}]},()=>true);
  const b=store.create({requestId:'22222222-2222-4222-8222-222222222222',name:'Enabled',members:[{source:'google',id:'fixture-id'}]},()=>true);
  store.setPlaybackControl(b.id,true,store.readPlaybackControl(b.id).revision,()=>true);
  const changes=db.prepare('SELECT total_changes() AS count').get().count, before=fs.readFileSync(jsonPath);
  let observed;
  const referenceInventory=callback=>store.withReferenceInventory((inventory,reader)=>{ observed=callback(inventory,reader); return observed; });
  try {
    await withReviewAuthServer(async f=>{
      const client=f.connect(), id=recoveryRequest;await client.startReview(id);
      const result=await client.previewReview(id,0);assert.equal(result.ok,true);
      assert.deepEqual(observed,{id:'fixture-id',comment:'PRIVATE_NOTE',google:{cache:null,media:{status:'absent'}},localConflict:false,feedInventory:'available',memberships:[
        {feedId:a.id,name:'Disabled',playbackEnabled:false,ordinal:1},
        {feedId:b.id,name:'Enabled',playbackEnabled:true,ordinal:0}
      ]});
      assert.deepEqual(result.legacy,{cache:'absent',media:'absent',commentPresent:true,feedInventory:'available',memberships:[
        {name:'Disabled',playbackEnabled:false,position:2},{name:'Enabled',playbackEnabled:true,position:1}
      ],comparisonReady:false,recoveryReady:true,previewStatus:'not-present',preview:null});
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE_NOTE|fixture-id/);
      assert.deepEqual(fs.readFileSync(jsonPath),before);assert.equal(db.prepare('SELECT total_changes() AS count').get().count,changes);
      await client.cancelReview(id);
    },{referenceInventory,reviewComment:photo=>comments.readForReview(photo)});
  } finally { db.close();fs.rmSync(dir,{recursive:true,force:true}); }
});

test('private Picker review refuses incomplete or asynchronous feed admission', async () => {
  for (const referenceInventory of [
    callback=>callback({status:'available',complete:false,googleIds:[]},{list:()=>({complete:true,feeds:[]}),read:()=>null}),
    callback=>Promise.resolve().then(()=>callback({status:'available',complete:true,googleIds:[]},{list:()=>({complete:true,feeds:[]}),read:()=>null}))
  ]) {
    await withReviewAuthServer(async f=>{
      const client=f.connect(), id=recoveryRequest,result=await client.startReview(id);
      assert.deepEqual(result,{ok:false,reason:'review-unavailable'});
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.calls.reviewComments.length,0);assert.equal(f.calls.sandboxSyncs,0);assert.equal(f.calls.picker,0);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
    },{referenceInventory});
  }
});

test('private Picker review withholds preview when the Google cache or media owner is unavailable', () => withReviewAuthServer(async f=>{
  const client=f.connect(),id=recoveryRequest;await client.startReview(id);
  const result=await client.previewReview(id,0);assert.equal(result.ok,false);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_CACHE_FAILURE|fixture-id/);assert.equal(f.calls.sandboxSyncs,0);
  await client.cancelReview(id);
},{reviewGoogle:()=>{throw new Error('PRIVATE_CACHE_FAILURE');}}));

test('private Picker comparison discards a stale or cancelled local preview', async () => {
  for (const mode of ['changed','cancelled']) {
    let release, started, stamp='1';
    const barrier=new Promise(resolve=>{release=resolve;});
    const began=new Promise(resolve=>{started=resolve;});
    await withReviewAuthServer(async f=>{
      const client=f.connect(),responses=[];await client.startReview(recoveryRequest);
      const pending=client.invoke('google-photos-review-preview',recoveryRequest,0,result=>responses.push(result));
      await began;
      if (mode==='changed') stamp='2'; else await client.cancelReview(recoveryRequest);
      release();await pending;
      if (mode==='changed') {assert.equal(responses.length,1);assert.equal(responses[0].ok,false);await client.cancelReview(recoveryRequest);}
      else assert.deepEqual(responses,[]);
      assert.equal(f.calls.sandboxSyncs,0);
    }, {reviewGoogle:()=>({cache:null,media:{status:'nonempty',stamp:[stamp,'2','3','4','5']}}),
      reviewLocalPreview:async()=>{started();await barrier;return Buffer.from('fixture-local');}});
  }
});

test('private Picker comparison refuses a local preview without an input digest', () => withReviewAuthServer(async f=>{
  const client=f.connect();await client.startReview(recoveryRequest);
  const result=await client.previewReview(recoveryRequest,0);
  assert.equal(result.ok,true);assert.equal(result.legacy.previewStatus,'unavailable');assert.equal(result.legacy.preview,null);assert.equal(result.legacy.comparisonReady,false);
  await client.cancelReview(recoveryRequest);
},{reviewGoogle:()=>({cache:null,media:{status:'nonempty',stamp:['1','2','3','4','5']}}),reviewEmitLocalDigest:false}));

test('private Picker comparison reports an unreadable old image without exposing it', () => withReviewAuthServer(async f=>{
  const client=f.connect();await client.startReview(recoveryRequest);
  const result=await client.previewReview(recoveryRequest,0);
  assert.equal(result.ok,true);assert.equal(result.legacy.previewStatus,'unavailable');assert.equal(result.legacy.preview,null);assert.equal(result.legacy.comparisonReady,false);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_LOCAL_ERROR/);await client.cancelReview(recoveryRequest);
},{reviewGoogle:()=>({cache:null,media:{status:'nonempty',stamp:['1','2','3','4','5']}}),
  reviewLocalPreview:async()=>{throw new Error('PRIVATE_LOCAL_ERROR');}}));

test('private Picker review permits a clean item only when feed custody is available', () => withReviewAuthServer(async f=>{
  const client=f.connect();await client.startReview(recoveryRequest);
  const result=await client.previewReview(recoveryRequest,0);
  assert.equal(result.ok,true);assert.equal(result.legacy.comparisonReady,true);
  assert.equal(result.legacy.commentPresent,false);assert.deepEqual(result.legacy.memberships,[]);
  assert.equal(result.legacy.previewStatus,'not-present');assert.equal(f.calls.sandboxSyncs,0);
  await client.cancelReview(recoveryRequest);
},{reviewComment:photo=>({key:`google:${photo.url.split('/').pop()}`,comment:'',precondition:'exact-comment-v1'}),
  referenceInventory:callback=>callback({status:'available',complete:true,localIds:[],googleIds:[]},{list:()=>({complete:true,feeds:[]}),read:()=>null})}));

test('private Picker review refuses newly added owners after a clean observation', async () => {
  const results=[];
  for (const owner of ['comment','media','feed']) {
    let changed=false, scheduled=false;
    const referenceInventory=callback=>{
      const present=owner==='feed' && changed;
      return callback({status:'available',complete:true,localIds:[],googleIds:present?['fixture-id']:[]}, {
        list:()=>({complete:true,feeds:present?[{id:'synthetic-feed'}]:[]}),
        read:id=>({id,name:'Synthetic',playbackEnabled:false,members:[{source:'google',id:'fixture-id'}]})
      });
    };
    await withReviewAuthServer(async f=>{
      const client=f.connect();await client.startReview(recoveryRequest);
      const result=await client.previewReview(recoveryRequest,0);
      results.push(result.ok);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE_NOTE|fixture-id/);
      assert.equal(f.calls.sandboxSyncs,0);await client.cancelReview(recoveryRequest);
    },{referenceInventory,
      reviewComment:photo=>({key:`google:${photo.url.split('/').pop()}`,comment:owner==='comment' && changed?'PRIVATE_NOTE':'',precondition:'exact-comment-v1'}),
      reviewGoogle:()=>{
        const media=owner==='media' && changed?{status:'empty',stamp:['1','2','3','4','5']}:{status:'absent'};
        if (!scheduled) {scheduled=true;queueMicrotask(()=>{changed=true;});}
        return {cache:null,media};
      }});
  }
  assert.deepEqual(results,[false,false,false]);
});

test('private Picker review cannot confirm legacy evidence without an old image', async () => {
  for (const reviewGoogle of [
    ()=>({cache:{id:'fixture-id'},media:{status:'absent'}}),
    ()=>({cache:null,media:{status:'empty',stamp:['1','2','3','4','5']}})
  ]) {
    await withReviewAuthServer(async f=>{
      const client=f.connect();await client.startReview(recoveryRequest);
      const result=await client.previewReview(recoveryRequest,0);
      assert.equal(result.ok,true);assert.equal(result.legacy.comparisonReady,false);
      assert.equal(result.legacy.previewStatus,'not-present');assert.equal(f.calls.sandboxSyncs,0);
      await client.cancelReview(recoveryRequest);
    },{reviewGoogle,reviewComment:photo=>({key:`google:${photo.url.split('/').pop()}`,comment:'',precondition:'exact-comment-v1'}),
      referenceInventory:callback=>callback({status:'available',complete:true,localIds:[],googleIds:[]},{list:()=>({complete:true,feeds:[]}),read:()=>null})});
  }
});

test('private Picker review rejects a preview that does not match its server receipt', () => withReviewAuthServer(async f=>{
  const client=f.connect();await client.startReview(recoveryRequest);
  const result=await client.previewReview(recoveryRequest,0);
  assert.equal(result.ok,false);assert.doesNotMatch(JSON.stringify(result),/fixture-id|PRIVATE/);assert.equal(f.calls.sandboxSyncs,0);
  await client.cancelReview(recoveryRequest);
},{reviewReceipt:result=>({...fixtureReviewReceipt(result.preview),previewDigest:'f'.repeat(64)})}));


test('review start refuses an already unavailable configured owner before provider access',async()=>{
  for(const mode of ['feed','local','notes']){
    const inventory=callback=>{if(mode==='feed')throw new Error('PRIVATE');return callback({status:'available',complete:true,googleIds:[],localIds:[]});};
    await withAuthServer(async f=>{
      assert.deepEqual(await f.connect().startReview(recoveryRequest),{ok:false,reason:'review-unavailable'});
      assert.equal(f.calls.picker,0,mode);
    },{referenceInventory:inventory,reviewLocalIds:()=>{if(mode==='local')throw new Error('PRIVATE');return new Set();},
      reviewKeys:()=>mode==='notes'?null:new Set()});
  }
});

test('local pool export is private, explicit, bounded to its owner and no-store', async t => {
  const {exportLocalPoolMetadata}=require('./config/collectionsCodec.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-export-route-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const raw='{"feeds":{"A":[{"url":"fixture:photo","rating":7}]},"visionConfig":{"apiKey":"FAKE_SECRET"},"privatePhotoComments":{"version":1,"entries":{"url:fixture":"PRIVATE_NOTE"}}}';
  fs.writeFileSync(jsonPath,raw);let reads=0, fail=false;
  const readLocalPoolExport=includePrivateComments=>{reads++;if(fail)throw new Error('PRIVATE_FAILURE');return exportLocalPoolMetadata({jsonPath,includePrivateComments});};
  await withAuthServer(async ({request,origin})=>{
    const headers={Origin:origin,'Content-Type':'application/json','Sec-Fetch-Site':'same-origin'};
    const target='/api/admin/local-pools/export';
    const denied=await request(target,{'Content-Type':'application/json'},'POST',{includePrivateComments:false});
    assert.equal(denied.status,403);assert.equal(reads,0,'metadata-free request is denied');
    const invalid=await request(target,headers,'POST',{includePrivateComments:'yes'});
    assert.equal(invalid.status,400);assert.equal(reads,0);
    const ordinary=await request(target,headers,'POST',{includePrivateComments:false});
    assert.equal(ordinary.status,200);assert.equal(ordinary.headers['x-lumina-export'],'local-pools-v1');
    assert.match(ordinary.headers['content-disposition'],/attachment/);assert.equal(ordinary.headers['cache-control'],'no-store');
    assert.doesNotMatch(ordinary.body,/FAKE_SECRET|PRIVATE_NOTE|visionConfig/);
    assert.equal(JSON.parse(ordinary.body).feeds.A[0].rating,7);
    const withNotes=await request(target,headers,'POST',{includePrivateComments:true});
    assert.equal(withNotes.status,200);assert.match(withNotes.body,/PRIVATE_NOTE/);assert.doesNotMatch(withNotes.body,/FAKE_SECRET/);
    fail=true;const unavailable=await request(target,headers,'POST',{includePrivateComments:false});
    assert.equal(unavailable.status,503);assert.equal(unavailable.headers['x-lumina-export'],undefined);
    assert.doesNotMatch(unavailable.body,/PRIVATE_FAILURE/);assert.equal(fs.readFileSync(jsonPath,'utf8'),raw);
  },{realAccessBoundary:true,readLocalPoolExport});
});


test('review HTTP leaves lossy pending cache undecided and never downloads',async()=>{
  for(const [choice,unsafe] of [['keep','"custom":{"key":1,"key":2}'],['undo','"custom":9007199254740993']]){
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-lossy-http-'));
    const cache=path.join(directory,'cache.json'),media=path.join(directory,'google_photos_media');
    fs.mkdirSync(media);
    const service=syntheticGoogleExchange(()=>assert.fail('unexpected provider access'),undefined,undefined,fs,cache,
      {NODE_ENV:'isolated-review-fixture',LUMINA_MANUAL_FEEDS_DIR:directory}).service;
    const id='fixture-id',epoch=service.getGoogleAuthorizationEpoch(),url=service.buildGooglePhotoProxyUrl(id);
    const old={id,source:'google_photos',url,googleBaseUrl:'https://lh3.googleusercontent.com/old',
      googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7};
    try {
      fs.writeFileSync(cache,JSON.stringify([old]));
      service.associateReviewedExistingMediaItem(fixtureReviewItem,'picker-session',epoch,old,'absent');
      const row=JSON.parse(fs.readFileSync(cache,'utf8'))[0];
      const raw='['+JSON.stringify(row).slice(0,-1)+','+unsafe+'}]';
      fs.writeFileSync(cache,raw);
      const status=service.getPendingSourceReview(id);assert.equal(status.pending,true);
      await withReviewAuthServer(async f=>{
        const headers={Origin:f.origin,'Content-Type':'application/json'};
        const result=await f.request('/api/admin/google-photos/review-resolve',headers,'POST',{url,revision:status.revision,choice});
        assert.equal(result.status,503);assert.equal(JSON.parse(result.body).uncertain,true);
        assert.equal(f.calls.pendingResolutions.length,1);assert.deepEqual(f.calls.reviewDownloads,[]);
        assert.equal(fs.readFileSync(cache,'utf8'),raw);
        assert.equal(service.getPendingSourceReview(id).pending,true);
      },{realAccessBoundary:true,reviewPending:value=>service.getPendingSourceReview(value),
        reviewResolve:(...args)=>service.resolvePendingSourceReview(...args)});
    } finally {fs.rmSync(directory,{recursive:true,force:true});}
  }
});


test('reviewed batch route leaves lossy cache unchanged and reports uncertainty',async()=>{
  for(const unsafe of ['"custom":{"key":1,"key":2}','"custom":9007199254740993']){
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-review-batch-lossy-'));
    const cache=path.join(directory,'cache.json'),media=path.join(directory,'google_photos_media');
    fs.mkdirSync(media);
    const raw='[{"id":"OLD","url":"/api/google-photos/media/OLD",'+unsafe+'}]';
    fs.writeFileSync(cache,raw);
    const service=syntheticGoogleExchange(()=>assert.fail('unexpected provider access'),undefined,undefined,fs,cache,
      {NODE_ENV:'isolated-review-fixture',LUMINA_MANUAL_FEEDS_DIR:directory}).service;
    try {
      await withReviewAuthServer(async f=>{
        const client=f.connect();assert.equal((await client.startReview(recoveryRequest)).ok,true);
        const result=await client.confirmNewBatch(recoveryRequest);
        assert.equal(result.ok,false);assert.equal(result.uncertain,true);
        assert.equal(f.calls.reviewBatchAppends.length,1);assert.deepEqual(f.calls.reviewDownloads,[]);
        assert.equal(fs.readFileSync(cache,'utf8'),raw);
        assert.equal((await client.confirmNewBatch(recoveryRequest)).ok,false,'no automatic or immediate replay');
        await client.cancelReview(recoveryRequest);await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(f.calls.reviewDeletes,[],'uncertain review retains its session');
      },{reviewBatchAppend:(...args)=>service.appendReviewedNewMediaItems(...args)});
    } finally {fs.rmSync(directory,{recursive:true,force:true});}
  }
});

test('photo GET keeps distinct pool names separate', async () => {
  const collections = {
    'Liminal Space': [{ url: 'synthetic:singular', rating: 8 }],
    'Liminal Spaces': [{ url: 'synthetic:plural', rating: 8 }]
  };
  await withAuthServer(async ({ request, commands, state }) => {
    const before = structuredClone(state);
    for (const [name, expected] of [['Liminal Space', 'synthetic:singular'], ['Liminal Spaces', 'synthetic:plural']]) {
      const response = await request('/api/photos?category=' + encodeURIComponent(name));
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(response.body).map(photo => photo.url), [expected]);
    }
    assert.equal(commands.length, 0);
    assert.deepEqual(state, before);
  }, { collections, currentCategory: 'Liminal Spaces' });
});

test('category preconditions distinguish similarly named pools', async () => {
  const collections = { 'Liminal Space': [], 'Liminal Spaces': [] };
  await withAuthServer(async ({ request, commands, state }) => {
    const before = structuredClone(state);
    const headers = { 'Content-Type': 'application/json' };
    const stale = await request('/api/state/categories', headers, 'POST',
      { categories: ['Liminal Space'], expectedCategories: ['Liminal Space'] });
    assert.equal(stale.status, 409);
    assert.equal(commands.length, 0);
    assert.deepEqual(state, before);
    const confirmed = await request('/api/state/categories', headers, 'POST',
      { categories: ['Liminal Space'], expectedCategories: ['Liminal Spaces'] });
    assert.equal(confirmed.status, 200);
    assert.equal(commands.length, 1);
    assert.equal(state.currentCategory, 'Liminal Space');
  }, { collections, currentCategory: 'Liminal Spaces', captureCategories: true });
});


test('private notes projection route requires explicit same-origin review and leaks no pools', async t => {
  const {exportPrivatePhotoNotes}=require('./config/collectionsCodec.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-private-notes-route-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const jsonPath=path.join(dir,'collections.json');
  const raw=JSON.stringify({feeds:{A:[{url:'PRIVATE_FEED_URL'}]},settings:{token:'PRIVATE_SETTING'},
    privatePhotoComments:{version:1,entries:{'url:fixture':'PRIVATE_NOTE'},extension:{secret:'PRIVATE_EXTENSION'}}});
  fs.writeFileSync(jsonPath,raw);
  let reads=0,fail=false;
  const readSavedPhotoNotes=()=>{reads++;if(fail)throw new Error('PRIVATE_FAILURE');return exportPrivatePhotoNotes({jsonPath});};
  await withAuthServer(async ({request,origin})=>{
    const headers={Origin:origin,'Content-Type':'application/json','Sec-Fetch-Site':'same-origin'};
    const target='/api/admin/private-photo-notes/review';
    const denied=await request(target,{'Content-Type':'application/json'},'POST',{includePrivateComments:true});
    assert.equal(denied.status,403);assert.equal(reads,0);
    const response=await request(target,headers,'POST',{includePrivateComments:true});
    assert.equal(response.status,200);
    assert.equal(response.headers['cache-control'],'no-store');
    assert.equal(response.headers['x-lumina-private-notes'],'v1');
    assert.match(response.headers['content-type'],/^application\/json/);
    assert.deepEqual(JSON.parse(response.body),{format:'lumina-private-photo-notes-v1',entries:{'url:fixture':'PRIVATE_NOTE'}});
    assert.doesNotMatch(response.body,/PRIVATE_FEED_URL|PRIVATE_SETTING|PRIVATE_EXTENSION/);
    for(const body of [{},{includePrivateComments:false},{includePrivateComments:true,extra:true}]) {
      assert.equal((await request(target,headers,'POST',body)).status,400);
    }
    assert.equal(reads,1,'invalid choices never read private data');
    fail=true;
    const unavailable=await request(target,headers,'POST',{includePrivateComments:true});
    assert.equal(unavailable.status,503);assert.doesNotMatch(unavailable.body,/PRIVATE_FAILURE/);
    assert.equal(fs.readFileSync(jsonPath,'utf8'),raw,'review never writes saved data');
  },{realAccessBoundary:true,readSavedPhotoNotes});
});

test('reviewed source association preserves linked feed and note custody', {timeout:20000}, async t => {
  const {randomUUID} = require('node:crypto');
  const {DatabaseSync} = require('node:sqlite');
  const {initializeManualFeedStore} = require('./services/manualFeedStore.js');
  const {createPhotoLinksStore,createPhotoLinksService} = require('./services/photoLinks.js');
  const {inspectPhotoLinkSources} = require('./domain/photoLinks.js');
  const {createPhotoCommentStore} = require('./services/photoComments.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-linked-review-'));
  let db;
  t.after(()=>{db?.close();fs.rmSync(dir,{recursive:true,force:true});});
  const cache=path.join(dir,'google.json'), jsonPath=path.join(dir,'collections.json');
  const media=path.join(dir,'google_photos_media'), image=Buffer.from('old-image');
  fs.mkdirSync(media);
  let providerCalls=0, downloads=0;
  const {service}=syntheticGoogleExchange(async()=>{providerCalls++;assert.fail('unexpected provider call');},
    undefined,undefined,fs,cache,{NODE_ENV:'isolated-review-fixture',LUMINA_MANUAL_FEEDS_DIR:dir});
  const local={source:'local',id:'00000000-0000-4000-8000-000000000101'};
  const google={source:'google',id:fixtureReviewItem.id}, localUrl='https://fixture.invalid/local.jpg';
  const googleUrl=service.buildGooglePhotoProxyUrl(google.id);
  const old={id:google.id,source:'google_photos',url:googleUrl,googleBaseUrl:'https://lh3.googleusercontent.com/old',
    googlePickerSessionId:'old-session',googleBaseUrlFetchedAt:1,rating:7,custom:{keep:true}};
  const collections={A:[{url:localUrl,title:'Local fixture',rating:6,localReferenceId:local.id}]};
  fs.writeFileSync(cache,JSON.stringify([old]));
  fs.writeFileSync(path.join(media,google.id+'.jpg'),image);
  const owners=()=>({local:{status:'available',collections},
    google:{status:'available',items:service.getCachedMediaItemsForIdentity({
      requireUnambiguousDocument:true,preserveMembership:true,includeSourceAliases:true})}});
  const observed=inspectPhotoLinkSources(local,google,owners());
  assert.ok(observed,'the initial source pair is observable');
  const edge={id:randomUUID(),local,google,sourcePairFingerprint:observed.observation.sourcePairFingerprint};
  const linkDocument={version:1,revision:randomUUID(),links:[edge]};
  fs.writeFileSync(jsonPath,JSON.stringify({feeds:collections,
    privatePhotoComments:{version:1,entries:{['url:'+localUrl]:'LOCAL-NOTE',['google:'+google.id]:'GOOGLE-NOTE'}},
    privateObservationLinks:linkDocument}));
  const comments=createPhotoCommentStore({jsonPath}), linkStore=createPhotoLinksStore({jsonPath});
  const links=createPhotoLinksService({store:linkStore,observeOwners:owners,confirmLocalCollection:()=>true});
  db=new DatabaseSync(':memory:');
  const feedStore=initializeManualFeedStore(db);
  const feeds=[
    feedStore.create({requestId:randomUUID(),name:'First fixture',members:[local,google]},()=>true),
    feedStore.create({requestId:randomUUID(),name:'Second fixture',members:[google,local]},()=>true)
  ];
  const savedFeeds=feeds.map(feed=>feedStore.read(feed.id));
  const before=fs.readFileSync(jsonPath), beforeLinks=linkStore.read();
  const changes=db.prepare('SELECT total_changes() AS count').get().count;
  const checkCustody=status=>{
    assert.equal(links.status(edge.id).status,status);
    assert.deepEqual(linkStore.read(),beforeLinks);
    assert.deepEqual(feeds.map(feed=>feedStore.read(feed.id)),savedFeeds);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count,changes);
    assert.equal(comments.read({url:localUrl}).comment,'LOCAL-NOTE');
    assert.equal(comments.read({url:googleUrl}).comment,'GOOGLE-NOTE');
    assert.equal(JSON.parse(fs.readFileSync(jsonPath,'utf8')).feeds.A[0].rating,6);
    assert.equal(JSON.parse(fs.readFileSync(cache,'utf8'))[0].rating,7);
    assert.deepEqual(fs.readFileSync(jsonPath),before);
    assert.deepEqual(fs.readFileSync(path.join(media,google.id+'.jpg')),image);
  };
  checkCustody('observed');
  await withReviewAuthServer(async f=>{
    const client=f.connect();
    assert.equal((await client.startReview(recoveryRequest)).ok,true);
    const preview=await client.previewReview(recoveryRequest,0);
    assert.equal(preview.ok,true);
    assert.doesNotMatch(JSON.stringify(preview),/LOCAL-NOTE|GOOGLE-NOTE|old-session/);
    assert.equal(preview.legacy.commentPresent,true);
    const reviewNoteUrl='/api/google-photos/media/'+encodeURIComponent(google.id);
    const noteReads=()=>f.calls.reviewComments.filter(photo=>photo.url===reviewNoteUrl).length;
    const previewNoteReads=noteReads();
    assert.ok(previewNoteReads>0,'preview reads the selected note');
    assert.deepEqual(preview.legacy.memberships.map(item=>item.name+':'+item.position).sort(),
      ['First fixture:2','Second fixture:1']);
    const saved=await client.confirmExisting(recoveryRequest,0,false);
    assert.deepEqual(saved,{ok:true,localStatus:'existing',undoAvailable:true});
    assert.ok(noteReads()>previewNoteReads,'confirmation rechecks the selected note');
    assert.equal(f.calls.reviewAssociations.length,1);
    const associated=JSON.parse(fs.readFileSync(cache,'utf8'))[0];
    assert.equal(associated.googlePickerSessionId,'picker-session');
    assert.equal(associated.googleBaseUrl,fixtureReviewItem.mediaFile.baseUrl);
    const changed=inspectPhotoLinkSources(local,google,owners());
    assert.ok(changed,'the changed source remains resolvable');
    assert.notEqual(changed.observation.sourcePairFingerprint,edge.sourcePairFingerprint,'changed source must have a different fingerprint');
    checkCustody('needs-review');
    assert.deepEqual(links.reviewSaved(edge.id,beforeLinks.revision),{status:'source-changed'});
    const pending=service.getPendingSourceReview(google.id);
    assert.equal(pending.pending,true);
    const response=await f.request('/api/admin/google-photos/review-resolve',
      {Origin:f.origin,'Content-Type':'application/json'},'POST',
      {url:googleUrl,choice:'undo',revision:pending.revision});
    assert.equal(response.status,200);assert.equal(JSON.parse(response.body).ok,true);
    assert.deepEqual(JSON.parse(fs.readFileSync(cache,'utf8')),[old]);
    assert.equal(service.getPendingSourceReview(google.id).pending,false);
    checkCustody('observed');
    await client.cancelReview(recoveryRequest);
  },{
    referenceInventory:callback=>feedStore.withReferenceInventory(callback),
    reviewComment:photo=>comments.readForReview(photo),reviewKeys:()=>comments.reviewKeys(),
    reviewGoogle:id=>service.observeGoogleReviewOwners(id),
    reviewAssociate:(...args)=>service.associateReviewedExistingMediaItem(...args),
    reviewPending:id=>service.getPendingSourceReview(id),
    reviewResolve:(...args)=>service.resolvePendingSourceReview(...args),
    reviewLocalPreview:async()=>image,
    reviewPreview:async(_session,index)=>({index,total:1,preview:Buffer.from('new-image-preview'),item:fixtureReviewItem}),
    reviewDownload:async()=>{downloads++;},
    reviewLocalIds:()=>new Set()
  });
  assert.equal(providerCalls,0);assert.equal(downloads,0);
});
