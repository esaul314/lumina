// @ts-check

const os = require('os');
const { galleryPageRequest, projectPermanentGallery } = require('./domain/permanentGallery.js');
const { publicPhoto, publicPhotos, publicSnapshot } = require('./domain/snapshot.js');
const { randomBytes, timingSafeEqual } = require('crypto');
const { resolveActiveLocation, fetchWeatherForecast } = require('./services/weather.js');
const googlePhotos = require('./services/googlePhotos.js');
const { buildWeatherDataSnapshot, weatherLocationKey } = require('./runtime/environmentRefresh.js');
const {
  decodeAddPoolCommand,
  decodeActivePhotoCommand,
  decodeCategorySelectionFromHttp,
  decodeDeletePoolCommand,
  decodePoolFeedConfigCommand,
  decodePoolKeywordsCommand,
  decodePhotoCommentCommand,
  decodePhotoCurationCommand,
  decodePhotoRatingCommand,
  decodePoolScopedRecrawlCommand,
  PHOTO_PATCH_COMMAND_ROUTE_SPECS,
  REST_ADMIN_SECRET_ROUTE_SPECS,
  REST_ASYNC_JOB_ROUTE_SPECS,
  REST_ADVANCE_PHOTO_ROUTE_SPECS,
  createPoolPatchCommandRouteSpecs,
  decodeScreensaverActiveCommand,
  decodeStatePatchCommand,
  decodeUnguardedStatePatchCommand
} = require('./domain/commands.js');
const {
  buildBalancedFeed,
  findPhotoInFeed,
  getPhotoByUrl,
  normalizeCategoryName,
  normalizeCategorySelection
} = require('./domain/selectors.js');
const {
  chainRouteDecode,
  collectRouteDecodeResults,
  createRouteDecodeFailure,
  createRouteDecodeSuccess,
  createRouteFailure,
  mapRouteDecode,
  normalizeRouteDecodeResult
} = require('./utils/routeDecode.js');
const { reduceAsyncSequentially } = require('./utils/asyncReduce.js');
const { reduceUntil } = require('./utils/fn.js');
const { applyPoolPolicy } = require('./domain/poolRetention.js');
const { countUsablePhotos } = require('./domain/poolCounts.js');

const DEFAULT_CATEGORY = 'Scenic Nature';
const GOOGLE_PHOTOS_CATEGORY = 'Google Photos';
const DEFAULT_GOOGLE_WIDTH = 2560;
const DEFAULT_GOOGLE_HEIGHT = 1440;
const GOOGLE_AUTH_ORIGIN = 'https://accounts.google.com';
const GOOGLE_CALLBACK_PATH = '/api/auth/google/callback';
const GOOGLE_STATE_COOKIE = 'lumina_google_oauth_state';
const GOOGLE_STATE_TTL_SECONDS = 600;
const GOOGLE_STATE_MAX_PENDING = 256;
const isGoogleRedirectUri = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null;

  try {
    const uri = new URL(value.trim());
    const loopbackHost = uri.hostname === 'localhost'
      || uri.hostname === '[::1]'
      || /^127(?:\.\d{1,3}){3}$/.test(uri.hostname);
    return (uri.protocol === 'https:' || (uri.protocol === 'http:' && loopbackHost))
      && uri.pathname === GOOGLE_CALLBACK_PATH
      && !uri.search
      && !uri.hash
      && !uri.username
      && !uri.password
      ? uri.toString()
      : null;
  } catch {
    return null;
  }
};
const readGoogleStateCookie = (request) => (request.headers.cookie || '')
  .split(';')
  .map((cookie) => cookie.trim())
  .find((cookie) => cookie.startsWith(`${GOOGLE_STATE_COOKIE}=`))
  ?.slice(GOOGLE_STATE_COOKIE.length + 1) || null;
const isMatchingGoogleState = (state, cookieState) => (
  typeof state === 'string'
  && typeof cookieState === 'string'
  && /^[a-f\d]{64}$/.test(state)
  && /^[a-f\d]{64}$/.test(cookieState)
  && timingSafeEqual(Buffer.from(state, 'hex'), Buffer.from(cookieState, 'hex'))
);
const googleStateCookie = (state, redirectUri, maxAge) => [
  `${GOOGLE_STATE_COOKIE}=${state}`,
  `Max-Age=${maxAge}`,
  `Path=${GOOGLE_CALLBACK_PATH}`,
  'HttpOnly',
  'SameSite=Lax',
  ...(redirectUri.startsWith('https:') ? ['Secure'] : [])
].join('; ');
// ponytail: the route and periodic refresh publish the same three-field projection.
const buildWeatherResponse = buildWeatherDataSnapshot;

/**
 * @typedef {{
 *   reducerResult?: {
 *     events?: Array<{ type: string }>,
 *     effects?: Array<{ type: string }>
 *   },
 *   effectResults?: Array<{ effect?: { type?: string }, value?: any }>
 * }} DispatchResult
 */

/**
 * @typedef {{
 *   app: import('express').Express,
 *   state: Record<string, any>,
 *   collections: Record<string, any[]>,
 *   getExternalCollections?: (options?: {readOnly?: boolean, requestedCategories?: unknown}) => Record<string, any[]>,
 *   isManualCategory?: (value:string) => boolean,
 *   getWeatherData: () => any,
 *   setWeatherData: (data: any) => void,
 *   resolveWeatherLocation?: (state: Record<string, any>) => Promise<Record<string, any>>,
 *   fetchWeather?: (lat: number, lon: number) => Promise<Record<string, any>>,
 *   getEnvironmentData?: () => Promise<Record<string, unknown>>,
 *   getEnvironmentHistory?: (query?: Record<string, unknown>) => Array<Record<string, unknown>>,
 *   exportEnvironmentHistory?: (query?: Record<string, unknown>) => string,
 *   getEnvironmentSettings?: () => Record<string, unknown>,
 *   updateEnvironmentSettings?: (settings: Record<string, unknown>) => Record<string, unknown>,
 *   getEnvironmentAdapters?: () => Array<Record<string, unknown>>,
 *   io: { emit: (event: string, payload: any) => void },
 *   port: number,
 *   dispatchCommand?: (command: Record<string, any>, env?: {protectPoolBatch?: boolean}) => Promise<DispatchResult | null>,
 *   readPhotoCuration?: (url: string) => Record<string, unknown>,
 *   readPhotoComment?: (photo: Record<string, unknown>) => {key: string, comment: string},
 *   readPhotoCommentKeys?: () => Set<string>,
 *   readPhotoCommentEntries?: () => Map<string,string>,
 *   broadcastStateSync?: () => void
 * }} RoutesEnvironment
 */

const toErrorMessage = (error) => error instanceof Error ? error.message : String(error);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const resolveRouteValue = (value, context) => (typeof value === 'function' ? value(context) : value);
const compact = (values) => values.filter((value) => value !== null && value !== undefined);
const normalizeMediaDimension = (value, fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const createPresenceGuard = (isPresent, status, error) => (value) => (
  isPresent(value)
    ? null
    : createRouteFailure(status, typeof error === 'function' ? error(value) : error)
);

function getLocalIpAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface?.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
}

