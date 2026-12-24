// @ts-check

const os = require('os');
const { galleryPageRequest, projectPermanentGallery } = require('./domain/permanentGallery.js');
const { publicPhoto, publicPhotos, publicSnapshot } = require('./domain/snapshot.js');
const { photoCommentKey } = require('./domain/photoComments.js');
const { normalizeReliablePhotoAddedAt } = require('./domain/photoTimestamps.js');
const { getPossibleGoogleProxyId } = require('./domain/googlePhotoProxy.js');
const { randomBytes, randomUUID, timingSafeEqual, createHash } = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { resolveActiveLocation, fetchWeatherForecast } = require('./services/weather.js');
const googlePhotos = require('./services/googlePhotos.js');
const { inspectPhotoCommentSource } = require('./services/photoComments.js');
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
// One validated provider URL shared by saved-authorization selection paths.
const pickerAutocloseUrl = session => {
  const picker = new URL(session.pickerUri);
  if (picker.protocol !== 'https:' || picker.hostname !== 'photos.google.com'
    || picker.username || picker.password || picker.port || picker.search || picker.hash
    || picker.pathname === '/' || typeof session.id !== 'string' || !session.id) {
    throw new Error('Invalid Google Picker session');
  }
  return `${picker.toString().replace(/\/$/, '')}/autoclose`;
};
// Observe selected private owners only; this does not authorize an association.
const captureReviewSelection = (id, readComment, withInventory, readGoogle, readLocalIds) => {
  if (typeof readComment !== 'function') throw new Error('Review unavailable');
  const comment = () => {
    const note = readComment({url:`/api/google-photos/media/${encodeURIComponent(id)}`});
    if (!note || note.key !== `google:${id}` || typeof note.comment !== 'string' || note.precondition !== 'exact-comment-v1') {
      throw new Error('Review unavailable');
    }
    return note.comment;
  };
  const google = () => {
    if (typeof readGoogle !== 'function') throw new Error('Review owner unavailable');
    const observed = readGoogle(id);
    if (observed && typeof observed.then === 'function') {
      Promise.resolve(observed).catch(() => {});
      throw new Error('Review owner unavailable');
    }
    const media = observed?.media;
    if (!observed || (observed.cache !== null && (typeof observed.cache !== 'object' || Array.isArray(observed.cache)))
      || !media || !['absent','empty','nonempty'].includes(media.status)
      || (media.status !== 'absent' && (!Array.isArray(media.stamp) || media.stamp.length !== 5 || media.stamp.some(value => typeof value !== 'string')))) {
      throw new Error('Review owner unavailable');
    }
    return observed;
  };
  const localConflict = () => {
    if (typeof readLocalIds !== 'function') throw new Error('Review owner unavailable');
    const ids = readLocalIds();
    if (!(ids instanceof Set) || [...ids].some(value => typeof value !== 'string')) throw new Error('Review owner unavailable');
    return ids.has(id);
  };
  // An unconfigured feed owner is unknown, not proof that old references do not exist.
  if (typeof withInventory !== 'function') return {id,comment:comment(),google:google(),localConflict:localConflict(),feedInventory:'unconfigured',memberships:null};
  let active = true, invoked = false, captured, result;
  try {
    result = withInventory((inventory,reader) => {
      if (!active || invoked) throw new Error('Review admission unavailable');
      invoked = true;
      if (!inventory || inventory.status !== 'available' || inventory.complete !== true || !Array.isArray(inventory.googleIds)
        || inventory.googleIds.some(value => typeof value !== 'string') || typeof reader?.list !== 'function' || typeof reader?.read !== 'function') {
        throw new Error('Review inventory unavailable');
      }
      const listing = reader.list();
      if (!listing || listing.complete !== true || !Array.isArray(listing.feeds) || listing.feeds.length > 200) throw new Error('Review inventory unavailable');
      const memberships = listing.feeds.flatMap(summary => {
        const feed = reader.read(summary?.id);
        if (!feed || feed.id !== summary.id || typeof feed.name !== 'string' || typeof feed.playbackEnabled !== 'boolean'
          || !Array.isArray(feed.members) || feed.members.length > 200) throw new Error('Review inventory unavailable');
        return feed.members.flatMap((member,ordinal) => member?.source === 'google' && member.id === id
          ? [{feedId:feed.id,name:feed.name,playbackEnabled:feed.playbackEnabled,ordinal}] : []);
      });
      if (inventory.googleIds.includes(id) !== (memberships.length > 0)) throw new Error('Review inventory unavailable');
      captured = {id,comment:comment(),google:google(),localConflict:localConflict(),feedInventory:'available',memberships};
      return captured;
    });
  } finally { active = false; }
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    throw new Error('Review admission unavailable');
  }
  if (!invoked || result !== captured) throw new Error('Review admission unavailable');
  return captured;
};

const hasReviewLegacy = selection => selection.google.cache !== null || selection.google.media.status !== 'absent'
  || selection.localConflict || Boolean(selection.comment) || (selection.memberships?.length ?? 0) > 0;

// Creation dates are clues for the initiating curator, never identity evidence.
/** @param {unknown} value @returns {string|null} */
const reviewCreationDay = value => typeof value === 'string'
  ? normalizeReliablePhotoAddedAt(value)?.slice(0,10) ?? null : null;

