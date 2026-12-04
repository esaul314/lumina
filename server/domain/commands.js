// @ts-check

/**
 * @typedef {import('./types').Command} Command
 * @typedef {import('./types').CommandDecoder} CommandDecoder
 * @typedef {{type: 'set-screensaver-active', payload: {active: unknown}}} ScreensaverActiveCommand
 * @typedef {{type: 'select-categories', payload: {categories: unknown}}} CategorySelectionCommand
 */

// Decoders project unknown transport values to Command | null, not exceptions
// to Result values. Native access/coercion failures still propagate. Scalar
// state patches and excluded-keyword entries intentionally remain unvalidated.

const { isUnratedPlaybackWeight } = require('../utils/photoPolicy.js');
const { normalizePhotoComment } = require('./photoComments.js');
const { curry } = require('../utils/fn.js');
const {
  normalizeManualLocation,
  normalizeVisionConfigPatch,
  withoutVisionModels,
  pickStatePatchFields,
  STATE_PATCH_FIELDS
} = require('./statePatch.js');
const {
  normalizeKeywordEntries,
  normalizeKeywordTerms
} = require('../utils/keywordSpecs.js');
const {
  validatePercent,
  validatePhotoCropPercent,
  validateRating
} = require('../utils/validation.js');
const { normalizePoolPolicy } = require('./poolRetention.js');

/**
 * Trim primitive strings; return an empty string for every other input.
 * Native trim lookup and invocation may return any value or throw.
 * @param {unknown} value
 * @returns {unknown}
 */
function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Recognize non-null, non-array objects; prototypes and accessor behavior are
 * intentionally unrestricted. Values remain unknown until their callers check them.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const createCommand = curry((type, payload) => ({
  type,
  payload
}));

/**
 * Return the original primitive string when its trim call is truthy, or null.
 * Native method lookup, invocation, and failures are intentionally preserved.
 * @param {unknown} value
 * @returns {string | null}
 */
const readRequiredString = (value) => (
  typeof value === 'string' && value.trim()
    ? value
    : null
);

const mergeDecodedFields = (parts) => parts.reduce((merged, part) => (
  merged && part
    ? { ...merged, ...part }
    : null
), {});

const createRequiredValueCommandDecoder = curry((type, readRequiredValue, buildPayload, input) => {
  const requiredValue = readRequiredValue(input);
  if (requiredValue === null) {
    return null;
  }

  const payload = buildPayload(requiredValue, input);
  return payload ? createCommand(type, payload) : null;
});

const decodeOptionalField = curry((field, validator, payload) => {
  if (payload?.[field] === undefined) {
    return {};
  }

  const normalized = validator(payload[field]);
  return normalized === null ? null : { [field]: normalized };
});

const readPhotoUrl = (payload) => readRequiredString(payload?.url);
const createPhotoCommandDecoder = curry((type, buildPayload, payload) => (
  createRequiredValueCommandDecoder(type, readPhotoUrl, buildPayload, payload)
));
const readPoolName = (payload) => readRequiredString(trimString(payload?.name ?? payload?.category));
const createPoolCommandDecoder = curry((type, buildPayload, payload) => (
  createRequiredValueCommandDecoder(type, readPoolName, buildPayload, payload)
));
const readActivePhotoUrl = (payload) => readRequiredString(
  typeof payload === 'string'
    ? payload
    : payload?.url
);
const createSocketCommandSpec = (event, decode, extra = {}) => ({ event, decode, ...extra });
const createRestCommandRouteSpec = (path, decode, extra = {}) => ({ path, decode, ...extra });
const createRestEffectRouteSpec = (path, effectType, decode, extra = {}) => ({
  path,
  effectType,
  decode,
  ...extra
});
const createOptionalCommandRouteSpec = (key, extra = {}) => ({ key, ...extra });
const createEnvSecretTransportSpec = ({
  secretName,
  envKey,
  runtimeFlag
}) => {
  const decode = createEnvSecretCommandDecoder(envKey, runtimeFlag);

  return {
    secretName,
    envKey,
    runtimeFlag,
    decode,
    socketEvent: `save-${secretName}`,
    successEvent: `${secretName}-saved`,
    restPath: `/api/admin/secrets/${secretName}`
  };
};
const createAsyncJobTransportSpec = ({
  socketEvent,
  routePath,
  commandType,
  effectType,
  invalidLabel,
  unavailableLabel,
  unavailableEvent,
  unavailablePayload,
  logMessage
}) => {
  const decode = (payload) => decodeScopedJobCommand(payload, commandType);

  return {
    socketEvent,
    routePath,
    decode,
    effectType,
    logMessage,
    unavailableEvent,
    unavailablePayload,
    invalidMessage: `Invalid ${invalidLabel} payload.`,
    unavailableMessage: `${unavailableLabel} dispatcher unavailable.`,
    missingSubmissionMessage: `${unavailableLabel} job service unavailable.`
  };
};
/**
 * Capture supported navigation inputs once. Socket decoding stays smart; REST
 * stays sequential. The public fields and fresh fallback array remain mutable,
 * but editing them does not rebind the decoders' captured direction. This is a
 * caller contract, not validation: raw invalid directions still decode to null.
 * @param {{direction: 'next' | 'prev', socketEvent: string, routePath: string, notFoundMessage: string}} spec
 */
