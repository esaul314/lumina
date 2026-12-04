// @ts-check

const { sendEmailAlert } = require('./services/notifier.js');
const { getHostDisplayInfo } = require('./services/system.js');
const { createSocketLegacyCompatibility } = require('./socketLegacyCompatibility.js');
const { publicPhoto, publicSnapshot } = require('./domain/snapshot.js');
const {
  SOCKET_COMMAND_LISTENER_SPECS,
} = require('./domain/commands.js');
const { createClosedInterpreter } = require('./utils/fn.js');
const buildSocketErrorLogger = (label) => (error) => {
  console.error(`Socket Event: ${label} failed:`, error?.message ?? String(error));
};
const createLoggedDecoder = (buildMessage, decode) => (payload) => {
  console.log(typeof buildMessage === 'function' ? buildMessage(payload) : buildMessage);
  return decode(payload);
};
const resolveCommandDecode = ({ decode, logMessage }) => (
  logMessage
    ? createLoggedDecoder(logMessage, decode)
    : decode
);
const resolveCompatibilityFallback = (compatibility, { fallbackKey, fallbackArgs = [] }) => {
  if (!compatibility || !fallbackKey) {
    return undefined;
  }

  const fallback = compatibility[fallbackKey];
  return fallbackArgs.length > 0 && typeof fallback === 'function'
    ? fallback(...fallbackArgs)
    : fallback;
};
const registerCommandSpecs = (listenForCommand) => (specs) => specs.forEach(listenForCommand);
const createSocketEmitFallback = (socket, eventName, payload) => () => {
  socket.emit(eventName, payload);
};
const createCommandRunner = ({ dispatchCommand, fallback }) => {
  if (typeof dispatchCommand === 'function') {
    return (command) => dispatchCommand(command);
  }

  if (typeof fallback === 'function') {
    return (command, payload) => fallback(command, payload);
  }

  return () => undefined;
};
const toViewportDimensions = (payload) => ({
  width: Number(payload?.width),
  height: Number(payload?.height)
});
const hasValidViewport = ({ width, height }) => width > 0 && height > 0;
const buildViewportSnapshot = ({ width, height }) => ({
  width,
  height,
  aspectRatio: width / height,
  updatedAt: Date.now()
});
const normalizeFailedUrls = (failedUrls) => Array.isArray(failedUrls) ? failedUrls : [];
const buildMediaFailureAlertBody = ({ category, failedUrls, message }) => (
  `Lumina screensaver client has reported a media loading failure on your smart display.

Category: ${category}

Problem: ${message}

Failed Wallpaper URLs:
${failedUrls.join('\n')}

Action: The client is rate-limiting skips and holding an offline visual boundary. Please check your network connection.`
);
const runWithErrorBoundary = async (handler, onError) => {
  try {
    await handler();
  } catch (error) {
    if (typeof onError === 'function') {
      await onError(error);
      return;
    }

    throw error;
  }
};

/**
 * @param {{
 *   dispatchCommand?: (command: Record<string, any>) => Promise<any> | any,
 *   decode: (payload: any) => Record<string, any> | null,
 *   fallback?: (command: Record<string, any>, payload: any) => Promise<void> | void,
 *   intercept?: (command: Record<string, any>, payload: any) => Promise<boolean> | boolean,
 *   afterDispatch?: (result: any, command: Record<string, any>, payload: any) => Promise<void> | void,
 *   onError?: (error: Error, command: Record<string, any>, payload: any) => Promise<void> | void
 * }} options
 */
function createCommandListener({ dispatchCommand, decode, fallback, intercept, afterDispatch, onError }) {
  const runCommand = createCommandRunner({ dispatchCommand, fallback });

  return async (payload, acknowledge) => {
    const command = decode(payload);
    if (!command) {
      if (typeof acknowledge === 'function') acknowledge({ success: false });
      return;
    }

    await runWithErrorBoundary(async () => {
      if (typeof intercept === 'function' && await intercept(command, payload)) {
        return;
      }

      const result = await runCommand(command, payload);

      if (typeof afterDispatch === 'function') {
        await afterDispatch(result, command, payload);
      }
      if (typeof acknowledge === 'function') acknowledge({ success: true });
    }, async (error) => {
      if (typeof acknowledge === 'function') acknowledge({ success: false });
      if (onError) return onError(error, command, payload);
      throw error;
    });
  };
}

