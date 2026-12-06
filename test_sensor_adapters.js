// @ts-check

const assert = require('assert');
const {
  createEcowittRuntime,
  normalizeEcowittSettings,
  normalizeMetricId,
  parseEcowittPayload
} = require('./server/services/ecowitt.js');
const { createSensorPlatform } = require('./server/services/sensorPlatform.js');
const {
  createDeviceId,
  decodeEnvironmentSettings,
  normalizeEnvironmentSettings,
  projectLegacySettings,
  removeDevice,
  selectDevice,
  toRuntimeSettings,
  upsertDevice,
  validateEnvironmentSettings
} = require('./server/domain/environmentSettings.js');

const tests = [
  {
    name: 'parses common_list-only indoor metrics with mixed identifier and unit formats',
    run: () => {
      assert.deepStrictEqual(parseEcowittPayload({
        common_list: [
          { id: '0x01', val: '72.5', unit: 'F' },
          { id: 6, val: '48%', unit: '%' },
          { id: '0x08', val: '1001.2 hPa', unit: 'hPa' },
          { id: '09', val: '29.91 inHg', unit: 'inHg' }
        ]
      }), {
        temperatureC: 22.5,
        humidityPercent: 48,
        pressureAbsoluteHpa: 1001.2,
        pressureRelativeHpa: 1012.9
      });
    }
  },
  {
    name: 'keeps the verified wh25 representation authoritative when both payload forms exist',
    run: () => {
      assert.deepStrictEqual(parseEcowittPayload({
        wh25: [{ intemp: '23.4', unit: 'C', inhumi: '51%', abs: '998.1 hPa', rel: '1015.6 hPa' }],
        common_list: [
          { id: '0x01', val: '10', unit: 'C' },
          { id: '0x06', val: '20', unit: '%' },
          { id: '0x08', val: '900', unit: 'hPa' },
          { id: '0x09', val: '901', unit: 'hPa' }
        ]
      }), {
        temperatureC: 23.4,
        humidityPercent: 51,
        pressureAbsoluteHpa: 998.1,
        pressureRelativeHpa: 1015.6
      });
    }
  },
  {
    name: 'normalizes decimal and hexadecimal Ecowitt metric identifiers',
    run: () => {
      assert.strictEqual(normalizeMetricId('0x09'), 9);
      assert.strictEqual(normalizeMetricId('09'), 9);
      assert.strictEqual(normalizeMetricId(9), 9);
      assert.strictEqual(normalizeMetricId('not-an-id'), null);
    }
  },
  {
    name: 'keeps the Ecowitt protocol projection pure and input-preserving',
    run: () => {
      const settingsInput = {
        enabled: true,
        baseUrl: 'http://gateway.local/',
        units: { temperature: 'F' }
      };
      const payload = {
        wh25: [{ intemp: '72.5', unit: 'F', inhumi: '48%' }]
      };
      const originalSettings = JSON.parse(JSON.stringify(settingsInput));
      const originalPayload = JSON.parse(JSON.stringify(payload));

      assert.deepStrictEqual(normalizeEcowittSettings(settingsInput), {
        enabled: true,
        baseUrl: 'http://gateway.local',
        pollIntervalMs: 60_000,
        timeoutMs: 3_000,
        units: {
          temperature: 'F',
          pressure: 'hPa',
          wind: 'km/h',
          rain: 'mm',
          light: 'lux'
        }
      });
      assert.deepStrictEqual(parseEcowittPayload(payload), {
        temperatureC: 22.5,
        humidityPercent: 48,
        pressureAbsoluteHpa: null,
        pressureRelativeHpa: null
      });
      assert.deepStrictEqual(settingsInput, originalSettings);
      assert.deepStrictEqual(payload, originalPayload);
    }
  },
  {
    name: 'resolves canonical and legacy adapter identifiers to one primary runtime',
    run: async () => {
      const read = async () => ({ source: 'ecowitt-gw1200' });
      Object.defineProperty(read, 'adapterDescriptor', {
        value: {
          id: 'ecowitt-local-http',
          aliases: ['ecowitt-gw1200'],
          label: 'Ecowitt-compatible LAN gateway',
          capabilities: ['temperature']
        }
      });
      const platform = createSensorPlatform({
        adapters: [{
          id: 'ecowitt-gw1200',
          label: 'Legacy label',
          read,
          validateSettings: settings => ({ valid: Boolean(settings.baseUrl), settings })
        }],
        primaryAdapterId: 'ecowitt-gw1200'
      });

      assert.strictEqual(platform.getAdapter('ecowitt-local-http'), platform.getAdapter('ecowitt-gw1200'));
      assert.strictEqual(platform.getPrimaryAdapter()?.id, 'ecowitt-local-http');
      assert.deepStrictEqual(await platform.readPrimary(), { source: 'ecowitt-gw1200' });
      assert.strictEqual(platform.validateSettings('ecowitt-local-http', { baseUrl: 'http://gateway' }).valid, true);
      assert.deepStrictEqual(platform.describe().map(({ id }) => id), ['ecowitt-local-http']);
    }
  },
  {
    name: 'keeps nested adapter descriptions isolated from registrant and consumer mutations',
    run: () => {
      const compatibility = {
        summary: 'Local HTTP family',
        models: ['GW1200'],
        families: { gateway: ['GW'] }
      };
      const read = async () => null;
      Object.defineProperty(read, 'adapterDescriptor', {
        value: {
          id: 'ecowitt-local-http',
          aliases: ['ecowitt-gw1200'],
          label: 'Ecowitt-compatible LAN gateway',
          compatibility,
          capabilities: ['temperature']
        }
      });
      const platform = createSensorPlatform({ adapters: [{ id: 'ecowitt-gw1200', read }] });
      const firstDescription = platform.describe()[0];

      compatibility.models.push('external mutation');
      compatibility.families.gateway.push('external family');
      firstDescription.compatibility.models.push('consumer mutation');
      firstDescription.compatibility.families.gateway.push('consumer family');

      const secondDescription = platform.describe()[0];
      assert.deepStrictEqual(secondDescription.compatibility, {
        summary: 'Local HTTP family',
        models: ['GW1200'],
        families: { gateway: ['GW'] }
      });
      assert.strictEqual('read' in secondDescription, false);
    }
  },
  {
    name: 'migrates configured flat Ecowitt settings into one active device profile',
    run: () => {
      const settings = normalizeEnvironmentSettings({
        enabled: true,
        baseUrl: 'http://gateway.local/',
        pollIntervalMs: 45_000,
        timeoutMs: 2_500,
        units: { temperature: 'F' }
      });

      assert.deepStrictEqual(settings.devices, [{
        id: 'local-environment',
        name: 'Local environment',
        adapterId: 'ecowitt-local-http',
        baseUrl: 'http://gateway.local',
        pollIntervalMs: 45_000,
        timeoutMs: 2_500
      }]);
      assert.strictEqual(settings.activeDeviceId, 'local-environment');
      assert.strictEqual(settings.units.temperature, 'F');
    }
  },
  {
    name: 'retains saved devices while selecting, removing, and projecting one active source',
    run: () => {
      const initial = normalizeEnvironmentSettings({ devices: [], units: { temperature: 'C' } });
      const first = {
        id: createDeviceId('Living room', initial.devices),
        name: 'Living room',
        adapterId: 'ecowitt-local-http',
        baseUrl: 'http://living-room.local',
        pollIntervalMs: 60_000,
        timeoutMs: 3_000
      };
      const withFirst = upsertDevice(initial, first);
      const second = {
        ...first,
        id: createDeviceId('Living room', withFirst.devices),
        name: 'Office',
        baseUrl: 'http://office.local'
      };
      const selected = selectDevice(upsertDevice(withFirst, second), second.id);
      const projected = projectLegacySettings(selected);

      assert.deepStrictEqual(selected.devices.map(({ id }) => id), ['living-room', 'living-room-1']);
      assert.strictEqual(projected.enabled, true);
      assert.strictEqual(projected.baseUrl, 'http://office.local');
      assert.strictEqual(projected.activeDeviceId, 'living-room-1');
      assert.deepStrictEqual(
        projectLegacySettings(selectDevice(selected, null)),
        { ...projected, enabled: false, baseUrl: 'http://living-room.local', activeDeviceId: null }
      );
      assert.strictEqual(removeDevice(selected, second.id).activeDeviceId, null);
    }
  },
  {
    name: 'rejects flat updates while applying current catalogue updates immutably',
    run: () => {
      const current = normalizeEnvironmentSettings({
        activeDeviceId: 'living-room',
        devices: [{ id: 'living-room', name: 'Living room', adapterId: 'ecowitt-local-http',
          baseUrl: 'http://old.local', pollIntervalMs: 60_000, timeoutMs: 3_000 }]
      });
      const original = JSON.parse(JSON.stringify(current));
      assert.strictEqual(decodeEnvironmentSettings(current, { enabled: true, baseUrl: 'http://new.local' }), null);
      assert.strictEqual(decodeEnvironmentSettings(current, { units: { pressure: 'inHg' } }), null);
      assert.strictEqual(decodeEnvironmentSettings(current, { devices: null, activeDeviceId: null }), null);
      assert.strictEqual(decodeEnvironmentSettings(current, { devices: [null], activeDeviceId: null }), null);
      for (const bad of [null, 42, { x: 1 }]) {
        assert.strictEqual(decodeEnvironmentSettings(current, { ...current, units: { temperature: bad } }), null);
      }
      assert.strictEqual(decodeEnvironmentSettings(current, { ...current, activeDeviceId: 'missing' }), null);
      assert.strictEqual(decodeEnvironmentSettings(current, { devices: [current.devices[0], current.devices[0]], activeDeviceId: null }), null);
      assert.strictEqual(decodeEnvironmentSettings(current, { devices: [{ id: 'UPPER' }], activeDeviceId: 'UPPER' }), null);

      const updated = decodeEnvironmentSettings(current, { ...current, units: { pressure: 'inHg' } });
      assert.deepStrictEqual(current, original);
      assert.equal(updated.devices[0].baseUrl, 'http://old.local');
      assert.equal(updated.activeDeviceId, 'living-room');
      assert.equal(updated.units.pressure, 'inHg');
      assert.equal(decodeEnvironmentSettings(current, { ...current, activeDeviceId: null }).activeDeviceId, null);
    }
  },
  {
    name: 'keeps environment settings projections pure across runtime and legacy boundaries',
    run: () => {
      const input = {
        enabled: true,
        baseUrl: 'http://gateway.local/',
        pollIntervalMs: 45_000,
        timeoutMs: 2_500,
        units: { temperature: 'F' }
      };
      const original = JSON.parse(JSON.stringify(input));
      const settings = normalizeEnvironmentSettings(input);

      assert.deepStrictEqual(input, original);
      assert.deepStrictEqual(toRuntimeSettings(settings), {
        enabled: true,
        baseUrl: 'http://gateway.local',
        pollIntervalMs: 45_000,
        timeoutMs: 2_500,
        units: {
          temperature: 'F',
          pressure: 'hPa',
          wind: 'km/h',
          rain: 'mm',
          light: 'lux'
        }
      });
      assert.strictEqual(projectLegacySettings(settings).devices[0].baseUrl, 'http://gateway.local');
      assert.deepStrictEqual(
        decodeEnvironmentSettings(settings, { ...settings, activeDeviceId: null }),
        { ...settings, activeDeviceId: null }
      );
    }
  },
  {
    name: 'validates every saved profile through its registered adapter',
    run: () => {
      const calls = [];
      const settings = normalizeEnvironmentSettings({
        devices: [{
          id: 'office',
          name: 'Office',
          adapterId: 'ecowitt-local-http',
          baseUrl: '',
          pollIntervalMs: 60_000,
          timeoutMs: 3_000
        }]
      });
      const result = validateEnvironmentSettings(settings, {
        adapterIds: ['ecowitt-local-http'],
        validateDevice: (adapterId, deviceSettings) => {
          calls.push([adapterId, deviceSettings]);
          return { valid: false, error: 'A gateway URL is required.' };
        }
      });

      assert.strictEqual(result.valid, false);
      assert.strictEqual(result.error, 'Office: A gateway URL is required.');
      assert.strictEqual(calls[0][0], 'ecowitt-local-http');
      assert.strictEqual(calls[0][1].enabled, true);
    }
  },
  {
    name: 'isolates last-good and in-flight readings when the active device changes',
    run: async () => {
      let resolveOldRequest;
      let requestCount = 0;
      const readings = [];
      const oldPayload = { wh25: [{ intemp: '24', inhumi: '40', abs: '1000', rel: '1010' }] };
      const fetchImpl = async () => {
        requestCount += 1;
        if (requestCount === 1) return { ok: true, json: async () => oldPayload };
        if (requestCount === 2) return new Promise(resolve => { resolveOldRequest = resolve; });
        throw new Error('New device unavailable');
      };
      const runtime = createEcowittRuntime({
        settings: { enabled: true, baseUrl: 'http://first.local' },
        fetchImpl,
        onReading: reading => readings.push(reading),
        setIntervalImpl: () => Symbol('interval'),
        clearIntervalImpl: () => {},
        log: { log: () => {}, warn: () => {} }
      });

      assert.strictEqual((await runtime.readEnvironment()).indoor.temperatureC, 24);
      const oldRequest = runtime.readEnvironment();
      assert.strictEqual(runtime.updateSettings({ enabled: true, baseUrl: 'http://second.local' }).valid, true);
      const unavailableNewDevice = await runtime.readEnvironment();
      resolveOldRequest({ ok: true, json: async () => oldPayload });
      const supersededResult = await oldRequest;

      assert.strictEqual(unavailableNewDevice.indoor, null);
      assert.strictEqual(unavailableNewDevice.stale, true);
      assert.strictEqual(supersededResult.indoor, null);
      assert.strictEqual(readings.length, 1);
    }
  },
  {
    name: 'preserves cached readings and refreshes units for non-source settings edits',
    run: async () => {
      let pendingSignal;
      let resolvePendingRequest;
      let requestCount = 0;
      const payload = { wh25: [{ intemp: '24', inhumi: '40', abs: '1000', rel: '1010' }] };
      const runtime = createEcowittRuntime({
        settings: { enabled: true, baseUrl: 'http://same.local', units: { temperature: 'C' } },
        fetchImpl: async (_url, options) => {
          requestCount += 1;
          if (requestCount === 1) return { ok: true, json: async () => payload };
          if (requestCount === 2) {
            pendingSignal = options.signal;
            return new Promise(resolve => { resolvePendingRequest = resolve; });
          }
          throw new Error('Temporarily unavailable');
        },
        setIntervalImpl: () => Symbol('interval'),
        clearIntervalImpl: () => {},
        log: { log: () => {}, warn: () => {} }
      });

      assert.strictEqual((await runtime.readEnvironment()).units.temperature, 'C');
      const pendingReading = runtime.readEnvironment();
      assert.strictEqual(runtime.updateSettings({
        enabled: true,
        baseUrl: 'http://same.local',
        pollIntervalMs: 120_000,
        units: { temperature: 'F' }
      }).valid, true);
      assert.strictEqual(pendingSignal.aborted, false);
      resolvePendingRequest({ ok: true, json: async () => payload });
      assert.strictEqual((await pendingReading).units.temperature, 'F');
      const staleReading = await runtime.readEnvironment();

      assert.strictEqual(staleReading.indoor.temperatureC, 24);
      assert.strictEqual(staleReading.units.temperature, 'F');
      assert.strictEqual(staleReading.stale, true);
    }
  }
];

async function run() {
  let passed = 0;

  for (const test of tests) {
    try {
      await test.run();
      passed += 1;
      console.log(`  ✓ PASS: ${test.name}`);
    } catch (error) {
      console.error(`  ✗ FAIL: ${test.name}`);
      console.error(`    ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(`\nSensor adapter regressions: ${passed}/${tests.length} passed.`);
  if (passed !== tests.length) process.exitCode = 1;
}

run();