const createAdvancePhotoTransportSpec = ({
  direction,
  socketEvent,
  routePath,
  notFoundMessage
}) => ({
  direction,
  socketEvent,
  routePath,
  notFoundMessage,
  fallbackArgs: [direction],
  decodeSocket: () => decodeAdvancePhotoCommand(direction),
  decodeRest: () => decodeAdvancePhotoCommand(direction, 'sequence')
});

/**
 * Decode native property reads from an unknown HTTP query/body. Both properties
 * are read in order, and an array's own join method can return any value.
 * Truthy results are passed through; access and join failures propagate.
 * @param {unknown} query
 * @returns {CategorySelectionCommand | null}
 */
function decodeCategorySelectionFromHttp(query) {
  const { category, categories: rawCategories } = /** @type {{category?: unknown, categories?: unknown}} */ (query || {});
  const categories = typeof category === 'string'
    ? category
    : (typeof rawCategories === 'string'
      ? rawCategories
      : (Array.isArray(rawCategories) ? /** @type {unknown} */ (rawCategories.join(',')) : ''));

  if (!categories) {
    return null;
  }

  return {
    type: 'select-categories',
    payload: {
      categories
    }
  };
}

/** @param {unknown} category @returns {Command | null} */
function decodeCategorySelectionFromSocket(category) {
  if (typeof category !== 'string' || !category.trim()) {
    return null;
  }

  return createCommand('select-categories', {
    categories: category
  });
}

/** @type {(input: unknown) => Extract<Command, {type: 'rate-photo'}> | null} */
const decodePhotoRatingCommand = createPhotoCommandDecoder('rate-photo', (url, payload) => {
  // Explicit null resets a human score; missing/invalid still fails validation.
  const rawRating = payload.rating;
  if (rawRating === null) return { url, rating: null };
  const rating = validateRating(rawRating);
  return rating === null ? null : { url, rating };
});

/** @type {CommandDecoder} */
const decodePhotoCropCommand = createPhotoCommandDecoder('set-photo-crop', (url, payload) => {
  const fields = mergeDecodedFields([
    decodeOptionalField('cropPercent', validatePhotoCropPercent, payload),
    decodeOptionalField('cropPositionY', validatePercent, payload)
  ]);

  return fields ? { url, ...fields } : null;
});

/** @type {CommandDecoder} */
const decodePhotoPreventPairingCommand = createPhotoCommandDecoder(
  'set-photo-prevent-pairing',
  (url, payload) => ({
    url,
    preventPairing: Boolean(payload.preventPairing),
    preserveActive: Boolean(payload.preserveActive)
  })
);

/** @type {CommandDecoder} */
const decodePhotoLovedCommand = createPhotoCommandDecoder(
  'set-photo-loved',
  (url, payload) => ({
    url,
    loved: Boolean(payload.loved)
  })
);

/** @type {(input: unknown) => Extract<Command, {type: 'mark-photo-broken'}> | null} */
const decodeBrokenPhotoCommand = createPhotoCommandDecoder(
  'mark-photo-broken',
  (url) => ({ url })
);

/** @param {unknown} keywords @returns {Command | null} */
function decodeExcludedKeywordsCommand(keywords) {
  if (!Array.isArray(keywords)) {
    return null;
  }

  return {
    type: 'update-excluded-keywords',
    payload: {
      keywords
    }
  };
}

/** @param {unknown} payload @returns {Command | null} */
function decodeActivePhotoCommand(payload) {
  return createRequiredValueCommandDecoder(
    'set-active-photo',
    readActivePhotoUrl,
    (activeUrl, input) => ({
      url: activeUrl,
      ...(input && typeof input === 'object' ? { photo: input } : {})
    }),
    payload
  );
}

/** @param {unknown} direction @param {unknown} [strategy='smart'] @returns {Command | null} */
function decodeAdvancePhotoCommand(direction, strategy = 'smart') {
  if (direction !== 'next' && direction !== 'prev') {
    return null;
  }

  return {
    type: 'advance-photo',
    payload: {
      direction,
      strategy: strategy === 'sequence' ? 'sequence' : 'smart'
    }
  };
}