/**
 * @param {{
 *   handler: (payload: any) => Promise<void> | void,
 *   onError?: (error: Error, payload: any) => Promise<void> | void
 * }} options
 */
function createAsyncListener({ handler, onError }) {
  return (payload) => runWithErrorBoundary(
    () => handler(payload),
    onError ? (error) => onError(error, payload) : undefined
  );
}

/**
 * @param {{
 *   label: string,
 *   handler: (payload: any) => Promise<void> | void
 * }} options
 */
function createTelemetryListener({ label, handler }) {
  return createAsyncListener({
    handler,
    onError: buildSocketErrorLogger(label)
  });
}

const registerSocketListeners = (socket, listeners) => listeners.forEach(({ event, handler }) => {
  // Socket.IO ignores returned promises: contain decode, dispatch and callback errors.
  socket.on(event, (payload) => Promise.resolve()
    .then(() => handler(payload))
    .catch(buildSocketErrorLogger(event)));
});
const createSecretSaveResultEmitter = (socket) => (eventName, success, error) => {
  socket.emit(eventName, success ? { success: true } : { success: false, error });
};
const createSecretSaveListenerSpec = ({ compatibility, emitSecretSaveResult }) => ({
  event,
  decode,
  envKey,
  runtimeFlag,
  successEvent
}) => ({
  event,
  decode: resolveCommandDecode({ decode }),
  fallback: compatibility?.envSecret({ envKey, runtimeFlag }),
  afterDispatch: () => {
    console.log(`[SOCKET EVENT] Successfully persisted ${envKey} through the shared admin command path`);
    emitSecretSaveResult(successEvent, true);
  },
  onError: (error) => {
    console.error(`[SOCKET EVENT] Failed to save ${envKey}:`, error.message);
    emitSecretSaveResult(successEvent, false, error.message);
  }
});
const createSocketCommandSpecInterpreter = ({ compatibility, emitSecretSaveResult, socket }) => {
  const interpretSecretSave = createSecretSaveListenerSpec({ compatibility, emitSecretSaveResult });
  const interpretFamily = createClosedInterpreter({
    'state-patch': (spec) => ({
      ...spec,
      fallback: compatibility?.statePatch
    }),
    'durable-command': (spec) => ({
      ...spec,
      decode: resolveCommandDecode(spec),
      fallback: resolveCompatibilityFallback(compatibility, spec)
    }),
    'async-job': (spec) => ({
      ...spec,
      decode: resolveCommandDecode(spec),
      fallback: createSocketEmitFallback(socket, spec.unavailableEvent, spec.unavailablePayload)
    }),
    'secret-save': interpretSecretSave
  }, (interpret, spec) => interpret(spec), (spec) => spec);

  return ({ family, ...spec }) => interpretFamily(family, spec);
};

/**
 * 🛰️ configureSockets
 * Orchestrates Socket.IO event hooks, synchronizing the smart display
 * client and mobile remote controls in real-time.
 * The composition root supplies background analysis for the no-dispatch fallback.
 */
