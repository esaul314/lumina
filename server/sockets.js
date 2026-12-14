// @ts-check

const { getHostDisplayInfo } = require('./services/system.js');
const { publicSnapshot } = require('./domain/snapshot.js');
const {
  SOCKET_COMMAND_LISTENER_SPECS,
} = require('./domain/commands.js');
const { createClosedInterpreter } = require('./utils/fn.js');
const buildSocketErrorLogger = (label) => (error) => {
  console.error(`Socket Event: ${label} failed:`, error?.message ?? String(error));
};
const registerCommandSpecs = (listenForCommand) => (specs) => specs.forEach(listenForCommand);
const toViewportDimensions = (payload) => ({
  width: Number(payload?.width),
  height: Number(payload?.height)
});
const hasValidViewport = ({ width, height }) => (
  Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
  && Number.isFinite(width / height) && width / height > 0
);
const buildViewportSnapshot = ({ width, height }) => ({
  width,
  height,
  aspectRatio: width / height,
  updatedAt: Date.now()
});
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
 *   dispatchCommand: (command: Record<string, any>) => Promise<any> | any,
 *   decode: (payload: any) => Record<string, any> | null,
 *   intercept?: (command: Record<string, any>, payload: any) => Promise<boolean> | boolean,
 *   afterDispatch?: (result: any, command: Record<string, any>, payload: any) => Promise<void> | void,
 *   onError?: (error: Error, command: Record<string, any>, payload: any) => Promise<void> | void
 * }} options
 */
function createCommandListener({ dispatchCommand, decode, intercept, afterDispatch, onError }) {

  // ponytail: registered command events forward only a payload.
  return async (payload) => {
    const command = decode(payload);
    if (!command) return;

    await runWithErrorBoundary(async () => {
      if (typeof intercept === 'function' && await intercept(command, payload)) {
        return;
      }

      const result = await dispatchCommand(command);

      if (typeof afterDispatch === 'function') {
        await afterDispatch(result, command, payload);
      }
    }, async (error) => {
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
const createSocketCommandSpecInterpreter = () => {
  const interpretFamily = createClosedInterpreter({
    'state-patch': (spec) => spec,
    'durable-command': (spec) => spec
  }, (interpret, spec) => interpret(spec), (spec) => spec);

  return ({ family, ...spec }) => interpretFamily(family, spec);
};

/**
 * 🛰️ configureSockets
 * Orchestrates Socket.IO event hooks, synchronizing the smart display
 * client and mobile remote controls in real-time.
 */
module.exports = function configureSockets({
  io,
  state,
  getLocalIpAddresses,
  port,
  dispatchCommand,
  broadcastStateSync,
  getLatestJobs = null,
  resolveTvDisplayInfo = getHostDisplayInfo
}) {
  // ponytail: all socket mutations share the application's persistence dispatcher.
  if (typeof dispatchCommand !== 'function') throw new TypeError('Socket command dispatcher is required');

  const broadcast = () => {
    if (typeof broadcastStateSync === 'function') {
      return broadcastStateSync();
    }

    io.emit('state-sync', publicSnapshot(state));
  };
  io.on('connection', (socket) => {
    console.log('Device connected to Lumina network:', socket.id);

    // ponytail: the same public snapshot serves connect and a read-only recovery.
    const sendSnapshot = request => socket.emit('state-sync', publicSnapshot(state),
      ...(Number.isSafeInteger(request) && request > 0 ? [request] : []));
    sendSnapshot();
    socket.on('request-state-sync', sendSnapshot);
    socket.emit('ip-info', {
      localIps: getLocalIpAddresses(),
      port
    });

    const latestJobs = typeof getLatestJobs === 'function' ? getLatestJobs() : [];
    latestJobs.filter(Boolean).forEach((job) => {
      socket.emit('job-status', job);
    });

    const listenForCommand = (spec) => registerSocketListeners(socket, [{
      event: spec.event,
      handler: createCommandListener({ dispatchCommand, ...spec })
    }]);

    const registerCommands = registerCommandSpecs(listenForCommand);

    registerSocketListeners(socket, [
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

    const interpretSocketCommandSpec = createSocketCommandSpecInterpreter();

    registerCommands(SOCKET_COMMAND_LISTENER_SPECS.map(interpretSocketCommandSpec));
  });
};

module.exports.createSocketCommandSpecInterpreter = createSocketCommandSpecInterpreter;
module.exports.registerCommandSpecs = registerCommandSpecs;