/** @param {unknown} payload @returns {Command | null} */
function decodeStatePatchCommand(payload) {
  if (!isPlainObject(payload)) {
    return null;
  }

  const patch = pickStatePatchFields(payload);
  if (Object.prototype.hasOwnProperty.call(payload, 'unratedPlaybackWeight')) {
    if (!isUnratedPlaybackWeight(payload.unratedPlaybackWeight)) return null;
    patch.unratedPlaybackWeight = payload.unratedPlaybackWeight;
  }

  if (Array.isArray(payload.excludedKeywords)) {
    patch.excludedKeywords = payload.excludedKeywords;
  }

  if (isPlainObject(payload.visionConfig)) {
    patch.visionConfig = normalizeVisionConfigPatch(payload.visionConfig);
  }

  if (payload.autoLocation !== undefined) {
    patch.autoLocation = Boolean(payload.autoLocation);
  }

  if (isPlainObject(payload.manualLocation)) {
    patch.manualLocation = normalizeManualLocation(payload.manualLocation);
  }

  if (isPlainObject(payload.widgets)) {
    patch.widgets = { ...payload.widgets };
  }

  return {
    type: 'patch-state',
    payload: patch
  };
}

/** @param {unknown} payload @returns {Command | null} */
function decodeUnguardedStatePatchCommand(payload) {
  const command = decodeStatePatchCommand(payload);
  if (command?.type === 'patch-state' && command.payload?.visionConfig) {
    command.payload.visionConfig = withoutVisionModels(command.payload.visionConfig);
  }
  return command;
}

const createStatePatchCommandDecoder = (buildPatch) => (payload) => {
  const patch = buildPatch(payload);
  return patch ? decodeUnguardedStatePatchCommand(patch) : null;
};

const createSocketStatePatchSpec = curry((event, buildPatch) => ({
  event,
  decode: createStatePatchCommandDecoder(buildPatch)
}));

/**
 * A completed patch has one own boolean property, but its key may be a symbol
 * or be produced by native property-key coercion. Arbitrary lookups can miss.
 * Empty calls keep waiting; arguments after the value are ignored. Coercion
 * may invoke user code and throw.
 * @typedef {Partial<Record<PropertyKey, boolean>>} BooleanFieldPatch
 * @typedef {{ (): BooleanPatchValue, (value: unknown, ...ignored: unknown[]): BooleanFieldPatch }} BooleanPatchValue
 * @typedef {{ (): BooleanPatchBuilder, (field: unknown): BooleanPatchValue, (field: unknown, value: unknown, ...ignored: unknown[]): BooleanFieldPatch }} BooleanPatchBuilder
 */
/** @type {BooleanPatchBuilder} */
const buildBooleanFieldPatch = curry((field, value) => ({
  [field]: Boolean(value)
}));

const buildEnumFieldPatch = curry((field, allowedValues, value) => (
  allowedValues.includes(value)
    ? { [field]: value }
    : null
));

const buildFiniteNumberFieldPatch = curry((field, value) => (
  Number.isFinite(value)
    ? { [field]: value }
    : null
));

const buildPercentFieldPatch = curry((field, value) => {
  const normalized = validatePercent(value);
  return normalized === null ? null : { [field]: normalized };
});

const buildTrimmedStringFieldPatch = curry((field, value) => {
  const normalized = trimString(value);
  return normalized ? { [field]: normalized } : null;
});

const buildObjectFieldPatch = curry((field, value) => (
  isPlainObject(value)
    ? { [field]: value }
    : null
));

const createEnvSecretCommandDecoder = curry((envKey, runtimeFlag, payload) => {
  const rawValue = payload?.token ?? payload?.value;
  if (typeof rawValue !== 'string') {
    return null;
  }

  return {
    type: 'save-env-secret',
    payload: {
      envKey,
      runtimeFlag,
      value: trimString(rawValue)
    }
  };
});

/**
 * Project a native optional-property lookup into a widget patch, or null for a
 * falsy trimmed name. The computed key uses native coercion and the visible
 * value is retained verbatim; either lookup or key conversion may throw.
 * Assertions describe property access, not validation of the input.
 * @param {unknown} payload
 * @returns {{widgets: Partial<Record<PropertyKey, unknown>>} | null}
 */