function didDispatchChange(result) {
  return Boolean(
    result
    && (
      (result.reducerResult?.events?.length || 0) > 0
      || (result.reducerResult?.effects?.length || 0) > 0
    )
  );
}

module.exports = function configureRoutes({
  app,
  state,
  collections,
  getExternalCollections,
  isManualCategory,
  readManualGallery,
  getWeatherData,
  setWeatherData,
  resolveWeatherLocation = resolveActiveLocation,
  fetchWeather = fetchWeatherForecast,
  getEnvironmentData = /** @type {() => Promise<Record<string, unknown>>} */ (async () => ({ indoor: null, source: 'ecowitt-gw1200', observedAt: null, stale: false, enabled: false })),
  getEnvironmentHistory = /** @type {(query?: any) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>} */ (async () => []),
  exportEnvironmentHistory = /** @type {(query?: any) => string | Promise<string>} */ (async () => ''),
  getEnvironmentStats = /** @type {(query?: any) => Record<string, unknown> | Promise<Record<string, unknown>>} */ (async () => ({ summary: {}, daily: [] })),
  getEnvironmentSettings = () => ({}),
  updateEnvironmentSettings = () => ({ valid: false, error: 'Environment settings unavailable.' }),
  getEnvironmentAdapters = () => [],
  io,
  port,
  googleRedirectUri = process.env.GOOGLE_REDIRECT_URI,
  now = Date.now,
  dispatchCommand,
  broadcastStateSync,
  readPhotoComment,
  readPhotoCommentKeys,
  readPhotoCommentEntries,
  readOccurrenceCuration,
  writeOccurrenceCuration,
  readPhotoCuration = /** @type {((url:string)=>Record<string,unknown>)|undefined} */ (undefined)
}) {
  const pendingGoogleOAuthStates = new Map();
  const expireGoogleOAuthStates = (currentTime) => [...pendingGoogleOAuthStates]
    .filter(([, expiresAt]) => expiresAt <= currentTime)
    .forEach(([state]) => pendingGoogleOAuthStates.delete(state));
  const sendSuccess = (res, status, body = {}) => res.status(status).json({
    success: true,
    ...body
  });
  const sendError = (res, status, error, extra = {}) => res.status(status).json({
    error,
    ...extra
  });
  const sendRouteFailure = (res, failure, context) => sendError(
    res,
    failure.status,
    resolveRouteValue(failure.error, context),
    resolveRouteValue(failure.extra, context) || {}
  );
  const buildStateResponse = () => publicSnapshot({
    ...state,
    currentFrame: state.currentFrame || null,
    config: state.config || null,
    runtime: state.runtime || null,
    library: state.library || null,
    playback: state.playback || null
  });
  const broadcast = (options) => {
    if (typeof broadcastStateSync === 'function') {
      broadcastStateSync(options);
      return;
    }
    io.emit('state-sync', publicSnapshot(state));
  };
  const requireDispatcher = (res, message = 'Dispatcher unavailable.') => {
    if (typeof dispatchCommand === 'function') {
      return true;
    }

    sendError(res, 501, message);
    return false;
  };
  const buildExternalCollections = requestedCategories => {
    if (typeof getExternalCollections === 'function') {
      let external;
      try { external = getExternalCollections({ requestedCategories, readOnly: true }); } catch { throw new Error('External feed owner unavailable.'); }
      if (!isObject(external)) throw new Error('External feed owner unavailable.');
      return external;
    }
    return {
      [GOOGLE_PHOTOS_CATEGORY]: applyPoolPolicy(
        new Date(),
        state.poolPolicies?.[GOOGLE_PHOTOS_CATEGORY]
      )(googlePhotos.getCachedMediaItems({ readOnly: true })).map((photo) => ({
        ...photo,
        category: GOOGLE_PHOTOS_CATEGORY
      }))
    };
  };
  const getSelectedCategories = (input = state.currentCategory, external = {}) => normalizeCategorySelection(
    input,
    [...Object.keys(collections), ...Object.keys(external)],
    Object.keys(collections)[0] || DEFAULT_CATEGORY
  );
  const buildFeedForCategories = (selectedCategories, externalCollections = buildExternalCollections()) => buildBalancedFeed({
    selectedCategories,
    collections,
    externalCollections,
    excludedKeywords: state.excludedKeywords
  });
  const getVisibleFeed = (requestedCategories = state.currentCategory) => {
    const external = buildExternalCollections(requestedCategories);
    // ponytail: an explicitly unavailable manual owner must never become a local feed.
    const missingManual = typeof isManualCategory === 'function'
      && String(requestedCategories ?? '').split(',').map(value => value.trim())
        .some(category => isManualCategory(category) && !Object.prototype.hasOwnProperty.call(external, category));
    if (missingManual) return [];
    const selected = getSelectedCategories(requestedCategories, external);
    const photos = buildFeedForCategories(selected, external);
    // A registered non-Google external owner is explicit: do not substitute a local pool.
    if (photos.length > 0 || selected.some(name => name !== GOOGLE_PHOTOS_CATEGORY && Object.hasOwn(external, name))) return photos;
    return buildFeedForCategories([Object.keys(collections)[0] || DEFAULT_CATEGORY], external);
  };
  const hasPool = (name) => Boolean(name && collections[name]);
  const hasPoolConfig = (name) => Boolean(name && state.searchKeywords?.[name]);
  const decodeCommandOrFailure = (command, status, error, extra = {}) => (
    command
      ? createRouteDecodeSuccess(command)
      : createRouteDecodeFailure(status, error, extra)
  );
  const decodeOptionalCommandPart = ({
    active,
    command,
    error,
    status = 400,
    extra = {},
    responsePatch = () => ({})
  }) => (
    !active
      ? createRouteDecodeSuccess(null)
      : mapRouteDecode((decodedCommand) => ({
          command: decodedCommand,
          responsePatch: responsePatch(decodedCommand)
        }))(decodeCommandOrFailure(command, status, error, extra))
  );
  const decodeOptionalCommandSpec = (context) => (spec) => decodeOptionalCommandPart({
    active: resolveRouteValue(spec.active, context),
    command: resolveRouteValue(spec.decode, context),
    error: resolveRouteValue(spec.error, context),
    status: resolveRouteValue(spec.status, context) ?? 400,
    extra: resolveRouteValue(spec.extra, context) || {},
    responsePatch: (command) => (
      resolveRouteValue(spec.responsePatch, { ...context, command }) || {}
    )
  });
  const decodeCommandSpecs = (context, specs) => mapRouteDecode(buildCommandParts)(
    collectRouteDecodeResults(specs.map(decodeOptionalCommandSpec(context)))
  );
  const buildCommandParts = (parts) => ({
    commands: compact(parts.map((part) => part?.command)),
    responsePatch: parts.reduce((patch, part) => (
      part ? { ...patch, ...part.responsePatch } : patch
    ), {})
  });
  const getPoolPhotos = (name) => name === GOOGLE_PHOTOS_CATEGORY
    ? buildExternalCollections()[name] : collections[name] || [];
  const buildPoolResponse = (name) => {
    const photos = getPoolPhotos(name);
    return {
      name,
      keywords: (state.searchKeywords && state.searchKeywords[name]) || [],
      feedConfigs: (state.feedConfigs && state.feedConfigs[name]) || {},
      photosCount: photos.length,
      usablePhotosCount: countUsablePhotos(photos)
    };
  };
  const findKnownPhoto = (url, fallbackPhoto = null) => (
    findPhotoInFeed(state.photosList, url)
    || getPhotoByUrl(collections, url, buildExternalCollections())
    || fallbackPhoto
    || null
  );
  const ensurePoolExists = createPresenceGuard(
    hasPool,
    404,
    (name) => `Pool "${name}" not found.`
  );
  const ensurePoolPolicyTarget = createPresenceGuard(
    (name) => name === GOOGLE_PHOTOS_CATEGORY || hasPool(name),
    404,
    (name) => `Pool "${name}" not found.`
  );
  const ensurePoolKnown = createPresenceGuard(
    (name) => hasPool(name) || hasPoolConfig(name),
    404,
    (name) => `Pool "${name}" not found.`
  );
  const ensurePoolMissing = createPresenceGuard(
    (name) => name !== GOOGLE_PHOTOS_CATEGORY && !(hasPool(name) || hasPoolConfig(name)),
    409,
    (name) => `Pool "${name}" already exists.`
  );
  const ensureKnownPhoto = createPresenceGuard(
    (url) => Boolean(findKnownPhoto(url)),
    404,
    'Photo URL not found in available photo collections.'
  );
  const respondWithState = (res, status, body = {}) => sendSuccess(res, status, {
    ...body,
    state: buildStateResponse()
  });
  const dispatchAll = (commands, protectPoolBatch = false) => reduceAsyncSequentially(
    async ({ results, changed }, command) => {
      const result = await (protectPoolBatch
        ? dispatchCommand(command, { protectPoolBatch: true })
        : dispatchCommand(command));

      return {
        results: [...results, result],
        changed: changed || didDispatchChange(result)
      };
    },
    { results: [], changed: false }
  )(commands);
  const getEffectValue = (result, effectType) => result?.effectResults?.find((entry) => entry.effect?.type === effectType)?.value;
  const resolveWeatherData = async () => {
    const cached = getWeatherData();
    if (cached) {
      return cached;
    }

    const selection = weatherLocationKey(state);
    const location = await resolveWeatherLocation(state);
    if (selection !== weatherLocationKey(state)) throw new Error('Weather location changed during refresh');
    const weatherData = await fetchWeather(location.lat, location.lon);
    if (selection !== weatherLocationKey(state)) throw new Error('Weather location changed during refresh');
    const finalData = buildWeatherResponse(location, weatherData);

    setWeatherData(finalData);
    return finalData;
  };
  const createAsyncRoute = (handler, onError = (res, error) => {
    sendError(res, 500, toErrorMessage(error));
  }) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      onError(res, error);
    }
  };
  const createGoogleAuthRoute = (label, failureMessage, handler) => createAsyncRoute(
    handler,
    (res, error) => {
      console.error(`${label}:`, toErrorMessage(error));
      res.status(500).send(`${failureMessage}: ${toErrorMessage(error)}`);
    }
  );
  const createAsyncJsonRoute = ({
    handler,
    status = 503,
    error,
    project = (value) => value,
    validate = () => null
  }) => createAsyncRoute(
    async (req, res) => {
      const result = await handler(req);
      const failure = validate(result);

      if (failure) {
        sendRouteFailure(res, failure, result);
        return;
      }

      res.json(project(result));
    },
    (res, caught) => sendError(res, status, error, { message: toErrorMessage(caught) })
  );
  const runRouteGuards = (guards, context) => reduceUntil(
    (failure, guard) => failure || guard(context),
    Boolean,
    null,
    guards
  );
  const registerRouteSpecs = (specs, buildRoute, defaultMethod = 'post') => {
    specs.forEach((spec) => {
      app[spec.method || defaultMethod](spec.path, buildRoute(spec));
    });
  };
  const createDispatchRoute = ({
    decode,
    present,
    buildPlan,
    status = 200,
    invalidMessage = 'Invalid request.',
    send = sendSuccess,
    unavailableMessage = 'Dispatcher unavailable.'
  }) => createAsyncRoute(async (req, res) => {
    if (!requireDispatcher(res, unavailableMessage)) {
      return;
    }

    const decodedResult = normalizeRouteDecodeResult(decode(req));
    if (!decodedResult.ok) {
      sendRouteFailure(res, decodedResult.failure, { req });
      return;
    }

    const decoded = decodedResult.value;
    if (!decoded) {
      sendError(res, 400, invalidMessage);
      return;
    }

    const plan = buildPlan({ req, decoded });
    const context = plan.context || { req, decoded };
    const guardFailure = runRouteGuards(plan.guards || [], context);
    if (guardFailure) {
      sendRouteFailure(res, guardFailure, context);
      return;
    }

    const preflightFailure = plan.preflight ? plan.preflight(context) : null;
    if (preflightFailure) {
      sendRouteFailure(res, preflightFailure, context);
      return;
    }

    const dispatchOutcome = await plan.run(context);
    const finalContext = {
      ...context,
      ...dispatchOutcome
    };
    const failure = plan.validate ? plan.validate(finalContext) : null;
    if (failure) {
      sendRouteFailure(res, failure, finalContext);
      return;
    }

    send(res, status, present(finalContext));
  });
  const createCommandRoute = ({
    decode,
    present,
    status = 200,
    invalidMessage = 'Invalid request.',
    notFoundMessage = 'Requested resource not found.',
    notFoundStatus = 404,
    allowNoop = false,
    send = sendSuccess,
    unavailableMessage = 'Dispatcher unavailable.',
    guards = []
  }) => createDispatchRoute({
    decode,
    present,
    status,
    invalidMessage,
    send,
    unavailableMessage,
    buildPlan: ({ req, decoded: command }) => ({
      context: { req, command },
      guards,
      run: async ({ command }) => ({
        result: await dispatchCommand(command)
      }),
      validate: ({ result }) => (
        !allowNoop && !didDispatchChange(result)
          ? createRouteFailure(notFoundStatus, notFoundMessage)
          : null
      )
    })
  });
  const createBatchCommandRoute = ({
    decode,
    present,
    status = 200,
    invalidMessage = 'Invalid request.',
    notFoundMessage = 'Requested resource not found.',
    notFoundStatus = 404,
    allowNoop = false,
    allowEmpty = allowNoop,
    emptyStatus = 400,
    emptyMessage = invalidMessage,
    unavailableMessage = 'Dispatcher unavailable.',
    guards = [],
    protectPoolBatch = false
  }) => createDispatchRoute({
    decode,
    present,
    status,
    invalidMessage,
    unavailableMessage,
    buildPlan: ({ req, decoded }) => ({
      context: { req, decoded },
      guards,
      preflight: ({ decoded }) => (
        decoded.commands.length === 0 && !allowEmpty
          ? createRouteFailure(emptyStatus, emptyMessage)
          : null
      ),
      run: async ({ decoded }) => {
        const batchResult = await dispatchAll(decoded.commands, protectPoolBatch);
        return {
          batchResult,
          results: batchResult.results,
          changed: batchResult.changed
        };
      },
      validate: ({ batchResult }) => (
        (
          !allowNoop && !batchResult.changed
            ? createRouteFailure(notFoundStatus, notFoundMessage)
            : null
        )
      )
    })
  });
  const decodePhotoPatchRequest = (req) => {
    const body = isObject(req.body) ? req.body : null;
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!url) {
      return createRouteDecodeFailure(400, 'Invalid parameter: "url" must be a non-empty string.');
    }

    return mapRouteDecode(({ commands, responsePatch }) => ({
      commands,
      responsePhoto: {
        url,
        ...responsePatch
      }
    }))(decodeCommandSpecs({ body, url }, PHOTO_PATCH_COMMAND_ROUTE_SPECS));
  };
  const decodePoolPatchRequest = (req) => {
    const name = req.params.name.trim();
    const feedConfigs = req.body?.feedConfigs;
    if (
      feedConfigs !== undefined
      && (
        !isObject(feedConfigs)
      )
    ) {
      return createRouteDecodeFailure(400, 'Invalid parameter: "feedConfigs" must be an object keyed by source.');
    }

    return mapRouteDecode(({ commands }) => ({
      name,
      commands
    }))(decodeCommandSpecs(
      { body: req.body, feedConfigs, name },
      createPoolPatchCommandRouteSpecs({ feedConfigs })
    ));
  };
  const decodeKeywordConfigRequest = (req) => {
    const category = typeof req.body?.category === 'string' ? req.body.category.trim() : '';
    if (!category) {
      return createRouteDecodeFailure(400, 'Invalid parameter: "category" must be a non-empty string.');
    }

    return decodeCommandOrFailure(
      decodePoolKeywordsCommand({
        name: category,
        keywords: req.body?.keywords
      }),
      400,
      'Invalid parameter: "keywords" must be an array of strings or time-based keyword objects.'
    );
  };
  const createEffectSubmissionRoute = ({
    decode,
    effectType,
    present,
    status = 202,
    invalidMessage = 'Invalid request.',
    unavailableMessage = 'Dispatcher unavailable.',
    missingSubmissionMessage = 'Requested async effect service unavailable.',
    isSubmitted = (submission) => Boolean(submission?.job),
    validateSubmission = /** @type {(submission: any) => any} */ (() => null),
    guards = []
  }) => createDispatchRoute({
    decode,
    present,
    status,
    invalidMessage,
    unavailableMessage,
    buildPlan: ({ req, decoded: command }) => ({
      context: { req, command },
      guards,
      run: async ({ command }) => {
        const result = await dispatchCommand(command);
        return {
          result,
          submission: getEffectValue(result, effectType)
        };
      },
      validate: ({ command, result, submission }) => (
        !isSubmitted(submission, result, command)
          ? createRouteFailure(503, missingSubmissionMessage)
          : validateSubmission(submission)
      )
    })
  });
  const decodePreviewPhotoRequest = (req) => {
    return chainRouteDecode((command) => {
      const payloadPhoto = command.payload.photo && typeof command.payload.photo === 'object'
        ? command.payload.photo
        : null;
      const foundPhoto = findKnownPhoto(command.payload.url, payloadPhoto);

      return foundPhoto
        ? createRouteDecodeSuccess({
            ...command,
            payload: {
              ...command.payload,
              photo: foundPhoto
            }
          })
        : createRouteDecodeFailure(404, 'Photo URL not found in active feed or curated collections.');
    })(decodeCommandOrFailure(
      decodeActivePhotoCommand(req.body),
      400,
      'Invalid parameter: "url" must be a non-empty string.'
    ));
  };
  const refreshActiveFeed = () => {
    state.photosList = getVisibleFeed();
  };

  function startPickerSessionPoller(sessionId, { recoveryOnly = false, recoverySocket = null, requestId = null } = {}) {
    const startTime = Date.now();
    let inFlight = false;
    let closed = false;
    let timedOut = false;
    const intervalId = setInterval(async () => {
      if (closed) return;
      if (Date.now() - startTime > 300000) {
        closed = true;
        timedOut = true;
        if (recoveryOnly) recoverySocket?.emit('google-photos-recovery-result', {
          requestId, ok: false, message: 'Google Photos selection timed out; no recovery result was confirmed.'
        });
        console.log(`Google Picker Poller: Session ${sessionId} timed out.`);
        clearInterval(intervalId);
        try {
          await googlePhotos.deletePickerSession(sessionId);
        } catch (error) {
          console.error(`Google Picker Poller: Failed to delete timed out session ${sessionId}:`, error.message);
        }
        return;
      }
      if (inFlight) return;
      inFlight = true;
      try {
        const session = await googlePhotos.getPickerSession(sessionId);
        if (closed || !session.mediaItemsSet) return;
        closed = true;

        console.log(`Google Picker Poller: Session ${sessionId} completed. ${recoveryOnly ? 'Recovering selected items' : 'Syncing items'}...`);
        clearInterval(intervalId);

        const result = recoveryOnly
          ? await googlePhotos.recoverSelectedGooglePhotosMedia(sessionId)
          : await googlePhotos.syncGoogleAlbum(sessionId, {
            poolPolicy: state.poolPolicies?.[GOOGLE_PHOTOS_CATEGORY]
          });
        if (recoveryOnly) {
          recoverySocket?.emit('google-photos-recovery-result', {
            requestId, ok: true,
            items: result.map(({ filename, localStatus }, index) => ({ index: index + 1, filename, localStatus }))
          });
          const present = result.filter(item => item.localStatus === 'nonempty').length;
          const missing = result.filter(item => item.localStatus === 'missing').length;
          const unavailable = result.filter(item => item.localStatus === 'unavailable').length;
          console.log(`Google Picker Recovery: selected=${result.length}, localBytesPresent=${present}, missing=${missing}, unavailable=${unavailable}.`);
        }

        if (getSelectedCategories().includes(GOOGLE_PHOTOS_CATEGORY)) {
          refreshActiveFeed();
        }

        broadcast(recoveryOnly ? { readOnly: true } : undefined);
        console.log(`Google Picker Poller: Session ${sessionId} completed and cached successfully.`);
      } catch (error) {
        if (timedOut) return;
        if (recoveryOnly) recoverySocket?.emit('google-photos-recovery-result', {
          requestId, ok: false,
          message: 'Recovery could not be confirmed. Check the Gallery before retrying; selected metadata may already have been recorded.'
        });
        console.error(`Google Picker Poller error for session ${sessionId}:`, error.message);
        clearInterval(intervalId);
      } finally {
        inFlight = false;
      }
    }, 3000);
  }

  app.get('/api/weather', createAsyncJsonRoute({
    handler: resolveWeatherData,
    status: 500,
    error: 'Failed to fetch weather data'
  }));

  app.get('/api/environment', createAsyncJsonRoute({
    handler: () => getEnvironmentData(),
    error: 'Failed to fetch indoor environment data'
  }));

  app.get('/api/environment/history', createAsyncJsonRoute({
    handler: (req) => getEnvironmentHistory(req.query),
    project: (readings) => ({ readings }),
    error: 'Failed to read environment history'
  }));

  app.get('/api/environment/history/stats', createAsyncJsonRoute({
    handler: (req) => getEnvironmentStats(req.query),
    error: 'Failed to calculate environment stats'
  }));

  app.get('/api/environment/settings', (_req, res) => res.json(getEnvironmentSettings()));
  app.get('/api/environment/adapters', (_req, res) => res.json({ adapters: getEnvironmentAdapters() }));

  app.post('/api/environment/settings', createAsyncJsonRoute({
    handler: (req) => updateEnvironmentSettings(req.body || {}),
    validate: (result) => result?.valid
      ? null
      : createRouteFailure(400, result?.error || 'Invalid environment settings.'),
    project: (result) => ({ success: true, settings: result.settings }),
    status: 500,
    error: 'Failed to save environment settings'
  }));

  app.get('/api/environment/history/export', createAsyncRoute(
    async (req, res) => {
      const format = String(req.query.format || 'json').toLowerCase();
      if (format === 'csv') {
        res.type('text/csv').send(await exportEnvironmentHistory(req.query));
        return;
      }
      res.json({ readings: await getEnvironmentHistory(req.query) });
    },
    (res, error) => sendError(
      res,
      503,
      'Failed to export environment history',
      { message: toErrorMessage(error) }
    )
  ));

  // A cache-only thumbnail never fetches or replaces the playback original.
  app.get('/api/google-photos/thumbnail/:mediaItemId', createAsyncRoute(
    async (req, res) => {
      const thumbnail = await googlePhotos.fetchLocalThumbnail(req.params.mediaItemId);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.send(thumbnail);
    },
    (res) => {
      res.setHeader('Cache-Control', 'no-store');
      return sendError(res, 404, 'Local thumbnail unavailable.');
    }
  ));

  app.get('/api/google-photos/media/:mediaItemId', createAsyncRoute(
    async (req, res) => {
      const media = await googlePhotos.fetchMediaItemBytes(req.params.mediaItemId, {
        width: normalizeMediaDimension(req.query.w, DEFAULT_GOOGLE_WIDTH),
        height: normalizeMediaDimension(req.query.h, DEFAULT_GOOGLE_HEIGHT),
        crop: req.query.c === '1'
      });

      res.setHeader('Content-Type', media.contentType);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.send(media.buffer);
    },
    // Provider errors can contain signed URLs; never return or cache them.
    (res) => {
      res.setHeader('Cache-Control', 'no-store');
      return sendError(res, 502, 'Failed to proxy Google Photos media item.');
    }
  ));

  // ponytail: both views use the same projection; selection is one bounded observation.
  const galleryRoute = (selection, privateSearch = false) => createAsyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const commentSearch = privateSearch && req.body?.privateCommentSearch === true;
    const crawlSearch = privateSearch && req.body?.privateCrawlSearch === true;
    if (privateSearch && (Object.keys(req.query).length || !isObject(req.body) || commentSearch === crawlSearch
      || Object.hasOwn(req.body, 'privateCommentSearch') && !commentSearch
      || Object.hasOwn(req.body, 'privateCrawlSearch') && !crawlSearch)
      || !privateSearch && (Object.hasOwn(req.query, 'privateCommentSearch') || Object.hasOwn(req.query, 'privateCrawlSearch'))) {
      return sendError(res, 400, 'Invalid gallery search mode.');
    }
    const paging = galleryPageRequest(privateSearch ? req.body : req.query);
    if (!paging) return sendError(res, 400, 'Invalid gallery scope, query, sort or paging (maximum 60 rows).');
    let commentKeys, privateCommentEntries;
    if (commentSearch || paging.commentPresence !== 'any') {
      try {
        // Both observations are synchronous; private values never enter the response.
        if (commentSearch) {
          privateCommentEntries = typeof readPhotoCommentEntries === 'function' ? readPhotoCommentEntries() : null;
          if (!(privateCommentEntries instanceof Map) || [...privateCommentEntries.values()].some(value => typeof value !== 'string')) {
            return sendError(res, 503, 'Private comment search unavailable.');
          }
          if (paging.commentPresence !== 'any') commentKeys = new Set(privateCommentEntries.keys());
        } else {
          commentKeys = typeof readPhotoCommentKeys === 'function' ? readPhotoCommentKeys() : null;
          if (!(commentKeys instanceof Set)) return sendError(res, 503, 'Comment presence unavailable.');
        }
      } catch { return sendError(res, 503, 'Private comment search unavailable.'); }
    }
    const result = projectPermanentGallery({ collections, commentKeys, privateCommentEntries, privateCrawlSearch:crawlSearch,
      googlePhotos: googlePhotos.getCachedMediaItems({ readOnly: true, includeUnavailable: true, preserveMembership: true }),
      manualGallery: typeof readManualGallery === 'function' ? readManualGallery(paging.scope) : undefined,
      excludedKeywords: state.excludedKeywords, ...paging, ...(selection ? {page: 1, pageSize: 200} : {}) });
    if (selection && result.status !== 'available') return sendError(res, 409, 'Library unavailable for selection.');
    if (selection && result.matching > 200) return sendError(res, 409, 'More than 200 matches; narrow the query.');
    const response = commentSearch ? {...result, privateCommentSearch:true}
      : crawlSearch ? {...result, privateCrawlSearch:true} : result;
    return res.json(selection ? { ...response, capability: 'bounded-gallery-observation-v1' } : response);
  }, (res, error) => privateSearch ? sendError(res, 503, 'Private search unavailable.')
    : sendError(res, 500, toErrorMessage(error)));
  app.get('/api/admin/permanent-gallery', galleryRoute(false));
  app.get('/api/admin/permanent-gallery-selection', galleryRoute(true));
  app.post('/api/admin/permanent-gallery', galleryRoute(false, true));
  app.post('/api/admin/permanent-gallery-selection', galleryRoute(true, true));

  // A delayed browser request must never nominate an out-of-date photo.
  // The current feed and the empty-state check belong to the server.
  app.post('/api/photos/bootstrap', createAsyncRoute(async (_req, res) => {
    if (state.activePhoto?.url || state.currentFrame?.primary?.url) return sendSuccess(res, 200);
    const photos = getVisibleFeed();
    const photo = photos[Math.floor(Math.random() * photos.length)];
    if (!photo) return sendSuccess(res, 200);
    if (!requireDispatcher(res, 'Photo selection dispatcher unavailable.')) return;
    const command = decodeActivePhotoCommand(photo);
    if (!command) return sendError(res, 500, 'Invalid feed photo.');
    // dispatchCommand applies the resulting state synchronously before its first await.
    await dispatchCommand(command);
    return sendSuccess(res, 200);
  }));

  // ponytail: reading a feed must never select a category or mutate playback.
  app.get('/api/photos', createAsyncRoute(async (req, res) => {
    const requested = req.query.category ? decodeCategorySelectionFromHttp(req.query)?.payload?.categories : undefined;
    res.json(publicPhotos(getVisibleFeed(requested)));
  }));

  app.post('/api/auth/google/credentials', createAsyncRoute(async (req, res) => {
    const { clientId, clientSecret } = req.body;
    if (!clientId || !clientSecret) {
      sendError(res, 400, 'Client ID and Client Secret are required.');
      return;
    }

    sendSuccess(res, 200, {
      success: googlePhotos.saveGoogleCredentials(clientId, clientSecret)
    });
  }));

  // Start only on an explicit same-origin form POST; never initiate a selection
  // or change saved credentials while rendering the admin page.
  app.post('/api/auth/google/picker', async (_req, res) => {
    try {
      const session = await googlePhotos.createPickerSessionUsingSavedAuthorization();
      const picker = new URL(session.pickerUri);
      if (picker.protocol !== 'https:' || picker.hostname !== 'photos.google.com'
        || picker.username || picker.password || picker.port || picker.search || picker.hash
        || picker.pathname === '/' || typeof session.id !== 'string' || !session.id) {
        throw new Error('Invalid Google Picker session');
      }
      startPickerSessionPoller(session.id);
      res.redirect(303, `${picker.toString().replace(/\/$/, '')}/autoclose`);
    } catch {
      res.status(503).send('Google Photos selection could not start. Existing authorization may need to be renewed; return to Lumina and check its Google Photos setup.');
    }
  });

  // The initiating socket itself owns the recovery result; no socket ID or
  // selection metadata is broadcast to other clients.
  io?.on?.('connection', socket => {
    socket.on('google-photos-recovery-start', async (requestId, acknowledge) => {
      if (typeof acknowledge !== 'function' || typeof requestId !== 'string'
        || !/^[0-9a-f-]{36}$/i.test(requestId)) return;
      try {
        const session = await googlePhotos.createPickerSessionUsingSavedAuthorization();
        const picker = new URL(session.pickerUri);
        if (picker.protocol !== 'https:' || picker.hostname !== 'photos.google.com'
          || picker.username || picker.password || picker.port || picker.search || picker.hash
          || picker.pathname === '/' || typeof session.id !== 'string' || !session.id) {
          throw new Error('Invalid Google Picker session');
        }
        if (!socket.connected) {
          await googlePhotos.deletePickerSession(session.id).catch(() => {});
          return;
        }
        startPickerSessionPoller(session.id, { recoveryOnly: true, recoverySocket: socket, requestId });
        acknowledge({ ok: true, pickerUrl: `${picker.toString().replace(/\/$/, '')}/autoclose` });
      } catch {
        acknowledge({ ok: false, message: 'Google Photos recovery selection could not start. Check Google Photos authorization in Lumina.' });
      }
    });
  });

  app.get('/api/auth/google/login', (_req, res) => {
    const redirectUri = isGoogleRedirectUri(googleRedirectUri);
    const state = randomBytes(32).toString('hex');
    const authUrl = googlePhotos.getGoogleAuthUrl(redirectUri || '', state);
    let authOrigin;

    try {
      authOrigin = new URL(authUrl, 'https://lumina.invalid').origin;
    } catch {
      res.status(500).send('Google Photos authorization URL is invalid.');
      return;
    }

    if (authOrigin === GOOGLE_AUTH_ORIGIN) {
      if (!redirectUri) {
        res.status(503).send('Google Photos OAuth callback URI is not configured.');
        return;
      }

      const currentTime = now();
      expireGoogleOAuthStates(currentTime);
      if (pendingGoogleOAuthStates.size >= GOOGLE_STATE_MAX_PENDING) {
        res.status(503).send('Google Photos authorization is temporarily busy.');
        return;
      }

      pendingGoogleOAuthStates.set(state, currentTime + GOOGLE_STATE_TTL_SECONDS * 1000);
      res.setHeader('Set-Cookie', googleStateCookie(state, redirectUri, GOOGLE_STATE_TTL_SECONDS));
    } else if (!authUrl.startsWith('/api/auth/google/sandbox-callback?')) {
      res.status(500).send('Google Photos authorization URL is invalid.');
      return;
    }

    res.redirect(authUrl);
  });

  app.get('/api/auth/google/callback', createGoogleAuthRoute(
    'Google Photos Auth Callback error',
    'Google Photos Link Failed',
    async (req, res) => {
      const redirectUri = isGoogleRedirectUri(googleRedirectUri);
      const cookieState = readGoogleStateCookie(req);
      res.setHeader('Set-Cookie', googleStateCookie('', redirectUri || 'http://localhost', 0));

      if (!redirectUri) {
        res.status(503).send('Google Photos OAuth callback URI is not configured.');
        return;
      }

      const state = req.query.state;
      const stateMatchesBrowser = isMatchingGoogleState(state, cookieState);
      const expiresAt = stateMatchesBrowser ? pendingGoogleOAuthStates.get(state) : undefined;
      if (stateMatchesBrowser) pendingGoogleOAuthStates.delete(state);
      if (expiresAt === undefined || expiresAt <= now()) {
        res.status(400).send('Google Photos authorization state is invalid, expired, or already used.');
        return;
      }

      if (req.query.error) {
        res.status(400).send('Google Photos authorization was not completed.');
        return;
      }

      const { code } = req.query;
      if (typeof code !== 'string' || !code) {
        res.status(400).send('Authentication code is missing from Google redirect.');
        return;
      }

      await googlePhotos.exchangeGoogleCode(code, redirectUri);

      const session = await googlePhotos.createPickerSession();
      startPickerSessionPoller(session.id);

      res.redirect(`${session.pickerUri}/autoclose`);
    }
  ));

  app.get('/api/auth/google/sandbox-callback', createGoogleAuthRoute(
    'Google Photos Sandbox Callback error',
    'Sandbox Google Photos Link Failed',
    async (req, res) => {
      await googlePhotos.exchangeGoogleCode('sandbox-code', '');
      const session = await googlePhotos.createPickerSession();
      await googlePhotos.syncGoogleAlbum(session.id, {
        poolPolicy: state.poolPolicies?.[GOOGLE_PHOTOS_CATEGORY]
      });

      if (getSelectedCategories().includes(GOOGLE_PHOTOS_CATEGORY)) {
        refreshActiveFeed();
      }
      broadcast();

      res.redirect('/?mode=remote&googleAuth=success');
    }
  ));

  app.get('/api/config', (_req, res) => {
    res.json({
      localIps: getLocalIpAddresses(),
      port,
      state: buildStateResponse()
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json(buildStateResponse());
  });

  // Compare and start dispatch synchronously: every model intent consumes the token.
  app.patch('/api/vision/model', createAsyncRoute(async (req, res) => {
    if (!requireDispatcher(res)) return;
    const { field, value, expectedRevision } = req.body || {};
    if (!['model', 'fallbackModel'].includes(field) || typeof value !== 'string'
      || typeof expectedRevision !== 'string' || !expectedRevision) {
      return res.status(400).json({ error: 'A model field, value and revision are required.' });
    }
    if (!state.visionModelRevision || expectedRevision !== state.visionModelRevision) {
      return res.status(409).json({ error: 'Vision settings changed; review before retrying.', state: buildStateResponse() });
    }
    await dispatchCommand(decodeStatePatchCommand({ visionConfig: { [field]: value } }));
    return res.json(buildStateResponse());
  }));

  // The comparison and dispatch initiation occur without an await between
  // them; the dispatcher changes the revision synchronously on every consent
  // intent, including legacy no-op revocations.
  app.patch('/api/vision/fallback-consent', createAsyncRoute(async (req, res) => {
    if (!requireDispatcher(res)) return;
    const { enabled, expectedRevision } = req.body || {};
    if (typeof enabled !== 'boolean' || typeof expectedRevision !== 'string' || !expectedRevision) {
      return res.status(400).json({ error: 'A boolean and consent revision are required.' });
    }
    if (enabled) return res.status(403).json({ error: 'Vision fallback cannot be enabled through the control interface.' });
    if (expectedRevision !== state.fallbackConsentRevision) {
      return res.status(409).json({ code: 'STALE_CONSENT_REVISION', error: 'Consent state changed; review before trying again.', state: buildStateResponse() });
    }
    await dispatchCommand(decodeStatePatchCommand({ allowOpenAiFallback: enabled }));
    return res.json(buildStateResponse());
  }));

  const createAdminSecretRoute = ({ decode, secretName, unavailableMessage = 'Admin secret dispatcher unavailable.' }) => createCommandRoute({
    decode: (req) => decode(req.body),
    invalidMessage: 'Invalid admin secret payload.',
    unavailableMessage,
    present: ({ command }) => ({
      secret: secretName,
      configured: Boolean(command.payload?.value),
      state: buildStateResponse()
    })
  });
  const createAsyncJobRoute = ({
    decode,
    effectType,
    present,
    invalidMessage,
    unavailableMessage,
    missingSubmissionMessage
  }) => createEffectSubmissionRoute({
    decode: (req) => decode(req.body),
    effectType,
    invalidMessage,
    unavailableMessage,
    missingSubmissionMessage,
    present
  });
  registerRouteSpecs(REST_ADMIN_SECRET_ROUTE_SPECS, createAdminSecretRoute);
  registerRouteSpecs(REST_ASYNC_JOB_ROUTE_SPECS, createAsyncJobRoute);

  // Comments are private admin reads/effects, never additions to shared snapshots.
  /** @param {(req:any,res:any)=>any} handler @returns {(req:any,res:any)=>any} */
  const privateCommentRoute = handler => (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return handler(req, res);
  };
  const knownCommentPhoto = url => getPhotoByUrl(collections, url, {
    [GOOGLE_PHOTOS_CATEGORY]: googlePhotos.getCachedMediaItems({ readOnly: true, includeUnavailable: true })
  });
  app.get('/api/admin/photo-occurrence', privateCommentRoute(createAsyncRoute(async (req, res) => {
    const url = req.query.url;
    if (typeof url !== 'string' || !url.trim() || url.length > 8192) return sendError(res,400,'A bounded exact photo URL is required.');
    if (typeof readOccurrenceCuration !== 'function') return sendError(res,503,'Occurrence reader unavailable.');
    return res.json(readOccurrenceCuration(url));
  })));
  app.patch('/api/admin/photo-occurrence', privateCommentRoute(createAsyncRoute(async (req, res) => {
    if (typeof writeOccurrenceCuration !== 'function') return sendError(res,503,'Occurrence writer unavailable.');
    const result = writeOccurrenceCuration(req.body);
    if (!result) return sendError(res,409,'Occurrence changed, is ambiguous or is no longer editable. Reload before saving.');
    return res.json({saved:true, failedAnnouncements:result.failedAnnouncements});
  })));
  app.get('/api/admin/photo-curation', privateCommentRoute(createAsyncRoute(async (/** @type {any} */ req, /** @type {any} */ res) => {
    const url = req.query.url;
    if (typeof url !== 'string' || !url.trim() || url.length > 8192) return sendError(res, 400, 'A bounded exact photo URL is required.');
    if (typeof readPhotoCuration !== 'function') return sendError(res, 503, 'Curation reader unavailable.');
    return res.json(readPhotoCuration(url));
  })));
  app.patch('/api/admin/photo-curation', privateCommentRoute(createAsyncRoute(async (/** @type {any} */ req, /** @type {any} */ res) => {
    if (!req.body || !Object.hasOwn(req.body,'expected')) return sendError(res,428,'Reload curation before saving; a last-read precondition is required.');
    const command = decodePhotoCurationCommand(req.body);
    if (!command) return sendError(res,400,'Invalid curation fields, capability or precondition.');
    if (typeof dispatchCommand !== 'function') return sendError(res,503,'Durable curation dispatcher unavailable.');
    const result = await dispatchCommand(command);
    const confirmation = result?.curation;
    if (confirmation?.url !== command.payload?.url || confirmation?.capability !== 'curated-fields-v1') return sendError(res,503,'Durable curation writer unavailable.');
    return confirmation.conflict ? res.status(409).json({error:'Curation changed or is no longer editable. Review latest before saving.',latest:confirmation})
      : res.json(confirmation);
  })));
  app.get('/api/admin/photo-comment', privateCommentRoute(createAsyncRoute(async (req, res) => {
    const url = req.query.url;
    if (typeof url !== 'string' || !url.trim()) return sendError(res, 400, 'A photo URL is required.');
    const photo = knownCommentPhoto(url);
    if (!photo) return sendError(res, 404, 'Photo URL not found.');
    if (typeof readPhotoComment !== 'function') return sendError(res, 503, 'Comment reader unavailable.');
    return res.json(await readPhotoComment(photo));
  })));
  app.patch('/api/admin/photo-comment', privateCommentRoute(createEffectSubmissionRoute({
    decode: req => !req.body || !Object.hasOwn(req.body, 'expected')
      ? createRouteDecodeFailure(428, 'Reload the comment before saving; a last-read precondition is required.')
      : decodePhotoCommentCommand(req.body),
    effectType: 'save-photo-comment',
    status: 200,
    guards: [({ command }) => knownCommentPhoto(command.payload.url) ? null : createRouteFailure(404, 'Photo URL not found.')],
    isSubmitted: submission => typeof submission?.comment === 'string',
    missingSubmissionMessage: 'Comment writer unavailable.',
    validateSubmission: submission => submission.conflict
      ? createRouteFailure(409, 'Comment changed elsewhere. Review the latest saved text.', { latest: { key: submission.key, comment: submission.comment, precondition: submission.precondition } }) : null,
    present: ({ submission }) => submission
  })));

  app.get('/api/pools', (_req, res) => {
    res.json([...Object.keys(collections), GOOGLE_PHOTOS_CATEGORY].map(buildPoolResponse));
  });

  app.patch('/api/pools/:name', createBatchCommandRoute({
    decode: decodePoolPatchRequest,
    invalidMessage: 'Invalid pool patch payload.',
    notFoundMessage: 'Pool patch did not modify any existing state.',
    allowNoop: true,
    protectPoolBatch: true,
    unavailableMessage: 'Pool dispatcher unavailable.',
    guards: [
      ({ decoded }) => ensurePoolPolicyTarget(decoded.name)
    ],
    present: ({ decoded }) => ({
      state: buildStateResponse(),
      pool: buildPoolResponse(decoded.name)
    })
  }));

  app.post('/api/pools/:name/crawl', createEffectSubmissionRoute({
    decode: (req) => decodePoolScopedRecrawlCommand(req.params.name),
    effectType: 'start-recrawl-job',
    unavailableMessage: 'Recrawl dispatcher unavailable.',
    missingSubmissionMessage: 'Recrawl job service unavailable.',
    guards: [
      ({ req }) => ensurePoolExists(req.params.name.trim())
    ],
    present: ({ req, submission }) => ({
      pool: buildPoolResponse(req.params.name.trim()),
      job: submission.job,
      reused: Boolean(submission.reused)
    })
  }));

  app.get('/api/pools/:name/photos', (req, res) => {
    const name = req.params.name.trim();
    const guardFailure = ensurePoolPolicyTarget(name);
    if (guardFailure) {
      sendRouteFailure(res, guardFailure, { name });
      return;
    }

    res.json(publicPhotos(getPoolPhotos(name)));
  });

  app.patch('/api/photos', createBatchCommandRoute({
    decode: decodePhotoPatchRequest,
    allowNoop: true,
    allowEmpty: false,
    invalidMessage: 'Invalid photo patch payload.',
    notFoundMessage: 'Photo URL not found in available photo collections.',
    emptyStatus: 404,
    emptyMessage: 'Photo URL not found in available photo collections.',
    guards: [
      ({ decoded }) => ensureKnownPhoto(decoded.responsePhoto.url)
    ],
    present: ({ decoded }) => ({
      photo: publicPhoto(decoded.responsePhoto)
    })
  }));

  const createAdvanceRoute = ({ decode, notFoundMessage, notFoundStatus }) => createCommandRoute({
    decode,
    notFoundMessage,
    notFoundStatus,
    present: () => ({
      activePhoto: publicPhoto(state.activePhoto)
    })
  });

  const REST_SINGLE_COMMAND_ROUTE_SPECS = [
    {
      method: 'post',
      path: '/api/photos/rate',
      decode: (req) => decodePhotoRatingCommand(req.body),
      allowNoop: true,
      guards: [({ command }) => ensureKnownPhoto(command.payload.url)],
      invalidMessage: 'Invalid parameter: "url" must be a non-empty string and "rating" must be null (unrated) or an integer between 1 and 10.',
      notFoundMessage: 'Photo URL not found in curated collections.',
      present: ({ command }) => ({
        url: command.payload.url,
        rating: command.payload.rating
      })
    },
    {
      method: 'post',
      path: '/api/config/keywords',
      decode: decodeKeywordConfigRequest,
      unavailableMessage: 'Keyword dispatcher unavailable.',
      allowNoop: true,
      guards: [
        ({ command }) => ensurePoolExists(command.payload.name)
      ],
      present: ({ command }) => ({
        category: command.payload.name,
        keywords: state.searchKeywords?.[command.payload.name] || []
      })
    },
    {
      method: 'post',
      path: '/api/state/categories',
      decode: (req) => decodeCategorySelectionFromHttp(req.body),
      invalidMessage: 'Invalid parameter: "categories" must be a non-empty string or array.',
      unavailableMessage: 'Category selection dispatcher unavailable.',
      guards: [({req}) => {
        if (!Object.hasOwn(req.body ?? {}, 'expectedCategories')) return null;
        const expected = req.body.expectedCategories;
        if (!Array.isArray(expected) || !expected.length || expected.length > 200
          || expected.some(value => typeof value !== 'string' || !value.trim() || value.includes(','))
          || new Set(expected.map(normalizeCategoryName)).size !== expected.length) {
          return createRouteFailure(400, 'Invalid observed category selection.');
        }
        const current = [...new Set(String(state.currentCategory ?? '').split(',').map(normalizeCategoryName).filter(Boolean))];
        return JSON.stringify(expected.map(normalizeCategoryName)) === JSON.stringify(current) ? null
          : createRouteFailure(409, 'Selection changed elsewhere. Reload this page and review before trying again.');
      }],
      present: () => ({
        state: buildStateResponse()
      })
    },
    {
      method: 'patch',
      path: '/api/state',
      decode: (req) => decodeUnguardedStatePatchCommand(req.body),
      invalidMessage: 'Invalid state patch payload.',
      allowNoop: true,
      send: (res, _status, body) => res.json(body),
      present: () => buildStateResponse()
    },
    {
      method: 'post',
      path: '/api/state/screensaver',
      decode: (req) => decodeScreensaverActiveCommand(req.body),
      invalidMessage: 'Invalid parameter: "active" must be a boolean.',
      present: () => ({
        screensaverActive: state.screensaverActive,
        state: buildStateResponse()
      })
    },
    {
      method: 'post',
      path: '/api/pools',
      decode: (req) => decodeAddPoolCommand(req.body),
      invalidMessage: 'Invalid pool payload. Provide a non-empty "name" and at least one keyword.',
      unavailableMessage: 'Pool dispatcher unavailable.',
      status: 201,
      guards: [
        ({ command }) => ensurePoolMissing(command.payload.name)
      ],
      notFoundMessage: ({ command }) => `Pool "${command.payload.name}" could not be created.`,
      send: respondWithState,
      present: ({ command }) => ({
        pool: buildPoolResponse(command.payload.name)
      })
    },
    {
      method: 'delete',
      path: '/api/pools/:name',
      decode: (req) => decodeDeletePoolCommand({ name: req.params.name }),
      invalidMessage: 'Invalid pool name.',
      unavailableMessage: 'Pool dispatcher unavailable.',
      guards: [
        ({ command }) => ensurePoolKnown(command.payload.name)
      ],
      notFoundMessage: ({ command }) => `Pool "${command.payload.name}" not found.`,
      send: respondWithState,
      present: ({ command }) => ({
        message: `Pool "${command.payload.name}" deleted successfully.`
      })
    },
    {
      method: 'patch',
      path: '/api/pools/:name/feed-sources/:source',
      decode: (req) => decodePoolFeedConfigCommand({
        name: req.params.name,
        source: req.params.source,
        config: req.body
      }),
      invalidMessage: 'Invalid feed source patch payload.',
      unavailableMessage: 'Pool dispatcher unavailable.',
      guards: [
        ({ command }) => ensurePoolExists(command.payload.name)
      ],
      notFoundMessage: ({ command }) => `Pool "${command.payload.name}" not found.`,
      send: respondWithState,
      present: ({ command }) => ({
        pool: buildPoolResponse(command.payload.name),
        feedSource: command.payload.source
      })
    },
    {
      method: 'post',
      path: '/api/photos/preview',
      decode: decodePreviewPhotoRequest,
      unavailableMessage: 'Preview dispatcher unavailable.',
      present: () => ({
        activePhoto: publicPhoto(state.activePhoto)
      })
    }
  ];

  registerRouteSpecs(REST_SINGLE_COMMAND_ROUTE_SPECS, createCommandRoute);
  registerRouteSpecs(REST_ADVANCE_PHOTO_ROUTE_SPECS, createAdvanceRoute);
};

module.exports.buildWeatherResponse = buildWeatherResponse;