// A curator sees only this projection on the initiating socket, never owner IDs or note text.
const projectReviewSelection = (selection, previewStatus, uncheckedFeedsAccepted = false) => {
  return {
    cache: selection.google.cache === null ? 'absent' : 'present',
    media: selection.google.media.status,
    commentPresent: Boolean(selection.comment),
    feedInventory: selection.feedInventory,
    memberships: selection.memberships?.map(({name,playbackEnabled,ordinal}) => ({name,playbackEnabled,position:ordinal+1})) ?? null,
    ...(selection.localConflict ? {localConflict:true} : {}),
    comparisonReady: !selection.localConflict && (selection.feedInventory === 'available' || uncheckedFeedsAccepted) && (!hasReviewLegacy(selection) || previewStatus === 'available')
  };
};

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
 *   readPhotoCuration?: (url: string, recovery?: boolean) => Record<string, unknown>,
 *   readLocalPoolExport?: (includePrivateComments: boolean) => string,
 *   readSavedPhotoNotes?: () => string,
 *   readPhotoComment?: (photo: Record<string, unknown>) => {key: string, comment: string},
 *   readPhotoCommentForReview?: (photo: Record<string, unknown>) => {key: string, comment: string, precondition: string},
 *   readPhotoCommentKeysForReview?: () => Set<string>,
 *   readLocalGoogleIdsForReview?: () => Set<string>,
 *   readGoogleForReview?: (id: string) => {cache: unknown, media: {status: string, stamp?: string[]}},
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
      'displayIntent' in result
      || (result.reducerResult?.events?.length || 0) > 0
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
  withManualReferenceInventory,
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
  statePublisher,
  readLocalPoolExport = /** @type {((includePrivateComments:boolean)=>string)|undefined} */ (undefined),
  readSavedPhotoNotes = /** @type {(()=>string)|undefined} */ (undefined),
  readPhotoComment,
  readPhotoCommentForReview,
  readPhotoCommentKeysForReview,
  readLocalGoogleIdsForReview,
  readGoogleForReview,
  readPhotoCommentKeys,
  readPhotoCommentEntries,
  readOccurrenceCuration,
  writeOccurrenceCuration,
  readPhotoCuration = /** @type {((url:string,recovery?:boolean)=>Record<string,unknown>)|undefined} */ (undefined)
}) {
  let pendingGoogleOAuthState = null;
  let googleLoginIntent = 0;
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
    if (statePublisher) statePublisher.broadcast(publicSnapshot(state));
    else io.emit('state-sync', publicSnapshot(state));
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
  const dispatchSingle = async command => {
    const result = await dispatchCommand(command);
    return { results: [result], changed: didDispatchChange(result) };
  };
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
    (res) => {
      console.error(`${label}: authorization failed.`);
      res.status(500).send(`${failureMessage}.`);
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
    protectPoolBatch = false,
    synchronousSingle = () => false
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
      run: async ({ req, decoded }) => {
        // ponytail: a guarded single command starts before this route yields.
        const batchResult = synchronousSingle({ req, decoded })
          ? await dispatchSingle(decoded.commands[0])
          : await dispatchAll(decoded.commands, protectPoolBatch);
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
  // A saved cache row and a delivered screen update are different outcomes.
  const announceReviewedGoogleFeed = () => {
    try {
      if (!getSelectedCategories().includes(GOOGLE_PHOTOS_CATEGORY)) return 'not-selected';
      refreshActiveFeed(); broadcast({readOnly:true}); return 'announced';
    } catch { return 'unavailable'; }
  };

  // The same current local/comment projection protects reviewed and legacy paths.
  const readReviewProtectedIds = () => {
    if (typeof readLocalGoogleIdsForReview !== 'function' || typeof readPhotoCommentKeysForReview !== 'function') throw new Error('Review owner unavailable.');
    const localIds = readLocalGoogleIdsForReview(), keys = readPhotoCommentKeysForReview();
    if (!(localIds instanceof Set) || [...localIds].some(id => typeof id !== 'string')
      || !(keys instanceof Set) || [...keys].some(key => typeof key !== 'string')) throw new Error('Review owner unavailable.');
    const protectedIds = new Set(localIds);
    keys.forEach(key => {
      const canonical = key.startsWith('url:') ? photoCommentKey({url:key.slice(4)}) : key;
      if (canonical?.startsWith('google:')) protectedIds.add(canonical.slice(7));
      else if (key.startsWith('url:')) {
        const possible = getPossibleGoogleProxyId(key.slice(4));
        if (possible) protectedIds.add(possible);
      }
    });
    return protectedIds;
  };

  // An absent manual-feed owner is unknown; use the existing reviewed path.
  const sendReviewedImportGuidance = (res, {authorized = false, setupRequired = false, status = 200} = {}) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    const back = authorized ? '/?mode=remote&amp;googleAuth=success' : '/?mode=remote';
    const notice = authorized ? '<p>Google authorization saved.</p>' : setupRequired && status !== 409
      ? '<p>Google authorization was not saved. Configure both Google client credentials before continuing.</p>' : '';
    const next = setupRequired
      ? 'Return to Lumina, configure both Google client credentials in Image Feeds, and authorize before using <strong>Choose photos with review</strong>.'
      : `${authorized ? '' : 'Quick import requires configured manual feeds. '}Return to Lumina and choose <strong>Choose photos with review</strong> in Image Feeds.`;
    res.status(status).type('html').send(`${notice}<p>${next}</p><a href="${back}">Return to Lumina</a>`);
  };

  // Import status is an ephemeral report, without provider details or IDs.
  const reportGoogleImport = (ok, reviewRequired = false) => {
    try { io.emit('google-photos-import-result', {ok,...(reviewRequired ? {reviewRequired:true} : {})}); }
    catch { console.warn('Google Photos import status could not be delivered.'); }
  };
  function startPickerSessionPoller(sessionId, { ownerEpoch, recoveryOnly = false, recoverySocket = null, requestId = null } = {}) {
    const isCurrent = () => ownerEpoch === googlePhotos.getGoogleAuthorizationEpoch();
    const cancelStale = () => {
      if (isCurrent()) return false;
      closed = true;
      clearInterval(intervalId);
      if (recoveryOnly) recoverySocket?.emit('google-photos-recovery-result', {
        requestId, ok: false, message: 'Google authorization changed; recovery could not be confirmed. Check the Gallery before retrying.'
      });
      else reportGoogleImport(false);
      return true;
    };
    const startTime = Date.now();
    let inFlight = false;
    let closed = false;
    let timedOut = false;
    const intervalId = setInterval(async () => {
      if (closed) return;
      if (cancelStale()) return;
      if (Date.now() - startTime > 300000) {
        closed = true;
        timedOut = true;
        if (recoveryOnly) recoverySocket?.emit('google-photos-recovery-result', {
          requestId, ok: false, message: 'Google Photos selection timed out; no recovery result was confirmed.'
        });
        else reportGoogleImport(false);
        console.log('Google Picker Poller: Selection timed out.');
        clearInterval(intervalId);
        try {
          await googlePhotos.deletePickerSession(sessionId);
        } catch {
          console.error('Google Picker Poller: Failed to delete timed-out selection.');
        }
        return;
      }
      if (inFlight) return;
      inFlight = true;
      try {
        const session = await googlePhotos.getPickerSession(sessionId);
        if (closed) return;
        if (cancelStale()) return;
        if (!session.mediaItemsSet) return;
        closed = true;

        console.log(`Google Picker Poller: Selection completed. ${recoveryOnly ? 'Recovering selected items' : 'Syncing items'}...`);
        clearInterval(intervalId);

        const reviewedOwners = typeof withManualReferenceInventory === 'function' ? {readReviewProtectedIds} : {};
        const result = recoveryOnly
          ? await googlePhotos.recoverSelectedGooglePhotosMedia(sessionId, {withReferenceInventory:withManualReferenceInventory,...reviewedOwners})
          : await googlePhotos.syncGoogleAlbum(sessionId, {
            poolPolicy: state.poolPolicies?.[GOOGLE_PHOTOS_CATEGORY],
            withReferenceInventory: withManualReferenceInventory,
            ...reviewedOwners
          });
        if (cancelStale()) return;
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
        if (!recoveryOnly) reportGoogleImport(true);
        console.log('Google Picker Poller: Selection processed.');
      } catch (error) {
        if (timedOut || cancelStale()) return;
        const reviewRequired = error?.code === 'GOOGLE_REVIEW_REQUIRED';
        if (recoveryOnly) recoverySocket?.emit('google-photos-recovery-result', {
          requestId, ok: false,
          message: reviewRequired ? 'Selection includes existing history. Use the review flow; check Gallery before retrying.'
            : 'Recovery could not be confirmed. Check the Gallery before retrying; selected metadata may already have been recorded.'
        });
        else reportGoogleImport(false,reviewRequired);
        console.error(reviewRequired
          ? 'Google Picker Poller: Selection requires review.'
          : 'Google Picker Poller: Selection could not be confirmed.');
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

  // Explicit private review; pool data and unrelated settings stay on the host.
  app.post('/api/admin/private-photo-notes/review', (/** @type {any} */ req, /** @type {any} */ res) => {
    res.setHeader('Cache-Control','no-store');
    if (!isObject(req.body) || Object.keys(req.body).length !== 1 || req.body.includePrivateComments !== true) {
      return sendError(res,400,'Choose to review private photo notes.');
    }
    if (typeof readSavedPhotoNotes !== 'function') return sendError(res,503,'Private photo notes unavailable.');
    try {
      const body=readSavedPhotoNotes();
      if (typeof body !== 'string' || !body) throw new Error('Notes unavailable.');
      res.setHeader('X-Lumina-Private-Notes','v1');
      return res.type('application/json').send(body);
    } catch { return sendError(res,503,'Private photo notes unavailable.'); }
  });

  // Explicit private download of the saved local-pool portion, never a full backup.
  app.post('/api/admin/local-pools/export', (/** @type {any} */ req, /** @type {any} */ res) => {
    res.setHeader('Cache-Control','no-store');
    if (!isObject(req.body) || Object.keys(req.body).length !== 1
      || typeof req.body.includePrivateComments !== 'boolean') {
      return sendError(res,400,'Choose whether to include separate private photo notes.');
    }
    if (typeof readLocalPoolExport !== 'function') return sendError(res,503,'Local pool export unavailable.');
    try {
      const body=readLocalPoolExport(req.body.includePrivateComments);
      if (typeof body !== 'string' || !body) throw new Error('Export unavailable.');
      res.setHeader('X-Lumina-Export','local-pools-v1');
      res.setHeader('Content-Disposition','attachment; filename="lumina-local-pools.json"');
      return res.type('application/json').send(body);
    } catch { return sendError(res,503,'Local pool export unavailable.'); }
  });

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

  // The canonical Gallery URL selects an owner; it is not authorization or a revision.
  const pendingReviewId = url => {
    if (typeof url !== 'string' || url.length > 4096) return null;
    try {
      const id = googlePhotos.getGooglePhotoMediaItemId(url);
      return typeof id === 'string' && id && googlePhotos.buildGooglePhotoProxyUrl(id) === url ? id : null;
    } catch { return null; }
  };
  const pendingBody = (body, keys) => body && typeof body === 'object' && !Array.isArray(body)
    && Object.keys(body).sort().join(',') === keys;
  // ponytail: recovery derives its precondition from the existing row, not a session ledger.
  app.post('/api/admin/google-photos/review-status', (req,res) => {
    res.setHeader('Cache-Control','no-store');
    const id = pendingBody(req.body,'url') && pendingReviewId(req.body.url);
    if (!id) return res.status(400).json({ok:false,message:'Invalid photo selection.'});
    try {
      const status = googlePhotos.getPendingSourceReview(id);
      if (!status || typeof status.pending !== 'boolean' || (status.pending
        && (typeof status.revision !== 'string' || !/^[a-f0-9]{64}$/.test(status.revision)
          || (status.missing !== undefined && typeof status.missing !== 'boolean')
          || (status.created !== undefined && status.created !== true)
          || (status.created === true ? typeof status.undoAvailable !== 'boolean' : status.undoAvailable !== undefined)))) throw new Error('Review unavailable');
      return res.json(status.pending ? {pending:true,revision:status.revision,...(status.missing ? {missing:true} : {}),
        ...(status.created ? {created:true,undoAvailable:status.undoAvailable} : {})} : {pending:false});
    } catch { return res.status(503).json({ok:false,message:'The pending source decision is unavailable.'}); }
  });
  app.post('/api/admin/google-photos/review-resolve', (req,res) => {
    res.setHeader('Cache-Control','no-store');
    const id = pendingBody(req.body,'choice,revision,url') && pendingReviewId(req.body.url);
    if (!id || !['keep','undo'].includes(req.body.choice) || typeof req.body.revision !== 'string'
      || !/^[a-f0-9]{64}$/.test(req.body.revision)) return res.status(400).json({ok:false,message:'Invalid review decision.'});
    let attempted = false;
    try {
      const epoch = googlePhotos.getGoogleAuthorizationEpoch(), status = googlePhotos.getPendingSourceReview(id);
      if (!status?.pending || status.revision !== req.body.revision || (req.body.choice === 'undo' && status.created && !status.undoAvailable)) {
        return res.status(409).json({ok:false,message:'The source decision changed. Review again.'});
      }
      // An exception after entering the owner may follow the atomic rename.
      attempted = true;
      const saved = googlePhotos.resolvePendingSourceReview(id,epoch,req.body.revision,req.body.choice);
      if (!saved || saved.id !== id) throw new Error('Review unavailable');
      if (!saved.needsDownload) return res.json({ok:true,...(saved.needsRefresh ? {feedStatus:announceReviewedGoogleFeed()} : {})});
      let localStatus = 'unavailable';
      try {
        const owner = googlePhotos.observeGoogleReviewOwners(id);
        if (!owner?.cache) throw new Error('Review unavailable');
        Promise.resolve(googlePhotos.downloadSyncMediaItems([owner.cache],new Set([id]),{preserveExisting:true})).catch(() => {});
        localStatus = 'pending';
      } catch { /* The source was saved; a download was not confirmed. */ }
      return res.json({ok:true,localStatus,feedStatus:announceReviewedGoogleFeed()});
    } catch {
      return res.status(503).json(attempted
        ? {ok:false,uncertain:true,message:'The decision could not be confirmed. Check it again before retrying.'}
        : {ok:false,message:'The pending source decision is unavailable.'});
    }
  });

  // Yield between small local-file batches; no provider or media bytes are read.
  const observeGoogleLocalFiles = async (items, res) => {
    const statuses = new Map();
    for (let index = 0; index < items.length; index++) {
      if (res.destroyed) return null;
      const item = items[index];
      if (!statuses.has(item.url)) {
        let status;
        try { status = googlePhotos.inspectLocalMedia(item.id); } catch { status = 'unavailable'; }
        statuses.set(item.url, status === 'missing' || status === 'nonempty' ? status : 'unavailable');
      }
      if ((index + 1) % 64 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    return res.destroyed ? null : statuses;
  };

  // ponytail: both views use the same projection; selection is one bounded observation.
  const galleryRoute = (selection, privateSearch = false) => createAsyncRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const commentSearch = privateSearch && req.body?.privateCommentSearch === true;
    const crawlSearch = privateSearch && req.body?.privateCrawlSearch === true;
    const dayFilter = privateSearch && typeof req.body?.creationDay === 'string';
    if (privateSearch && (Object.keys(req.query).length || !isObject(req.body)
      || (commentSearch && crawlSearch) || !(commentSearch || crawlSearch || dayFilter)
      || Object.hasOwn(req.body, 'privateCommentSearch') && !commentSearch
      || Object.hasOwn(req.body, 'privateCrawlSearch') && !crawlSearch)
      || !privateSearch && (Object.hasOwn(req.query, 'privateCommentSearch') || Object.hasOwn(req.query, 'privateCrawlSearch') || Object.hasOwn(req.query, 'creationDay'))) {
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
    const googleRows = googlePhotos.getCachedMediaItems({ readOnly: true, includeUnavailable: true, preserveMembership: true });
    if (paging.localFile === 'missing' && typeof googlePhotos.inspectLocalMedia !== 'function') {
      return sendError(res, 503, 'Local Google cache check unavailable.');
    }
    const localMediaStatuses = paging.localFile === 'missing' ? await observeGoogleLocalFiles(googleRows, res) : undefined;
    if (paging.localFile === 'missing' && !localMediaStatuses) return;
    const result = projectPermanentGallery({ collections, commentKeys, privateCommentEntries, privateCrawlSearch:crawlSearch,
      googlePhotos: googleRows, localMediaStatuses,
      manualGallery: typeof readManualGallery === 'function' ? readManualGallery(paging.scope) : undefined,
      playbackPhotos: state.photosList, excludedKeywords: state.excludedKeywords, ...paging, ...(selection ? {page: 1, pageSize: 200} : {}) });
    if (selection && result.status !== 'available') return sendError(res, 409, 'Library unavailable for selection.');
    if (selection && result.matching > 200) return sendError(res, 409, 'More than 200 matches; narrow the query.');
    const response = commentSearch ? {...result, privateCommentSearch:true}
      : crawlSearch ? {...result, privateCrawlSearch:true} : result;
    const checked = localMediaStatuses ? {...response, unavailableLocalFiles: [...localMediaStatuses.values()].filter(status => status === 'unavailable').length} : response;
    return res.json(selection ? { ...checked, capability: 'bounded-gallery-observation-v1' } : checked);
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
    const { clientId, clientSecret } = req.body || {};
    if (typeof clientId !== 'string' || !clientId.trim() || typeof clientSecret !== 'string' || !clientSecret.trim()) {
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
    if (typeof withManualReferenceInventory !== 'function') {
      sendReviewedImportGuidance(res,{status:409}); return;
    }
    try {
      const ownerEpoch = googlePhotos.getGoogleAuthorizationEpoch();
      const session = await googlePhotos.createPickerSessionUsingSavedAuthorization({requireCompleteAuthorization:true});
      if (ownerEpoch !== googlePhotos.getGoogleAuthorizationEpoch()) throw new Error('Google authorization changed');
      const pickerUrl = pickerAutocloseUrl(session);
      startPickerSessionPoller(session.id, { ownerEpoch });
      res.redirect(303, pickerUrl);
    } catch (error) {
      if (error?.code === 'GOOGLE_QUICK_SETUP_REQUIRED') { sendReviewedImportGuidance(res,{setupRequired:true,status:409}); return; }
      res.status(503).send('Google Photos selection could not start. Existing authorization may need to be renewed; return to Lumina and check its Google Photos setup.');
    }
  });

  // The initiating socket itself owns the recovery result; no socket ID or
  // selection metadata is broadcast to other clients.
  io?.on?.('connection', socket => {
    // One ephemeral review belongs only to this socket; no shared review registry.
    let review = null;
    // ponytail: discard only this review's session; never retry under a later grant.
    const discardReviewSession = current => {
      const sessionId = current.sessionId;
      current.sessionId = null;
      try {
        if (!current.retainSession && sessionId && current.epoch === googlePhotos.getGoogleAuthorizationEpoch()
          && typeof googlePhotos.deletePickerReviewSession === 'function') {
          Promise.resolve(googlePhotos.deletePickerReviewSession(sessionId,current.epoch)).catch(() => {});
        }
      } catch { /* Cancellation must not depend on best-effort provider cleanup. */ }
    };
    const clearReview = current => {
      if (review !== current) return;
      review = null;
      current.selection = null;
      current.overlaps = null;
      current.recoveryScan = null;
      clearTimeout(current.timer);
      current.controller.abort();
      discardReviewSession(current);
    };
    const reviewIsCurrent = current => review === current && socket.connected
      && !current.controller.signal.aborted && current.epoch === googlePhotos.getGoogleAuthorizationEpoch();
    socket.on('disconnect', () => { if (review) clearReview(review); });

    socket.on('google-photos-review-start', async (requestId, acknowledge) => {
      if (typeof acknowledge !== 'function' || typeof requestId !== 'string'
        || !/^[0-9a-f-]{36}$/i.test(requestId)) return;
      const unconfigured = withManualReferenceInventory == null;
      if ((!unconfigured && typeof withManualReferenceInventory !== 'function')
        || ![readPhotoCommentForReview,readPhotoCommentKeysForReview,readLocalGoogleIdsForReview,readGoogleForReview]
          .every(owner => typeof owner === 'function')) {
        acknowledge({ok:false,reason:'review-unavailable'}); return;
      }
      if (review) { acknowledge({ok:false,message:'Finish or cancel the current review first.'}); return; }
      // ponytail: observe existing owners before opening Google; publication rechecks them.
      let active = true, invoked = false, admitted;
      try {
        if (unconfigured) { readReviewProtectedIds(); invoked = true; admitted = true; }
        else admitted = withManualReferenceInventory(inventory => {
          if (!active || invoked || !inventory || inventory.status !== 'available' || inventory.complete !== true
            || !Array.isArray(inventory.googleIds) || inventory.googleIds.some(id => typeof id !== 'string')) throw new Error('Review unavailable.');
          invoked = true; readReviewProtectedIds(); return true;
        });
      } catch { acknowledge({ok:false,reason:'review-unavailable'}); return; }
      finally { active = false; }
      if (admitted && typeof admitted.then === 'function') {
        Promise.resolve(admitted).catch(() => {}); acknowledge({ok:false,reason:'review-unavailable'}); return;
      }
      if (!invoked || admitted !== true) { acknowledge({ok:false,reason:'review-unavailable'}); return; }
      const current = {requestId,epoch:googlePhotos.getGoogleAuthorizationEpoch(),controller:new AbortController(),
        sessionId:null,busy:false,timer:null,selection:null,overlaps:null,retainSession:false};
      review = current;
      current.timer = setTimeout(() => clearReview(current), 5 * 60 * 1000);
      current.timer.unref?.();
      try {
        const session = await googlePhotos.createPickerSessionUsingSavedAuthorization();
        current.sessionId = typeof session?.id === 'string' ? session.id : null;
        if (!reviewIsCurrent(current)) {
          discardReviewSession(current);
          if (review === current) { clearReview(current); if (socket.connected) acknowledge({ok:false,message:'Review could not start.'}); }
          return;
        }
        const pickerUrl = pickerAutocloseUrl(session);
        acknowledge({ok:true,pickerUrl,...(unconfigured ? {manualFeedInventory:'unconfigured'} : {})});
      } catch {
        if (review === current) { clearReview(current); if (socket.connected) acknowledge({ok:false,message:'Review could not start.'}); }
      }
    });

    // Filter only as a navigation hint; preview and association recheck every owner.
    socket.on('google-photos-review-find-missing', async (requestId, acknowledge) => {
      if (typeof acknowledge !== 'function') return;
      const current = review;
      if (!current || current.requestId !== requestId || !reviewIsCurrent(current)
        || !current.sessionId || current.busy || typeof withManualReferenceInventory !== 'function'
        || typeof googlePhotos.getRecoveryReviewCacheIds !== 'function' || typeof googlePhotos.inspectLocalMedia !== 'function') {
        if (current && !reviewIsCurrent(current)) clearReview(current);
        acknowledge({ok:false,message:'Recovery scan unavailable.'}); return;
      }
      current.busy = true;
      current.selection = null;
      current.recoveryScan = null;
      let response = null;
      try {
        const observed = await googlePhotos.withPickerReviewItems(current.sessionId,{
          signal:current.controller.signal,
          observeSelected:items => {
            if (!reviewIsCurrent(current) || !Array.isArray(items) || items.length > 2000) throw new Error('Review unavailable');
            const known = googlePhotos.getRecoveryReviewCacheIds();
            if (!(known instanceof Set)) throw new Error('Review unavailable');
            return {total:items.length,candidates:items.flatMap((item,index) => item?.type === 'PHOTO' && known.has(item.id)
              ? [{index,id:item.id,url:item.id}] : [])};
          }
        });
        if (!reviewIsCurrent(current)) { if (review === current) clearReview(current); return; }
        const statuses = await observeGoogleLocalFiles(observed.candidates,{get destroyed(){return !reviewIsCurrent(current);}});
        if (!statuses || !reviewIsCurrent(current)) { if (review === current) clearReview(current); return; }
        const matches = observed.candidates.filter(item => statuses.get(item.url) === 'missing');
        const unchecked = observed.candidates.filter(item => statuses.get(item.url) === 'unavailable').length;
        current.recoveryScan = {total:observed.total,ids:new Map(matches.map(item => [item.index,item.id]))};
        response = {ok:true,total:observed.total,indexes:matches.map(item => item.index),unchecked};
      } catch {
        if (reviewIsCurrent(current)) response = {ok:false,message:'Recovery scan unavailable. Review all selections or try again.'};
        else if (review === current) clearReview(current);
      } finally { current.busy = false; }
      if (response && reviewIsCurrent(current)) acknowledge(response);
    });

    const previewReview = async (requestId, index, acknowledge, matchesOnly = false) => {
      if (typeof acknowledge !== 'function') return;
      const current = review;
      if (!current || current.requestId !== requestId || !reviewIsCurrent(current)
        || !current.sessionId || current.busy || !Number.isInteger(index) || index < 0 || index >= 2000
        || (matchesOnly && !current.recoveryScan?.ids.has(index))) {
        if (current && !reviewIsCurrent(current)) clearReview(current);
        acknowledge({ok:false,message:'Review is unavailable or has expired.'}); return;
      }
      current.busy = true;
      current.selection = null;
      let selection = null, receipt = null, response = null, localDigest = null, selectedCreationDay = null;
      try {
        const result = await googlePhotos.getPickerReviewPreview(current.sessionId, index, {
          signal:current.controller.signal,
          observeSelected: (picked, item) => {
            if (!reviewIsCurrent(current) || selection || typeof readPhotoCommentForReview !== 'function'
              || !picked || typeof picked.id !== 'string' || (current.overlaps && current.overlaps.get(index) !== picked.id)
              || (matchesOnly && current.recoveryScan?.ids.get(index) !== picked.id)
              || !/^[a-f0-9]{64}$/.test(picked.providerDigest)
              || !/^[a-f0-9]{64}$/.test(picked.previewDigest)) throw new Error('Review unavailable');
            receipt = picked;
            selectedCreationDay = item?.id === picked.id ? reviewCreationDay(item.createTime) : null;
            selection = captureReviewSelection(picked.id, readPhotoCommentForReview, withManualReferenceInventory, readGoogleForReview, readLocalGoogleIdsForReview);
          }
        });
        if (!reviewIsCurrent(current)) { if (review === current) clearReview(current); return; }
        if (!selection || !receipt || !result || result.index !== index || !Number.isInteger(result.total) || result.total < 1 || result.total > 2000
          || index >= result.total || (matchesOnly && result.total !== current.recoveryScan?.total)
          || !Buffer.isBuffer(result.preview) || !result.preview.length || result.preview.length > 2 * 1024 * 1024
          || createHash('sha256').update(result.preview).digest('hex') !== receipt.previewDigest) {
          throw new Error('Invalid preview');
        }
        let previousPreview = null, previewStatus = 'not-present';
        if (selection.google.media.status === 'nonempty') {
          try {
            previousPreview = await googlePhotos.fetchLocalReviewThumbnail(selection.id, {
              signal:current.controller.signal,
              observeInput: digest => {
                if (!reviewIsCurrent(current) || localDigest !== null || typeof digest !== 'string'
                  || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid local comparison');
                localDigest = digest;
              }
            });
            if (!Buffer.isBuffer(previousPreview) || !previousPreview.length || previousPreview.length > 2 * 1024 * 1024 || localDigest === null) throw new Error('Invalid local preview');
            previewStatus = 'available';
          } catch { previousPreview = null; previewStatus = 'unavailable'; localDigest = null; }
          if (!reviewIsCurrent(current)) { if (review === current) clearReview(current); return; }
        }
        // ponytail: one final observation covers both local decoding and an initially absent file.
        const fresh = captureReviewSelection(selection.id, readPhotoCommentForReview, withManualReferenceInventory, readGoogleForReview, readLocalGoogleIdsForReview);
        if (!isDeepStrictEqual(selection,fresh)) throw new Error('Review changed');
        // In unconfigured mode the overlap map exists only after an acknowledged batch.
        const uncheckedFeedsAccepted = selection.feedInventory === 'unconfigured' && withManualReferenceInventory == null
          && current.overlaps?.get(index) === selection.id;
        const legacy = projectReviewSelection(selection,previewStatus,uncheckedFeedsAccepted);
        const recoveryReady = !selection.localConflict && (selection.feedInventory === 'available' || uncheckedFeedsAccepted)
          && hasReviewLegacy(selection) && selection.google.media.status === 'absent';
        // This is not authorization: any future write must revalidate it again.
        current.selection = legacy.comparisonReady || recoveryReady ? {...selection,index,providerDigest:receipt.providerDigest,
          previewDigest:receipt.previewDigest,localDigest:recoveryReady ? 'absent' : localDigest,missing:recoveryReady} : null;
        const savedCreationDay = reviewCreationDay(selection.google.cache?.createTime);
        const creationDates = recoveryReady && selection.google.cache !== null && (savedCreationDay || selectedCreationDay)
          ? {saved:savedCreationDay,selected:selectedCreationDay} : null;
        response = {ok:true,index,total:result.total,preview:result.preview,
          legacy:{...legacy,...(recoveryReady ? {recoveryReady:true} : {}),...(creationDates ? {creationDates} : {}),previewStatus,preview:previousPreview}};
      } catch {
        if (reviewIsCurrent(current)) response = {ok:false,message:'Preview unavailable. Finish selecting in Google or try again.'};
        else if (review === current) clearReview(current);
      } finally { current.busy = false; }
      if (response && reviewIsCurrent(current)) acknowledge(response);
    };
    socket.on('google-photos-review-preview', (requestId,index,acknowledge) => previewReview(requestId,index,acknowledge));
    socket.on('google-photos-review-preview-match', (requestId,index,acknowledge) => previewReview(requestId,index,acknowledge,true));

    // Existing photos require an explicit comparison; new photos use the batch path.
    socket.on('google-photos-review-confirm-existing', async (requestId, index, missingConfirmed, acknowledge) => {
      if (typeof acknowledge !== 'function') return;
      const current = review, selected = current?.selection;
      const uncheckedFeedsAccepted = selected?.feedInventory === 'unconfigured' && withManualReferenceInventory == null
        && current?.overlaps?.get(index) === selected.id;
      if (!current || current.requestId !== requestId || !reviewIsCurrent(current) || current.busy
        || !current.sessionId || !selected || selected.index !== index
        || !(uncheckedFeedsAccepted || (selected.feedInventory === 'available' && typeof withManualReferenceInventory === 'function'))
        || (selected.google.cache === null && !hasReviewLegacy(selected)) || typeof missingConfirmed !== 'boolean' || selected.missing !== missingConfirmed
        || (missingConfirmed ? selected.google.media.status !== 'absent' || selected.localDigest !== 'absent'
          : selected.google.media.status !== 'nonempty' || typeof selected.localDigest !== 'string' || !/^[a-f0-9]{64}$/.test(selected.localDigest))) {
        if (current && !reviewIsCurrent(current)) clearReview(current);
        acknowledge({ok:false,message:'Review is unavailable or requires a new comparison.'}); return;
      }
      current.busy = true;
      current.selection = null;
      let attempted = false, saved = null, response = null;
      try {
        const result = await googlePhotos.getPickerReviewPreview(current.sessionId,index,{
          signal:current.controller.signal,
          observeSelected:(receipt,item,preview) => {
            if (!reviewIsCurrent(current) || !receipt || receipt.id !== selected.id || item?.id !== selected.id
              || receipt.providerDigest !== selected.providerDigest || receipt.previewDigest !== selected.previewDigest
              || !Buffer.isBuffer(preview) || !preview.length || preview.length > 2 * 1024 * 1024
              || createHash('sha256').update(JSON.stringify(item)).digest('hex') !== selected.providerDigest
              || createHash('sha256').update(preview).digest('hex') !== selected.previewDigest) {
              throw new Error('Review changed.');
            }
            let active = true, invoked = false, admitted;
            try {
              const publish = (inventory,reader) => {
                if (!active || invoked) throw new Error('Review admission unavailable.');
                invoked = true;
                const fresh = captureReviewSelection(selected.id,readPhotoCommentForReview,uncheckedFeedsAccepted ? null : (callback) => callback(inventory,reader),readGoogleForReview,readLocalGoogleIdsForReview);
                const expected = {id:selected.id,comment:selected.comment,google:selected.google,localConflict:selected.localConflict,
                  feedInventory:selected.feedInventory,memberships:selected.memberships};
                if (!isDeepStrictEqual(fresh,expected)) throw new Error('Review changed.');
                // A failed or interrupted write may still have published the JSON rename.
                attempted = true; current.retainSession = true;
                saved = googlePhotos.associateReviewedExistingMediaItem(item,current.sessionId,current.epoch,selected.google.cache,selected.localDigest,{allowUnconfigured:uncheckedFeedsAccepted});
                if (!saved || saved.id !== selected.id) throw new Error('Review publication unavailable.');
                return saved;
              };
              admitted = uncheckedFeedsAccepted ? publish(null,null) : withManualReferenceInventory(publish);
            } finally { active = false; }
            if (admitted && typeof admitted.then === 'function') {
              Promise.resolve(admitted).catch(() => {}); throw new Error('Review admission unavailable.');
            }
            if (!invoked || admitted !== saved) throw new Error('Review admission unavailable.');
          }
        });
        if (!saved || result?.index !== index || !Buffer.isBuffer(result.preview)
          || createHash('sha256').update(result.preview).digest('hex') !== selected.previewDigest) throw new Error('Review changed.');
        if (!reviewIsCurrent(current)) { if (review === current) clearReview(current); return; }
        response = {ok:true,localStatus:'existing',undoAvailable:true};
      } catch {
        if (reviewIsCurrent(current)) response = attempted
          ? {ok:false,uncertain:true,message:'Save could not be confirmed. Review again before retrying.'}
          : {ok:false,message:'Review changed or is unavailable. Compare again before saving.'};
        else if (review === current) clearReview(current);
      } finally { current.busy = false; }
      if (response && reviewIsCurrent(current)) acknowledge(response);
    });

    // Explicitly save only selected items with no observed legacy owners.
    // One provider listing and one cache rename serve the whole selection.
    socket.on('google-photos-review-confirm-new-batch', async (requestId, options, acknowledge) => {
      if (typeof options === 'function') { acknowledge = options; options = {}; }
      if (typeof acknowledge !== 'function') return;
      const current = review, unconfigured = withManualReferenceInventory == null;
      if (!current || current.requestId !== requestId || !reviewIsCurrent(current) || current.busy
        || !current.sessionId || current.retainSession || (!unconfigured && typeof withManualReferenceInventory !== 'function')
        || typeof readPhotoCommentKeysForReview !== 'function' || typeof readLocalGoogleIdsForReview !== 'function') {
        if (current && !reviewIsCurrent(current)) clearReview(current);
        acknowledge({ok:false,message:'Review is unavailable or has expired.'}); return;
      }
      // Unknown feed references are not the same as an empty inventory.
      if (unconfigured && options?.acknowledgeUnknownManualFeeds !== true) {
        acknowledge({ok:false,reason:'manual-feeds-unchecked'}); return;
      }
      current.busy = true;
      current.selection = null;
      let attempted = false, saved = null, overlaps = null, response = null;
      try {
        const result = await googlePhotos.withPickerReviewItems(current.sessionId,{
          signal:current.controller.signal,
          observeSelected:items => {
            if (!reviewIsCurrent(current) || saved || attempted) throw new Error('Review unavailable.');
            let active = true, invoked = false, admitted;
            try {
              const publish = inventory => {
                if (!active || invoked || (!unconfigured && (!inventory || inventory.status !== 'available' || inventory.complete !== true
                  || !Array.isArray(inventory.googleIds) || inventory.googleIds.some(id => typeof id !== 'string')))) {
                  throw new Error('Review inventory unavailable.');
                }
                invoked = true;
                const protectedIds = new Set([...(inventory?.googleIds ?? []),...readReviewProtectedIds()]);
                // A thrown error after this point may follow the atomic rename.
                const retained = current.retainSession;
                attempted = true; current.retainSession = true;
                saved = googlePhotos.appendReviewedNewMediaItems(items,current.sessionId,current.epoch,protectedIds);
                if (!saved || !Array.isArray(saved.rows) || !Array.isArray(saved.reviewIndexes)
                  || saved.reviewIndexes.some(index => !Number.isInteger(index) || index < 0 || index >= items.length
                    || typeof items[index]?.id !== 'string')
                  || new Set(saved.reviewIndexes).size !== saved.reviewIndexes.length
                  || !Number.isInteger(saved.nonPhotos) || saved.nonPhotos < 0
                  || saved.rows.length + saved.reviewIndexes.length + saved.nonPhotos !== items.length) throw new Error('Review publication unavailable.');
                // Bind private IDs to positions so a later provider reorder cannot change the item reviewed.
                overlaps = new Map(saved.reviewIndexes.map(index => [index,items[index].id]));
                if (!saved.rows.length) { attempted = false; current.retainSession = retained; }
                return saved;
              };
              admitted = unconfigured ? publish(null) : withManualReferenceInventory(publish);
            } finally { active = false; }
            if (admitted && typeof admitted.then === 'function') {
              Promise.resolve(admitted).catch(() => {}); throw new Error('Review admission unavailable.');
            }
            if (!invoked || admitted !== saved) throw new Error('Review admission unavailable.');
            return saved;
          }
        });
        if (!saved || result !== saved || !overlaps) throw new Error('Review publication unavailable.');
        let localStatus = 'not-started', feedStatus = 'not-needed';
        if (saved.rows.length) {
          try {
            Promise.resolve(googlePhotos.downloadSyncMediaItems(saved.rows,new Set(saved.rows.map(row => row.id)),{preserveExisting:true})).catch(() => {});
            localStatus = 'pending';
          } catch { localStatus = 'unavailable'; }
          feedStatus = announceReviewedGoogleFeed();
        }
        if (!reviewIsCurrent(current)) { if (review === current) clearReview(current); return; }
        current.overlaps = overlaps;
        response = {ok:true,addedCount:saved.rows.length,reviewIndexes:[...saved.reviewIndexes],nonPhotoCount:saved.nonPhotos,localStatus,feedStatus};
      } catch {
        if (reviewIsCurrent(current)) response = attempted
          ? {ok:false,uncertain:true,message:'Save could not be confirmed. Review again before retrying.'}
          : {ok:false,message:'Selection or local owners are unavailable. Try again.'};
        else if (review === current) clearReview(current);
      } finally { current.busy = false; }
      if (response && reviewIsCurrent(current)) acknowledge(response);
    });

    socket.on('google-photos-review-cancel', (requestId, acknowledge) => {
      if (review && review.requestId === requestId) clearReview(review);
      if (typeof acknowledge === 'function') acknowledge({ok:true});
    });

    socket.on('google-photos-recovery-start', async (requestId, acknowledge) => {
      if (typeof acknowledge !== 'function' || typeof requestId !== 'string'
        || !/^[0-9a-f-]{36}$/i.test(requestId)) return;
      // ponytail: use the reviewed path when feed references cannot be checked.
      if (typeof withManualReferenceInventory !== 'function') {
        acknowledge({ok:false,message:'The no-cleanup shortcut requires a manual-feed inventory. In Image Feeds, try “Choose photos with review”.'}); return;
      }
      try {
        const ownerEpoch = googlePhotos.getGoogleAuthorizationEpoch();
        const session = await googlePhotos.createPickerSessionUsingSavedAuthorization();
        if (ownerEpoch !== googlePhotos.getGoogleAuthorizationEpoch()) throw new Error('Google authorization changed');
        const pickerUrl = pickerAutocloseUrl(session);
        if (!socket.connected) {
          await googlePhotos.deletePickerSession(session.id).catch(() => {});
          return;
        }
        startPickerSessionPoller(session.id, { ownerEpoch, recoveryOnly: true, recoverySocket: socket, requestId });
        acknowledge({ ok: true, pickerUrl });
      } catch {
        acknowledge({ ok: false, message: 'Google Photos recovery selection could not start. Check Google Photos authorization in Lumina.' });
      }
    });
  });

  // A readiness check must not create or supersede a browser's one-use state.
  const resolveGoogleLogin = (state) => {
    const redirectUri = isGoogleRedirectUri(googleRedirectUri);
    let authUrl;
    try {
      authUrl = googlePhotos.getGoogleAuthUrl(redirectUri || '', state);
    } catch (err) {
      if (err?.code === 'GOOGLE_CREDENTIALS_UNCERTAIN') {
        return { status: 503, error: 'Google credentials may have been saved but are not active. Do not restart; inspect the server before retrying.' };
      }
      if (err?.code === 'GOOGLE_AUTH_BUSY') {
        return { status: 409, error: 'Google authorization is in progress or awaiting recovery. Wait for the request to finish, or inspect the server and retry saving the retained authorization before signing in.' };
      }
      return { status: 500, error: 'Google Photos authorization is unavailable.' };
    }
    if (typeof authUrl !== 'string') return { status: 500, error: 'Google Photos authorization URL is invalid.' };
    let authOrigin;
    try {
      authOrigin = new URL(authUrl, 'https://lumina.invalid').origin;
    } catch {
      return { status: 500, error: 'Google Photos authorization URL is invalid.' };
    }
    if (authOrigin === GOOGLE_AUTH_ORIGIN) {
      if (!redirectUri) return { status: 503, error: 'Google Photos OAuth callback URI is not configured.' };
      return { authUrl, redirectUri, provider: true };
    }
    if (!authUrl.startsWith('/api/auth/google/sandbox-callback?')) {
      return { status: 500, error: 'Google Photos authorization URL is invalid.' };
    }
    return { authUrl, redirectUri, provider: false };
  };

  // The cookie is host-only. Reject a different callback origin before Google
  // consent rather than letting the browser return without its state cookie.
  const wrongGoogleLoginOrigin = (req, result) => {
    if (!result.provider) return false;
    const callback = new URL(result.redirectUri);
    return req.method === 'HEAD'
      ? req.headers.host !== callback.host || (req.headers.origin && req.headers.origin !== callback.origin)
      : req.headers.origin !== callback.origin;
  };

  app.head('/api/auth/google/login', (req, res) => {
    const result = resolveGoogleLogin();
    if (result.status) { res.status(result.status).end(); return; }
    if (wrongGoogleLoginOrigin(req, result)) { res.status(421).end(); return; }
    const pending = pendingGoogleOAuthState;
    const active = pending && pending.expiresAt > now()
      && pending.epoch === googlePhotos.getGoogleAuthorizationEpoch();
    res.status(active ? 409 : 204).end();
  });

  // A GET can be navigated to without an Origin; only the same-origin POST starts a sign-in.
  app.get('/api/auth/google/login', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    res.type('html').send('<!doctype html><html><head><title>Google Photos authorization</title></head><body><h1>Google Photos authorization</h1><p>Continue only if you intended to connect Google Photos. A new sign-in replaces any earlier pending sign-in. A photo selection already open may finish until authorization changes.</p><form method="post" action="/api/auth/google/login"><button type="submit">Continue to Google</button></form></body></html>');
  });

  app.post('/api/auth/google/login', (req, res) => {
    const state = randomBytes(32).toString('hex');
    const result = resolveGoogleLogin(state);
    if (result.error) {
      res.status(result.status).send(result.error);
      return;
    }
    if (wrongGoogleLoginOrigin(req, result)) {
      res.status(421).send('Open Lumina at the configured Google callback origin and retry sign-in. The scheme, host and port must match.');
      return;
    }
    if (result.provider) {
      // A successfully admitted newer sign-in supersedes every earlier attempt.
      pendingGoogleOAuthState = {
        state, expiresAt: now() + GOOGLE_STATE_TTL_SECONDS * 1000,
        epoch: googlePhotos.getGoogleAuthorizationEpoch(), intent: ++googleLoginIntent
      };
      res.setHeader('Set-Cookie', googleStateCookie(state, result.redirectUri, GOOGLE_STATE_TTL_SECONDS));
    }
    res.redirect(result.authUrl);
  });

  // Express otherwise routes HEAD through GET and would consume an OAuth callback.
  app.head('/api/auth/google/callback', (_req, res) => {
    res.setHeader('Allow', 'GET');
    res.status(405).end();
  });

  app.get('/api/auth/google/callback', createGoogleAuthRoute(
    'Google Photos Auth Callback error',
    'Google Photos Link Failed',
    async (req, res) => {
      const redirectUri = isGoogleRedirectUri(googleRedirectUri);
      const cookieState = readGoogleStateCookie(req);

      if (!redirectUri) {
        res.status(503).send('Google Photos OAuth callback URI is not configured.');
        return;
      }

      const state = req.query.state;
      const stateMatchesBrowser = isMatchingGoogleState(state, cookieState);
      const pending = stateMatchesBrowser && pendingGoogleOAuthState
        && isMatchingGoogleState(state, pendingGoogleOAuthState.state) ? pendingGoogleOAuthState : null;
      if (pending) pendingGoogleOAuthState = null;
      if (!pending || pending.expiresAt <= now() || pending.epoch !== googlePhotos.getGoogleAuthorizationEpoch()) {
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

      let grant;
      try {
        grant = await googlePhotos.exchangeGoogleCode(code, redirectUri);
      } catch (error) {
        if (error?.code === 'GOOGLE_GRANT_INCOMPLETE') {
          res.status(409).type('html').send('<p>Google did not return a usable complete authorization. No new authorization was saved. This callback did not change any previously saved Google refresh token; client credentials changed earlier are not undone.</p><p>Return to Lumina and try the saved authorization if it still works, or try Google consent again. Google may issue a refresh token only on first authorization, so retrying may not resolve this. An earlier selection may need to be restarted. This does not verify the Google account.</p>');
          return;
        }
        if (error?.code !== 'GOOGLE_TOKEN_SAVE_UNCONFIRMED') throw error;
        res.status(503).type('html').send('<p>Google authorization was received, but saving it was not confirmed. Do not restart Lumina. Inspect the server and resolve any unsafe settings-file links before retrying.</p><form method="post" action="/api/auth/google/retry-token-save"><button type="submit">Retry saving retained authorization</button></form>');
        return;
      }

      if (pending.intent !== googleLoginIntent) {
        res.status(409).send('Google sign-in was superseded. Begin again if needed.');
        return;
      }
      const authorized = typeof grant?.accessToken === 'string' && !!grant.accessToken && !grant.accessToken.startsWith('MOCK_')
        && typeof grant?.refreshToken === 'string' && !!grant.refreshToken && !grant.refreshToken.startsWith('MOCK_');
      if (!authorized) { sendReviewedImportGuidance(res,{setupRequired:true}); return; }
      // ponytail: authorization does not implicitly start the legacy import.
      sendReviewedImportGuidance(res,{authorized:true});
    }
  ));

  app.post('/api/auth/google/retry-token-save', (_req, res) => {
    try {
      googlePhotos.retryGoogleRefreshTokenSave();
      res.status(200).send('Google authorization saved. Return to Lumina to continue.');
    } catch {
      res.status(503).send('Google authorization save remains unconfirmed. Do not restart; inspect the server before retrying.');
    }
  });

  // ponytail: missing credentials never create a mock session or touch the real cache.
  app.get('/api/auth/google/sandbox-callback', (_req, res) => sendReviewedImportGuidance(res,{setupRequired:true}));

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
  const inspectCommentPhoto = url => inspectPhotoCommentSource({collections, googlePhotos}, url);
  /** @param {string} status */
  const commentPhotoFailure = status => status === 'unavailable'
    ? createRouteFailure(503, 'Google photo source is unavailable or ambiguous. Check saved sources before editing the note.')
    : status === 'missing' ? createRouteFailure(404, 'Photo URL not found.') : null;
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
    return res.json(readPhotoCuration(url, req.query.recovery === 'true', req.query.allowGoogle === 'true'));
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
    const observed = inspectCommentPhoto(url), failure = commentPhotoFailure(observed.status);
    if (failure) return sendError(res, failure.status, failure.error);
    if (typeof readPhotoComment !== 'function') return sendError(res, 503, 'Comment reader unavailable.');
    return res.json(await readPhotoComment(observed.photo));
  })));
  // ponytail: old pages retain their draft but cannot submit an unguarded edit.
  app.patch('/api/admin/photo-comment', privateCommentRoute((_req, res) =>
    sendError(res,409,'Comment saving changed. Copy your draft, reload Lumina, then review it before saving.')));
  // PUT is a distinct capability: older backends do not silently ignore the guard.
  app.put('/api/admin/photo-comment', privateCommentRoute(createEffectSubmissionRoute({
    decode: req => {
      if (!req.body || !Object.hasOwn(req.body, 'expected') || !Object.hasOwn(req.body, 'generation')) {
        return createRouteDecodeFailure(428, 'Reload the comment before saving; a current observation is required.');
      }
      const command = decodePhotoCommentCommand(req.body);
      return command && typeof req.body.generation === 'string' && /^[a-f0-9]{64}$/.test(req.body.generation)
        ? {...command, payload:{...command.payload,generation:req.body.generation}} : null;
    },
    effectType: 'save-photo-comment',
    status: 200,
    guards: [({ command }) => commentPhotoFailure(inspectCommentPhoto(command.payload.url).status)],
    isSubmitted: submission => typeof submission?.comment === 'string' && typeof submission?.generation === 'string'
      && /^[a-f0-9]{64}$/.test(submission.generation),
    missingSubmissionMessage: 'Guarded comment writer unavailable.',
    validateSubmission: submission => submission.conflict
      ? createRouteFailure(409, 'Saved state changed since review. Review the latest comment.', { latest: { key: submission.key, comment: submission.comment, precondition: submission.precondition, generation: submission.generation } }) : null,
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
      ({ req, decoded }) => {
        if (!Object.hasOwn(req.body || {}, 'expectedSelection')) return null;
        const expected = req.body.expectedSelection;
        if (!isObject(expected) || typeof expected.revision !== 'string' || !expected.revision
          || !['primary', 'secondary'].includes(expected.side)
          || decoded.commands.length !== 1
          || !['set-photo-crop', 'rate-photo', 'set-photo-loved', 'set-photo-prevent-pairing'].includes(decoded.commands[0].type)) {
          return createRouteFailure(400, 'A current photo and slideshow revision are required.',
            { code: 'PHOTO_SELECTION_UNAVAILABLE' });
        }
        const selected = expected.side === 'primary' ? state.activePhoto : state.activeSecondPhoto;
        if (state.slideshowRevision !== expected.revision || selected?.url !== decoded.responsePhoto.url
          || (expected.side === 'secondary' && state.currentFrame?.layout !== 'split')) {
          return createRouteFailure(409, 'The selected photo changed; this attempt was not applied.',
            { code: 'PHOTO_SELECTION_CHANGED' });
        }
        return null;
      },
      ({ decoded }) => ensureKnownPhoto(decoded.responsePhoto.url)
    ],
    synchronousSingle: ({ req }) => Object.hasOwn(req.body || {}, 'expectedSelection'),
    present: ({ decoded }) => ({
      photo: publicPhoto(decoded.responsePhoto)
    })
  }));

  const createAdvanceRoute = ({ path, decode, notFoundMessage, notFoundStatus }) => createCommandRoute({
    decode,
    // Guard only automatic timer advances; explicit next/previous remains unconditioned.
    guards: path === '/api/photos/next-smart' ? [({ req }) => {
      const { expectedRevision, socketId } = req.body ?? {};
      if (typeof expectedRevision !== 'string' || !expectedRevision || typeof socketId !== 'string' || !socketId) {
        return createRouteFailure(400, 'Expected slideshow revision.');
      }
      const socket = io.sockets?.sockets?.get(socketId);
      if (!socket?.connected) return createRouteFailure(409, 'Slideshow session or selection changed.');
      if (state.slideshowRevision !== expectedRevision) {
        // A failed broadcast can reach some clients before throwing; resync only this timer.
        if (statePublisher) statePublisher.send(socket);
        else socket.emit('state-sync', publicSnapshot(state));
        return createRouteFailure(409, 'Slideshow session or selection changed.');
      }
      // Consume before dispatch, including no-ops; publish the replacement so the timer can rearm.
      state.slideshowRevision = randomUUID();
      try {
        broadcast();
      } catch (error) {
        // Dispatch has not run: keep the last known revision usable on retry.
        state.slideshowRevision = expectedRevision;
        throw error;
      }
      return null;
    }] : [],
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
      allowNoop: true,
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