function buildWidgetPatch(payload) {
  const widgetName = trimString(/** @type {{widgetName?: unknown} | null | undefined} */ (payload)?.widgetName);
  if (!widgetName) {
    return null;
  }

  return {
    widgets: {
      // TypeScript cannot express ToPropertyKey on an unknown trim result.
      [/** @type {any} */ (widgetName)]: /** @type {{visible?: unknown} | null | undefined} */ (payload)?.visible
    }
  };
}

/**
 * Project a boolean first read into a command containing the unvalidated second
 * read. Property assertions describe native lookup, not input validation:
 * callable, inherited and boxed primitive properties retain their behavior.
 * @param {unknown} payload
 * @returns {ScreensaverActiveCommand | null}
 */
function decodeScreensaverActiveCommand(payload) {
  if (!payload || typeof /** @type {{active: unknown}} */ (payload).active !== 'boolean') {
    return null;
  }

  return createCommand('set-screensaver-active', {
    active: /** @type {{active: unknown}} */ (payload).active
  });
}

const decodeScreensaverActiveFromSocket = (active) => decodeScreensaverActiveCommand({ active });

const SOCKET_STATE_PATCH_SPECS = [
  createSocketStatePatchSpec('toggle-widget', buildWidgetPatch),
  createSocketStatePatchSpec('toggle-align-time', buildBooleanFieldPatch('alignTimeOfDay')),
  createSocketStatePatchSpec('toggle-align-weather', buildBooleanFieldPatch('alignWeather')),
  createSocketStatePatchSpec('toggle-allow-openai-fallback', buildBooleanFieldPatch('allowOpenAiFallback')),
  createSocketStatePatchSpec('change-scale-mode', buildEnumFieldPatch('scaleMode', ['cover', 'contain'])),
  createSocketStatePatchSpec('toggle-split-portrait', buildBooleanFieldPatch('splitPortrait')),
  createSocketStatePatchSpec('change-split-crop', buildPercentFieldPatch('splitCropPercent')),
  createSocketStatePatchSpec('update-vision-config', buildObjectFieldPatch('visionConfig')),
  createSocketStatePatchSpec('change-unrated-playback-weight', (/** @type {unknown} */ value) => ({ unratedPlaybackWeight: value })),
  createSocketStatePatchSpec('change-night-percentage', buildPercentFieldPatch('nightPercentage')),
  createSocketStatePatchSpec('change-interval', buildFiniteNumberFieldPatch('slideshowInterval')),
  createSocketStatePatchSpec('change-theme', buildTrimmedStringFieldPatch('theme')),
  createSocketStatePatchSpec('toggle-auto-location', buildBooleanFieldPatch('autoLocation')),
  createSocketStatePatchSpec('update-manual-location', buildObjectFieldPatch('manualLocation'))
];

/** @type {CommandDecoder} */
const decodeAddPoolCommand = createPoolCommandDecoder('add-pool', (name, payload) => {
  const keywords = normalizeKeywordTerms(payload?.keywords ?? payload?.keyword, { splitString: true });
  return keywords.length === 0 ? null : { name, keywords };
});

/** @param {unknown} payload @returns {Command | null} */
function decodeDeletePoolCommand(payload) {
  const input = typeof payload === 'string' ? { name: payload } : payload;

  return createPoolCommandDecoder('delete-pool', (name) => ({ name }), input);
}

/** @type {CommandDecoder} */
const decodePoolKeywordsCommand = createPoolCommandDecoder('set-pool-keywords', (name, payload) => {
  const keywords = normalizeKeywordEntries(payload?.keywords, { splitTopLevelString: true });
  return keywords.length === 0 ? null : { name, keywords };
});

/** @type {CommandDecoder} */
const decodePoolFeedConfigCommand = createPoolCommandDecoder('merge-pool-feed-config', (name, payload) => {
  const source = trimString(payload?.source);
  const config = payload?.config;

  if (!source || !isPlainObject(config)) {
    return null;
  }

  return {
    name,
    source,
    config
  };
});

/** @type {CommandDecoder} */
const decodePoolPolicyCommand = createPoolCommandDecoder('set-pool-policy', (name, payload) => (
  isPlainObject(payload?.policy)
    ? { name, policy: normalizePoolPolicy(payload.policy) }
    : null
));

function decodeScopedJobCommand(payload, type) {
  if (payload === undefined || payload === null) {
    return createCommand(type, {});
  }

  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const categories = Array.isArray(payload.categories)
    ? payload.categories.map(trimString).filter(Boolean)
    : [trimString(payload.categories)].filter(Boolean);

  if (payload.categories !== undefined && categories.length === 0) {
    return null;
  }

  return createCommand(type, categories.length > 0 ? { categories } : {});
}