module.exports = function configureSockets({
  io,
  state,
  collections,
  combineFeedsBalanced,
  getSmartPhoto,
  launchKioskBrowser,
  killKioskBrowser,
  setManualOverride,
  getLocalIpAddresses,
  port,
  triggerWeatherUpdate,
  triggerImageAnalysisBackground,
  dispatchCommand,
  broadcastStateSync,
  getLatestJobs = null,
  notifyMediaFailure = sendEmailAlert,
  resolveTvDisplayInfo = getHostDisplayInfo
}) {
  const broadcast = () => {
    if (typeof broadcastStateSync === 'function') {
      return broadcastStateSync();
    }

    io.emit('state-sync', publicSnapshot(state));
  };
  const compatibility = typeof dispatchCommand === 'function'
    ? null
    : createSocketLegacyCompatibility({
      io,
      state,
      collections,
      combineFeedsBalanced,
      getSmartPhoto,
      launchKioskBrowser,
      killKioskBrowser,
      setManualOverride,
      triggerWeatherUpdate,
      triggerImageAnalysisBackground,
      broadcast
    });

  io.on('connection', (socket) => {
    console.log('Device connected to Lumina network:', socket.id);

    // Sync immediately on connect
    socket.emit('state-sync', publicSnapshot(state));
    socket.emit('ip-info', {
      localIps: getLocalIpAddresses(),
      port
    });

    const latestJobs = typeof getLatestJobs === 'function' ? getLatestJobs() : [];
    latestJobs.filter(Boolean).forEach((job) => {
      socket.emit('job-status', job);
    });

    const acknowledgedStrictCommands = new Set(['rate-photo', 'set-photo-crop', 'set-photo-prevent-pairing', 'add-category', 'delete-category', 'update-excluded-keywords']);
    const listenForCommand = (spec) => {
      const preview = spec.event === 'set-active-photo';
      const run = createCommandListener({
        dispatchCommand, ...spec,
        ...(preview && typeof dispatchCommand === 'function' ? {
          afterDispatch: (result) => {
            if (!(result?.reducerResult?.events?.length || result?.reducerResult?.effects?.length)) {
              throw new Error('Photo is not eligible for playback');
            }
          }
        } : {})
      });
      if (preview) {
        socket.on(spec.event, (payload, acknowledge) => Promise.resolve()
          .then(() => run(payload, acknowledge))
          .catch(buildSocketErrorLogger(spec.event)));
        return;
      }
      if (!acknowledgedStrictCommands.has(spec.event)) {
        registerSocketListeners(socket, [{ event: spec.event, handler: run }]);
        return;
      }
      // The no-dispatch compatibility path cannot confirm storage.
      socket.on(spec.event, (payload, acknowledge) => Promise.resolve().then(() => {
        if (typeof dispatchCommand !== 'function') {
          if (typeof acknowledge === 'function') acknowledge({ success: false });
          console.error('[SOCKET EVENT] Command unavailable without the persistence dispatcher.');
          return;
        }
        return run(payload, acknowledge);
      }).catch(buildSocketErrorLogger(spec.event)));
    };

    const registerCommands = registerCommandSpecs(listenForCommand);

    registerSocketListeners(socket, [
      {
        event: 'report-media-failure',
        handler: createTelemetryListener({
          label: 'report-media-failure',
          handler: ({ category, failedUrls, message }) => {
            const normalizedFailedUrls = normalizeFailedUrls(failedUrls);
            console.error(`CLIENT ERROR REPORT: Media loading failed in category "${category}":`, message);
            notifyMediaFailure(
              '🚨 LUMINA CRITICAL ALERT: Display Feed Failure Detected',
              buildMediaFailureAlertBody({
                category,
                failedUrls: normalizedFailedUrls,
                message
              })
            );
          }
        })
      },
      {
        event: 'set-active-second-photo',
        handler: (photo) => {
          state.activeSecondPhoto = photo;
          io.emit('second-photo-update', publicPhoto(photo));
        }
      },
      {
        event: 'report-tv-viewport',
        handler: createTelemetryListener({
          label: 'report-tv-viewport',
          handler: async (payload) => {
            const viewport = toViewportDimensions(payload);
            if (!hasValidViewport(viewport)) {
              return;
            }

            state.tvViewport = buildViewportSnapshot(viewport);

            if (!state.tvDisplayInfo) {
              const tvDisplayInfo = await resolveTvDisplayInfo();
              if (tvDisplayInfo) {
                state.tvDisplayInfo = tvDisplayInfo;
              }
            }

            broadcast();
          }
        })
      },
      {
        event: 'disconnect',
        handler: () => {
          console.log('Device disconnected:', socket.id);
        }
      }
    ]);

    const emitSecretSaveResult = createSecretSaveResultEmitter(socket);
    const interpretSocketCommandSpec = createSocketCommandSpecInterpreter({
      compatibility,
      emitSecretSaveResult,
      socket
    });

    registerCommands(SOCKET_COMMAND_LISTENER_SPECS.map(interpretSocketCommandSpec));
  });
};

module.exports.createSocketCommandSpecInterpreter = createSocketCommandSpecInterpreter;
module.exports.createCommandRunner = createCommandRunner;
module.exports.registerCommandSpecs = registerCommandSpecs;