/** @param {unknown} name @returns {Command | null} */
function decodePoolScopedRecrawlCommand(name) {
  const category = trimString(name);
  return category
    ? decodeScopedJobCommand({ categories: [category] }, 'trigger-recrawl')
    : null;
}

/** @type {CommandDecoder} */
const decodePhotoMetadataCommand = createPhotoCommandDecoder('report-photo-metadata', (url, payload) => {
  if (payload.orientation !== 'portrait' && payload.orientation !== 'landscape') {
    return null;
  }

  return {
    url,
    orientation: payload.orientation,
    ...(payload.width !== undefined ? { width: Number(payload.width) } : {}),
    ...(payload.height !== undefined ? { height: Number(payload.height) } : {})
  };
});

const createPatchRouteSpec = ({
  routeKey,
  routeActive = () => true,
  decodeRoute,
  routeError,
  responsePatch = () => ({})
}) => createOptionalCommandRouteSpec(routeKey, {
  active: routeActive,
  decode: decodeRoute,
  error: routeError,
  responsePatch: ({ command }) => responsePatch(command)
});
const createPatchSocketSpec = ({
  socketEvent,
  decodeSocket,
  fallbackKey,
  logMessage
}) => createSocketCommandSpec(socketEvent, decodeSocket, {
  fallbackKey,
  ...(logMessage ? { logMessage } : {})
});
const createPatchTransportSpec = ({
  route = null,
  createRoutes = null,
  socket = null
} = {}) => ({
  createRouteSpecs: (context = {}) => {
    const routes = route
      ? [route]
      : (typeof createRoutes === 'function' ? createRoutes(context) : []);
    return routes.map(createPatchRouteSpec);
  },
  socketSpec: socket ? createPatchSocketSpec(socket) : null
});
const buildPatchRouteSpecs = (transportSpecs, context = {}) => (
  transportSpecs.flatMap(({ createRouteSpecs }) => createRouteSpecs(context))
);
const buildPatchSocketSpecs = (transportSpecs) => (
  transportSpecs.flatMap(({ socketSpec }) => (socketSpec ? [socketSpec] : []))
);

const PHOTO_TRANSPORT_SPECS = [
  createPatchTransportSpec({
    route: {
      routeKey: 'rating',
      routeActive: ({ body }) => body?.rating !== undefined,
      decodeRoute: ({ url, body }) => decodePhotoRatingCommand({ url, rating: body?.rating }),
      routeError: 'Invalid parameter: "rating" must be null (unrated) or an integer between 1 and 10.',
      responsePatch: (command) => ({
        rating: command.payload.rating
      })
    },
    socket: {
      socketEvent: 'rate-photo',
      decodeSocket: decodePhotoRatingCommand,
      fallbackKey: 'photoRating'
    }
  }),
  createPatchTransportSpec({
    route: {
      routeKey: 'broken',
      routeActive: ({ body }) => body?.isBroken === true,
      decodeRoute: ({ url }) => decodeBrokenPhotoCommand({ url }),
      routeError: 'Invalid parameter: "url" must be a non-empty string.',
      responsePatch: () => ({
        isBroken: true,
        rating: 1
      })
    },
    socket: {
      socketEvent: 'mark-photo-broken',
      decodeSocket: decodeBrokenPhotoCommand,
      fallbackKey: 'brokenPhoto',
      logMessage: () => '[SOCKET EVENT] mark-photo-broken received'
    }
  }),
  createPatchTransportSpec({
    route: {
      routeKey: 'crop',
      routeActive: ({ body }) => body?.cropPercent !== undefined || body?.cropPositionY !== undefined,
      decodeRoute: ({ url, body }) => decodePhotoCropCommand({
        url,
        cropPercent: body?.cropPercent,
        cropPositionY: body?.cropPositionY
      }),
      routeError: 'Invalid parameter: "cropPercent" must be an integer between 0 and 200, and "cropPositionY" must be an integer between 0 and 100.',
      responsePatch: (command) => ({
        ...(command.payload.cropPercent !== undefined ? { cropPercent: command.payload.cropPercent } : {}),
        ...(command.payload.cropPositionY !== undefined ? { cropPositionY: command.payload.cropPositionY } : {})
      })
    },
    socket: {
      socketEvent: 'set-photo-crop',
      decodeSocket: decodePhotoCropCommand,
      fallbackKey: 'photoCrop'
    }
  }),
  createPatchTransportSpec({
    route: {
      routeKey: 'prevent-pairing',
      routeActive: ({ body }) => body?.preventPairing !== undefined,
      decodeRoute: ({ url, body }) => decodePhotoPreventPairingCommand({
        url,
        preventPairing: body?.preventPairing,
        preserveActive: body?.preserveActive
      }),
      routeError: 'Invalid parameter: "preventPairing" must be a boolean-compatible value.',
      responsePatch: (command) => ({
        preventPairing: command.payload.preventPairing
      })
    },
    socket: {
      socketEvent: 'set-photo-prevent-pairing',
      decodeSocket: decodePhotoPreventPairingCommand,
      fallbackKey: 'photoPreventPairing'
    }
  }),
  createPatchTransportSpec({
    route: {
      routeKey: 'loved',
      routeActive: ({ body }) => body?.loved !== undefined,
      decodeRoute: ({ url, body }) => decodePhotoLovedCommand({
        url,
        loved: body?.loved
      }),
      routeError: 'Invalid parameter: "loved" must be a boolean-compatible value.',
      responsePatch: (command) => ({
        loved: command.payload.loved
      })
    }
  }),
  createPatchTransportSpec({
    socket: {
      socketEvent: 'report-photo-metadata',
      decodeSocket: decodePhotoMetadataCommand,
      fallbackKey: 'photoMetadata'
    }
  })
];

const PHOTO_PATCH_COMMAND_ROUTE_SPECS = buildPatchRouteSpecs(PHOTO_TRANSPORT_SPECS);
const PHOTO_SOCKET_COMMAND_SPECS = buildPatchSocketSpecs(PHOTO_TRANSPORT_SPECS);

const POOL_PATCH_TRANSPORT_SPECS = [
  createPatchTransportSpec({
    route: {
      routeKey: 'keywords',
      routeActive: ({ body }) => body?.keywords !== undefined,
      decodeRoute: ({ name, body }) => decodePoolKeywordsCommand({ name, keywords: body?.keywords }),
      routeError: 'Invalid parameter: "keywords" must be an array of strings or time-based keyword objects.'
    },
    socket: {
      socketEvent: 'update-keywords',
      decodeSocket: decodePoolKeywordsCommand,
      fallbackKey: 'poolKeywords'
    }
  }),
  createPatchTransportSpec({
    route: {
      routeKey: 'policy',
      routeActive: ({ body }) => body?.policy !== undefined,
      decodeRoute: ({ name, body }) => decodePoolPolicyCommand({ name, policy: body?.policy }),
      routeError: 'Invalid parameter: "policy" must be an object.'
    },
    socket: {
      socketEvent: 'update-pool-policy',
      decodeSocket: decodePoolPolicyCommand,
      fallbackKey: 'poolPolicy'
    }
  }),
  createPatchTransportSpec({
    createRoutes: ({ feedConfigs } = {}) => Object.entries(feedConfigs || {}).map(([source, config]) => ({
        routeKey: `feed-config:${source}`,
        decodeRoute: ({ name }) => decodePoolFeedConfigCommand({ name, source, config }),
        routeError: `Invalid feed config payload for source "${source}".`
      })),
    socket: {
      socketEvent: 'update-feed-config',
      decodeSocket: decodePoolFeedConfigCommand,
      fallbackKey: 'poolFeedConfig'
    }
  })
];

const createPoolPatchCommandRouteSpecs = (context = {}) => buildPatchRouteSpecs(POOL_PATCH_TRANSPORT_SPECS, context);
const POOL_PATCH_SOCKET_COMMAND_SPECS = buildPatchSocketSpecs(POOL_PATCH_TRANSPORT_SPECS);

const ENV_SECRET_TRANSPORT_SPECS = [
  createEnvSecretTransportSpec({
    secretName: 'useapi-token',
    envKey: 'USEAPI_TOKEN',
    runtimeFlag: 'hasUseApiToken'
  }),
  createEnvSecretTransportSpec({
    secretName: 'tumblr-api-key',
    envKey: 'TUMBLR_API_KEY',
    runtimeFlag: 'hasTumblrApiKey'
  })
];

const [
  USE_API_TOKEN_SECRET_SPEC,
  TUMBLR_API_KEY_SECRET_SPEC
] = ENV_SECRET_TRANSPORT_SPECS;

/** @type {CommandDecoder} */
const decodeUseApiTokenCommand = USE_API_TOKEN_SECRET_SPEC.decode;
/** @type {CommandDecoder} */
const decodeTumblrApiKeyCommand = TUMBLR_API_KEY_SECRET_SPEC.decode;

const ASYNC_JOB_TRANSPORT_SPECS = [
  createAsyncJobTransportSpec({
    socketEvent: 'trigger-recrawl',
    routePath: '/api/jobs/recrawl',
    commandType: 'trigger-recrawl',
    effectType: 'start-recrawl-job',
    invalidLabel: 'recrawl',
    unavailableLabel: 'Recrawl',
    unavailableEvent: 'recrawl-complete',
    unavailablePayload: {
      success: false,
      error: 'Recrawl dispatcher unavailable.'
    },
    logMessage: '[SOCKET EVENT] trigger-recrawl received. Initiating manual crawl...'
  }),
  createAsyncJobTransportSpec({
    socketEvent: 'trigger-vision-analysis',
    routePath: '/api/jobs/vision-analysis',
    commandType: 'trigger-vision-analysis',
    effectType: 'start-vision-analysis-job',
    invalidLabel: 'vision-analysis',
    unavailableLabel: 'Vision-analysis',
    unavailableEvent: 'job-status',
    unavailablePayload: {
      type: 'vision-analysis',
      status: 'failed',
      error: 'Vision-analysis dispatcher unavailable.'
    },
    logMessage: '[SOCKET EVENT] trigger-vision-analysis received. Initiating manual vision analysis...'
  })
];

const [
  RECRAWL_JOB_TRANSPORT_SPEC,
  VISION_ANALYSIS_JOB_TRANSPORT_SPEC
] = ASYNC_JOB_TRANSPORT_SPECS;

/** @type {CommandDecoder} */
const decodeRecrawlCommand = RECRAWL_JOB_TRANSPORT_SPEC.decode;
/** @type {CommandDecoder} */
const decodeVisionAnalysisCommand = VISION_ANALYSIS_JOB_TRANSPORT_SPEC.decode;

const ADVANCE_PHOTO_TRANSPORT_SPECS = [
  createAdvancePhotoTransportSpec({
    direction: 'next',
    socketEvent: 'next-photo',
    routePath: '/api/photos/next',
    notFoundMessage: 'Could not transition to next photo.'
  }),
  createAdvancePhotoTransportSpec({
    direction: 'prev',
    socketEvent: 'prev-photo',
    routePath: '/api/photos/prev',
    notFoundMessage: 'Could not transition to previous photo.'
  })
];

const SOCKET_DURABLE_COMMAND_SPECS = [
  createSocketCommandSpec('change-category', decodeCategorySelectionFromSocket, {
    fallbackKey: 'categorySelection',
    logMessage: (category) => `[SOCKET EVENT] change-category received: "${category}"`
  }),
  createSocketCommandSpec('set-active-photo', decodeActivePhotoCommand, {
    fallbackKey: 'activePhoto'
  }),
  ...PHOTO_SOCKET_COMMAND_SPECS,
  ...POOL_PATCH_SOCKET_COMMAND_SPECS,
  createSocketCommandSpec('update-excluded-keywords', decodeExcludedKeywordsCommand, {
    fallbackKey: 'excludedKeywords'
  }),
  createSocketCommandSpec('add-category', decodeAddPoolCommand, {
    fallbackKey: 'addPool'
  }),
  createSocketCommandSpec('delete-category', decodeDeletePoolCommand, {
    fallbackKey: 'deletePool'
  }),
  ...ADVANCE_PHOTO_TRANSPORT_SPECS.map(({ socketEvent, decodeSocket, fallbackArgs }) => createSocketCommandSpec(
    socketEvent,
    decodeSocket,
    {
      fallbackKey: 'advancePhoto',
      fallbackArgs
    }
  )),
  createSocketCommandSpec('set-screensaver-active', decodeScreensaverActiveFromSocket, {
    fallbackKey: 'screensaverActive'
  })
];

const SOCKET_ASYNC_JOB_COMMAND_SPECS = ASYNC_JOB_TRANSPORT_SPECS.map(({
  socketEvent,
  decode,
  logMessage,
  unavailableEvent,
  unavailablePayload
}) => createSocketCommandSpec(socketEvent, decode, {
  logMessage,
  unavailableEvent,
  unavailablePayload
}));

const SOCKET_SECRET_COMMAND_SPECS = ENV_SECRET_TRANSPORT_SPECS.map(({
  socketEvent,
  decode,
  envKey,
  runtimeFlag,
  successEvent
}) => createSocketCommandSpec(socketEvent, decode, {
  envKey,
  runtimeFlag,
  successEvent
}));

const REST_ADMIN_SECRET_ROUTE_SPECS = ENV_SECRET_TRANSPORT_SPECS.map(({
  restPath,
  decode,
  secretName
}) => createRestCommandRouteSpec(restPath, decode, {
  secretName
}));

const buildAcceptedJobResponse = (submission) => ({
  job: submission.job,
  reused: Boolean(submission.reused)
});

const REST_ASYNC_JOB_ROUTE_SPECS = ASYNC_JOB_TRANSPORT_SPECS.map(({
  routePath,
  effectType,
  decode,
  invalidMessage,
  unavailableMessage,
  missingSubmissionMessage
}) => createRestEffectRouteSpec(routePath, effectType, decode, {
  invalidMessage,
  unavailableMessage,
  missingSubmissionMessage,
  present: ({ submission }) => buildAcceptedJobResponse(submission)
}));

/**
 * Public REST navigation descriptors expose metadata and a zero-input decoder;
 * results retain the shared nullable Command contract and require narrowing.
 * Extra metadata stays unknown; dynamic writes cannot bypass known fields.
 * Named fields remain mutable; the index restriction adds no runtime freezing.
 * @type {Array<{path: string, decode: () => Command | null, readonly [key: string]: unknown}>}
 */
const REST_ADVANCE_PHOTO_ROUTE_SPECS = ADVANCE_PHOTO_TRANSPORT_SPECS.map(({
  routePath,
  decodeRest,
  notFoundMessage
}) => createRestCommandRouteSpec(routePath, decodeRest, {
  notFoundMessage,
  notFoundStatus: 500
}));

const createSocketListenerSpec = curry((family, spec) => ({
  family,
  ...spec
}));

const SOCKET_COMMAND_LISTENER_SPECS = [
  ...SOCKET_STATE_PATCH_SPECS.map(createSocketListenerSpec('state-patch')),
  ...SOCKET_DURABLE_COMMAND_SPECS.map(createSocketListenerSpec('durable-command')),
  ...SOCKET_ASYNC_JOB_COMMAND_SPECS.map(createSocketListenerSpec('async-job')),
  ...SOCKET_SECRET_COMMAND_SPECS.map(createSocketListenerSpec('secret-save'))
];

/** Strict private-text boundary; no coercion of URLs or comment values.
 * @param {unknown} input
 * @returns {{type: 'set-photo-comment', payload: {url: string, comment: string, expected: string}} | null}
 */
function decodePhotoCommentCommand(input) {
  if (!isPlainObject(input) || typeof input.url !== 'string' || !input.url.trim()) return null;
  const comment = normalizePhotoComment(input.comment);
  return comment === null || typeof input.expected !== 'string' || normalizePhotoComment(input.expected) !== input.expected
    ? null : { type: 'set-photo-comment', payload: { url: input.url, comment, expected: input.expected } };
}

/** @param {unknown} input @returns {Extract<Command,{type:'set-photo-curation'}>|null} */
const decodePhotoCurationCommand = input => {
  const payload = require('./photoCuration.js').curationPatchRequest(input);
  return payload ? {type:'set-photo-curation', payload} : null;
};

module.exports = {
  decodePhotoCurationCommand,
  decodePhotoCommentCommand,
  decodeAddPoolCommand,
  decodeActivePhotoCommand,
  decodeAdvancePhotoCommand,
  decodeCategorySelectionFromHttp,
  decodeCategorySelectionFromSocket,
  decodeDeletePoolCommand,
  decodeExcludedKeywordsCommand,
  decodePoolFeedConfigCommand,
  decodePoolKeywordsCommand,
  decodePoolPolicyCommand,
  decodePoolScopedRecrawlCommand,
  decodePhotoCropCommand,
  decodePhotoLovedCommand,
  decodePhotoPreventPairingCommand,
  decodeRecrawlCommand,
  decodeScreensaverActiveCommand,
  decodeVisionAnalysisCommand,
  decodeBrokenPhotoCommand,
  decodePhotoMetadataCommand,
  decodePhotoRatingCommand,
  PHOTO_PATCH_COMMAND_ROUTE_SPECS,
  createPoolPatchCommandRouteSpecs,
  SOCKET_ASYNC_JOB_COMMAND_SPECS,
  SOCKET_COMMAND_LISTENER_SPECS,
  SOCKET_DURABLE_COMMAND_SPECS,
  SOCKET_SECRET_COMMAND_SPECS,
  decodeTumblrApiKeyCommand,
  decodeStatePatchCommand,
  decodeUnguardedStatePatchCommand,
  decodeUseApiTokenCommand,
  REST_ADMIN_SECRET_ROUTE_SPECS,
  REST_ASYNC_JOB_ROUTE_SPECS,
  REST_ADVANCE_PHOTO_ROUTE_SPECS,
  SOCKET_STATE_PATCH_SPECS,
  STATE_PATCH_FIELDS,
  createStatePatchCommandDecoder,
  buildBooleanFieldPatch,
  buildEnumFieldPatch,
  buildFiniteNumberFieldPatch,
  buildObjectFieldPatch,
  buildPercentFieldPatch,
  buildTrimmedStringFieldPatch,
  buildWidgetPatch
};
