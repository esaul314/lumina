// Closed service/composition fixtures: no private config or provider I/O; disposable loopback HTTP only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const http = require('node:http');
const { createEnvironmentRefreshRuntime } = require('../runtime/environmentRefresh.js');
const source = readFileSync(__filename.replace(/\.test\.js$/, '.js'), 'utf8');
const fallback = Object.freeze({ lat: 12, lon: 34, city: 'Configured', regionName: 'Region', country: 'Country' });
const record = Object.freeze({ success: true, latitude: 0, longitude: 0, city: ' City ', region: ' Region ', country: ' Country ' });
const expected = { lat: 0, lon: 0, city: 'City', regionName: 'Region', country: 'Country' };
const ok = data => ({ ok: true, json: async () => data });

function fixture(fetchImpl = async () => ok(record), realTimers = false, serviceSource = source) {
  const timers = new Map(), calls = [], warnings = [];
  const log = { log() {}, warn: (...args) => warnings.push(args), error() {} };
  const module = { exports: {} };
  const request = (...args) => { calls.push(args); return fetchImpl(...args); };
  compileFunction(serviceSource, ['module', 'require', 'fetch', 'AbortController', 'setTimeout', 'clearTimeout', 'console'])(
    module, name => {
      assert.equal(name, '../config/configLoader.js');
      return { location: fallback };
    }, request, AbortController,
    (callback, ms) => { const id = realTimers ? setTimeout(callback, ms) : {}; timers.set(id, { callback, ms }); return id; },
    id => { if (realTimers) clearTimeout(id); timers.delete(id); }, log
  );
  return {
    ...module.exports, calls, timers, warnings,
    expire() { assert.equal(timers.size, 1); [...timers.values()][0].callback(); }
  };
}

function assertReleased(f) {
  assert.equal(f.timers.size, 0);
  assert.ok(f.calls.every(([, options]) => options.signal.aborted));
}

test('HTTPS caller-IP lookup projects valid zero coordinates and owns request cleanup', async () => {
  const f = fixture();
  assert.deepEqual(await f.getIpLocation(), expected);
  assert.equal(f.calls.length, 1);
  const [url, options] = f.calls[0];
  assert.equal(url, 'https://ipwho.is/');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Accept, 'application/json');
  assert.deepEqual(f.warnings, []);
  assertReleased(f);
  assert.deepEqual(record, { success: true, latitude: 0, longitude: 0, city: ' City ', region: ' Region ', country: ' Country ' });
});

for (const [name, data] of [
  ['null', null], ['array', [record]], ['provider failure', { ...record, success: false }],
  ['missing success', { ...record, success: undefined }], ['null success', { ...record, success: null }],
  ['non-boolean success', { ...record, success: 'true' }], ['missing country', { ...record, country: undefined, country_name: 'Legacy' }],
  ['missing latitude', { ...record, latitude: undefined }], ['null latitude', { ...record, latitude: null }],
  ['numeric string', { ...record, longitude: '0' }], ['NaN', { ...record, latitude: NaN }],
  ['infinite', { ...record, longitude: Infinity }], ['latitude overflow', { ...record, latitude: 90.01 }],
  ['latitude underflow', { ...record, latitude: -90.01 }], ['longitude overflow', { ...record, longitude: 180.01 }],
  ['longitude underflow', { ...record, longitude: -180.01 }], ['missing label', { ...record, region: undefined }],
  ['empty label', { ...record, city: '  ' }], ['non-string label', { ...record, country: 1 }]
]) {
  test(`invalid provider ${name} returns the exact configured fallback`, async () => {
    const f = fixture(async () => ok(data));
    assert.equal(await f.getIpLocation(), fallback);
    assert.equal(f.calls.length, 1);
    assert.equal(f.warnings.length, 1);
    assertReleased(f);
  });
}

for (const coordinates of [[90, 180], [-90, -180]]) {
  test(`geographic boundary ${coordinates} is valid`, async () => {
    const f = fixture(async () => ok({ ...record, latitude: coordinates[0], longitude: coordinates[1] }));
    assert.deepEqual(await f.getIpLocation(), { ...expected, lat: coordinates[0], lon: coordinates[1] });
    assertReleased(f);
  });
}

for (const status of [301, 401, 403, 429, 500]) {
  test(`rejected HTTP${status} does not consume the body, retry or alter fallback`, async () => {
    const f = fixture(async () => ({ ok: false, status, json: () => assert.fail('Rejected body decoded') }));
    assert.equal(await f.getIpLocation(), fallback);
    assert.equal(f.calls.length, 1);
    assertReleased(f);
  });
}

for (const [name, fetchImpl] of [
  ['transport rejection', async () => { throw new Error('transport'); }],
  ['JSON rejection', async () => ({ ok: true, json: async () => { throw new SyntaxError('body'); } })],
  ['non-Error rejection', async () => { throw null; }]
]) {
  test(`${name} is contained with one warning and full cleanup`, async () => {
    const f = fixture(fetchImpl);
    assert.equal(await f.getIpLocation(), fallback);
    assert.equal(f.warnings.length, 1);
    assertReleased(f);
  });
}

for (const stage of ['fetch', 'body']) {
  test(`one three-second deadline bounds a stalled ${stage}, even without cooperative abort`, async () => {
    let rejectLate;
    const pending = new Promise((_resolve, reject) => { rejectLate = reject; });
    const f = fixture(async () => stage === 'fetch' ? pending : { ok: true, json: () => pending });
    const result = f.getIpLocation();
    await Promise.resolve();
    assert.deepEqual([...f.timers.values()].map(({ ms }) => ms), [3000]);
    f.expire();
    assert.equal(await result, fallback);
    assertReleased(f);
    rejectLate(new Error('Late failure must remain handled'));
    await Promise.resolve();
    assert.equal(f.warnings.length, 1);
  });
}

test('a failed automatic lookup does not poison the next successful attempt', async () => {
  let denied = true;
  const f = fixture(async () => denied ? { ok: false } : ok(record));
  assert.equal(await f.getIpLocation(), fallback);
  denied = false;
  assert.deepEqual(await f.getIpLocation(), expected);
  assert.equal(f.calls.length, 2);
  assertReleased(f);
});

test('explicit manual coordinates bypass all lookup effects and retain object identity', async () => {
  const f = fixture(() => assert.fail('Manual location must not query a provider'));
  const manualLocation = Object.freeze({ ...fallback, lat: -8, lon: 9, city: 'Manual' });
  const state = Object.freeze({ autoLocation: false, manualLocation });
  assert.equal(await f.resolveActiveLocation(state), manualLocation);
  assert.equal(f.calls.length, 0);
  assertReleased(f);
});

for (const state of [null, {}, { autoLocation: true, manualLocation: fallback }, { autoLocation: false, manualLocation: null }]) {
  test(`automatic resolution preserves existing selection semantics: ${JSON.stringify(state)}`, async () => {
    const f = fixture();
    assert.deepEqual(await f.resolveActiveLocation(state), expected);
    assert.equal(f.calls.length, 1);
    assertReleased(f);
  });
}

for (const mode of ['automatic', 'fallback', 'manual']) {
  test(`${mode} location reaches actual weather cache/classification/broadcast composition`, async () => {
    const f = fixture(async () => mode === 'fallback' ? { ok: false } : ok(record));
    const state = { autoLocation: mode !== 'manual', manualLocation: fallback };
    const weather = { current: { temperature_2m: 22.4, weather_code: 61 }, daily: ['forecast'] };
    const effects = [];
    const runtime = createEnvironmentRefreshRuntime({
      state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
      resolveActiveLocation: f.resolveActiveLocation,
      fetchWeatherForecast: async (...coordinates) => { effects.push(['forecast', coordinates]); return weather; },
      classifyWeatherCode: f.classifyWeatherCode,
      setWeatherData: data => effects.push(['cache', data]), broadcastStateSync: () => effects.push(['broadcast']),
      log: { log() {}, error() {} }
    });
    const location = mode === 'automatic' ? expected : fallback;
    const result = await runtime.updateServerWeather();
    assert.deepEqual(effects, [
      ['forecast', [location.lat, location.lon]], ['cache', { location, current: weather.current, daily: weather.daily }], ['broadcast']
    ]);
    assert.deepEqual(result.location, location);
    assert.deepEqual(state.physicalWeather, { temp: 22, condition: 'Rainy / Stormy', weatherMatch: 'Rainy' });
    assert.equal(f.calls.length, mode === 'manual' ? 0 : 1);
    assertReleased(f);
  });
}

for (const stage of ['headers', 'body']) {
  test(`native fetch cancels a stalled ${stage} through the whole-operation deadline`, { timeout: 3000 }, async t => {
    let sawRequest;
    const requested = new Promise(resolve => { sawRequest = resolve; });
    const server = http.createServer((request, response) => {
      if (request.url === '/ready') return response.end('ready');
      if (stage === 'body') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{');
      }
      sawRequest();
    });
    t.after(async () => {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    // Qualify the stalled phase, not a cold connection's admission scheduling.
    await (await fetch(`http://127.0.0.1:${port}/ready`)).text();
    const f = fixture((_url, options) => fetch(`http://127.0.0.1:${port}/fixture`, options), true);
    const result = f.getIpLocation({ timeoutMs: 500 });
    await Promise.race([requested, result.then(() => { throw new Error('Deadline won before fixture request arrival'); })]);
    assert.equal(await result, fallback);
    assertReleased(f);
  });
}

const forecast = Object.freeze({ current: { temperature_2m: 22.4, weather_code: 61 }, daily: { weather_code: [61] } });
const flush = () => new Promise(resolve => setImmediate(resolve));
for (const stage of ['fetch', 'body']) {
  test(`forecast whole-operation deadline settles stalled ${stage} and releases all owned resources`, async () => {
    let rejectLate;
    const pending = new Promise((_resolve, reject) => { rejectLate = reject; });
    const f = fixture(async () => stage === 'fetch' ? pending : { ok: true, json: () => pending });
    const result = f.fetchWeatherForecast(12, 34);
    // Observe the rejection before expiring to keep strict-runtime tests honest.
    const rejected = assert.rejects(result, /forecast deadline exceeded/i);
    await flush();
    assert.deepEqual([...f.timers.values()].map(({ ms }) => ms), [5000]);
    f.expire();
    await rejected; assertReleased(f);
    rejectLate(new Error('late forecast failure')); await flush();
  });
}

test('forecast success keeps query, raw fields, zero values and unknown numeric WMO fallback', async () => {
  const data = Object.freeze({ current: { temperature_2m: 0, weather_code: 777, is_day: 0 }, daily: ['legacy'], extra: 'retained' });
  const f = fixture(async () => ok(data));
  const admitted = await f.fetchWeatherForecast(0, -180);
  assert.equal(admitted.current, data.current); assert.equal(admitted.extra, 'retained');
  assert.deepEqual(admitted.daily, { time: [], temperature_2m_max: [], temperature_2m_min: [], weather_code: [] });
  assert.deepEqual(data.daily, ['legacy']);
  const url = new URL(f.calls[0][0]);
  assert.equal(url.origin, 'https://api.open-meteo.com');
  assert.equal(url.pathname, '/v1/forecast');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    latitude: '0', longitude: '-180',
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,snowfall,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum', timezone: 'auto'
  });
  assert.deepEqual(f.classifyWeatherCode(777), { physicalMatch: 'Cloudy', physicalCond: 'Cloudy / Overcast' });
  assertReleased(f);
});

for (const [name, data] of [
  ['null', null], ['array', []], ['provider error', { error: true, ...forecast }],
  ['absent current', {}], ['array current', { current: [] }], ['null current', { current: null }],
  ['string temperature', { current: { ...forecast.current, temperature_2m: '22' } }],
  ['non-finite temperature', { current: { ...forecast.current, temperature_2m: Infinity } }],
  ['missing weather code', { current: { temperature_2m: 22 } }],
  ['non-finite code', { current: { ...forecast.current, weather_code: NaN } }]
]) {
  test(`malformed forecast ${name} rejects before cache admission`, async () => {
    const f = fixture(async () => ok(data));
    await assert.rejects(f.fetchWeatherForecast(12, 34), /Invalid Open-Meteo forecast/);
    assert.equal(f.calls.length, 1); assertReleased(f);
  });
}

for (const [name, fetchImpl, failure] of [
  ['HTTP denial', async () => ({ ok: false, status: 503, json: () => assert.fail('Denied body read') }), /status 503/],
  ['transport rejection', async () => { throw new Error('Fixture transport failure'); }, /Fixture transport failure/],
  ['malformed JSON', async () => ({ ok: true, json: async () => { throw new SyntaxError('Fixture bad JSON'); } }), /Fixture bad JSON/],
  ['null rejection', async () => { throw null; }, value => value === null]
]) {
  test(`forecast ${name} cleans resources; next existing request recovers without retry`, async () => {
    let failed = true;
    const f = fixture((...args) => failed ? fetchImpl(...args) : ok(forecast));
    await assert.rejects(f.fetchWeatherForecast(12, 34), failure);
    assert.equal(f.calls.length, 1); assertReleased(f);
    failed = false;
    assert.deepEqual(await f.fetchWeatherForecast(12, 34), { ...forecast, daily: { time: [], temperature_2m_max: [], temperature_2m_min: [], weather_code: [] } });
    assert.equal(f.calls.length, 2); assertReleased(f);
  });
}

for (const timeoutMs of [0, -1, NaN, Infinity]) {
  test(`invalid internal forecast deadline ${timeoutMs} retains finite default`, async () => {
    const f = fixture(async () => ok(forecast));
    const result = f.fetchWeatherForecast(12, 34, { timeoutMs });
    assert.equal([...f.timers.values()][0].ms, 5000);
    await result; assertReleased(f);
  });
}

test('deadline negative control fails settlement oracle for an abort-ignoring body, then cleans up', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const disabled = source.replace('return await Promise.race([lookup(), deadline]);',
    'return await Promise.race([lookup(), deadline.catch(() => new Promise(() => {}))]);');
  assert.notEqual(disabled, source);
  const f = fixture(async () => ({ ok: true, json: () => pending }), false, disabled);
  let settled = false;
  const result = f.fetchWeatherForecast(12, 34).finally(() => { settled = true; });
  await flush(); f.expire(); await flush();
  assert.throws(() => assert.equal(settled, true), assert.AssertionError, 'disabled deadline must fail prompt-settlement oracle');
  release(forecast); await result; assertReleased(f);
});

test('late non-cooperative forecast success never publishes after timeout; next trigger recovers', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let slow = true;
  const f = fixture(async () => ({ ok: true, json: () => slow ? pending : Promise.resolve(forecast) }));
  const prior = { location: fallback, current: forecast.current, daily: forecast.daily }, physical = { temp: 22, weatherMatch: 'Rainy' };
  let cache = prior, broadcasts = 0;
  const state = { autoLocation: false, manualLocation: fallback, physicalWeather: physical };
  const runtime = createEnvironmentRefreshRuntime({
    state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
    resolveActiveLocation: f.resolveActiveLocation, fetchWeatherForecast: f.fetchWeatherForecast,
    classifyWeatherCode: f.classifyWeatherCode, setWeatherData: value => { cache = value; },
    broadcastStateSync: () => { broadcasts += 1; }, log: { log() {}, error() {} }
  });
  const result = runtime.updateServerWeather();
  await flush(); f.expire(); assert.equal(await result, null);
  assert.equal(cache, prior); assert.equal(state.physicalWeather, physical); assert.equal(broadcasts, 0);
  release(forecast); await flush();
  assert.equal(cache, prior); assert.equal(broadcasts, 0); assertReleased(f);
  slow = false;
  assert.ok(await runtime.updateServerWeather());
  assert.equal(broadcasts, 1); assertReleased(f);
});

for (const stage of ['headers', 'body']) {
  test(`native forecast ${stage} stall aborts the actual connection and leaves no timer`, { timeout: 3000 }, async t => {
    let entered, closed;
    const requested = new Promise(resolve => { entered = resolve; });
    const disconnected = new Promise(resolve => { closed = resolve; });
    const server = http.createServer((req, res) => {
      if (req.url === '/ready') return res.end('ready');
      // Install close observation before the request can time out.
      res.once('close', closed);
      if (stage === 'body') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); }
      entered();
    });
    t.after(async () => {
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections(); await stopped;
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    await (await fetch(origin + '/ready')).text();
    const f = fixture((_url, options) => fetch(origin + '/forecast', options), true);
    const result = f.fetchWeatherForecast(12, 34, { timeoutMs: 500 });
    const rejected = assert.rejects(result, /forecast deadline exceeded/);
    await Promise.race([requested, result.then(() => assert.fail('Unexpected success'), () => assert.fail('Timeout before request arrival'))]);
    await rejected; await disconnected; assertReleased(f);
  });
}

for (const consumer of ['periodic', 'route']) {
  test(`${consumer} rejects a selection changed during location resolution before fetching`, async () => {
    const state = { autoLocation: false, manualLocation: { ...fallback } };
    const effects = [];
    const resolveLocation = async () => { state.manualLocation.city = 'Changed label'; return fallback; };
    const fetchWeather = async () => { effects.push('fetch'); return forecast; };
    if (consumer === 'periodic') {
      const runtime = createEnvironmentRefreshRuntime({
        state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
        resolveActiveLocation: resolveLocation, fetchWeatherForecast: fetchWeather,
        classifyWeatherCode: () => assert.fail('Unexpected classification'),
        setWeatherData: () => effects.push('cache'), broadcastStateSync: () => effects.push('broadcast'),
        log: { log() {}, error() {} }
      });
      assert.equal(await runtime.updateServerWeather(), null);
    } else {
      const { createRequire } = require('node:module'), path = require('node:path');
      const filename = path.resolve(__dirname, '../routes.js'), nativeRequire = createRequire(filename), moduleFixture = { exports: {} };
      compileFunction(readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(
        moduleFixture, name => ['./services/weather.js', './services/googlePhotos.js'].includes(name) ? {} : nativeRequire(name));
      let weatherHandler;
      const app = Object.fromEntries(['get', 'head', 'post', 'patch', 'delete'].map(method => [method, (url, handler) => {
        if (method === 'get' && url === '/api/weather') weatherHandler = handler;
      }]));
      moduleFixture.exports({ app, state, collections: {}, getWeatherData: () => null, setWeatherData: () => effects.push('cache'),
        resolveWeatherLocation: resolveLocation, fetchWeather });
      const result = {};
      const response = { status(value) { result.status = value; return response; }, json(value) { result.body = value; } };
      await weatherHandler({}, response);
      assert.equal(result.status, 500); assert.match(result.body.message, /location changed/);
    }
    assert.deepEqual(effects, []);
  });
}

test('unrelated state edits and identity replacement do not discard a same-selection forecast', async () => {
  const state = { autoLocation: false, manualLocation: { ...fallback } };
  const effects = [];
  const runtime = createEnvironmentRefreshRuntime({
    state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
    resolveActiveLocation: async () => {
      state.manualLocation = { ...fallback };
      state.theme = 'Other';
      return fallback;
    },
    fetchWeatherForecast: async () => forecast,
    classifyWeatherCode: () => ({ physicalMatch: 'Rainy', physicalCond: 'Rainy / Stormy' }),
    setWeatherData: () => effects.push('cache'), broadcastStateSync: () => effects.push('broadcast'),
    log: { log() {}, error() {} }
  });
  assert.ok(await runtime.updateServerWeather());
  assert.deepEqual(effects, ['cache', 'broadcast']);
});

for (const [name, response] of [
  ['HTTP', async () => ({ ok: false, status: 503 })],
  ['JSON', async () => ({ ok: true, json: async () => { throw new SyntaxError('Fixture malformed JSON'); } })],
  ['current validation', async () => ok({ current: { temperature_2m: NaN, weather_code: 61 } })],
  ['transport', async () => { throw new Error('Fixture offline'); }]
]) {
  test(`periodic ${name} failure preserves cache/physical state and next trigger recovers`, async () => {
    let fail = true;
    const f = fixture((...args) => fail ? response(...args) : ok(forecast));
    const prior = { location: fallback, current: forecast.current, daily: forecast.daily };
    const physical = { temp: 22, condition: 'Rainy / Stormy', weatherMatch: 'Rainy' };
    const state = { autoLocation: false, manualLocation: fallback, physicalWeather: physical };
    let cache = prior, broadcasts = 0;
    const errors = [];
    const runtime = createEnvironmentRefreshRuntime({
      state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
      resolveActiveLocation: f.resolveActiveLocation, fetchWeatherForecast: f.fetchWeatherForecast,
      classifyWeatherCode: f.classifyWeatherCode, setWeatherData: value => { cache = value; },
      broadcastStateSync: () => { broadcasts += 1; }, log: { log() {}, error: (...args) => errors.push(args) }
    });
    assert.equal(await runtime.updateServerWeather(), null);
    assert.equal(cache, prior); assert.equal(state.physicalWeather, physical);
    assert.equal(broadcasts, 0); assert.equal(errors.length, 1); assertReleased(f);
    fail = false;
    assert.ok(await runtime.updateServerWeather());
    assert.notEqual(cache, prior); assert.equal(broadcasts, 1); assertReleased(f);
  });
}

test('classification failure cannot partially replace an otherwise valid cached forecast', async () => {
  const prior = { marker: 'prior' }, physical = { marker: 'physical' };
  const state = { physicalWeather: physical }, effects = [];
  let cache = prior;
  const runtime = createEnvironmentRefreshRuntime({
    state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
    resolveActiveLocation: async () => fallback, fetchWeatherForecast: async () => forecast,
    classifyWeatherCode: () => { throw new Error('Fixture projection failure'); },
    setWeatherData: value => { cache = value; effects.push('cache'); }, broadcastStateSync: () => effects.push('broadcast'),
    log: { log() {}, error() {} }
  });
  assert.equal(await runtime.updateServerWeather(), null);
  assert.equal(state.physicalWeather, physical); assert.equal(cache, prior); assert.deepEqual(effects, []);
});

const dailyColumns = ['time', 'temperature_2m_max', 'temperature_2m_min', 'weather_code'];
const dailyFixture = () => ({
  time: ['2024-02-28', '2024-02-29', '2024-03-01', '2024-03-02', '2024-03-03'],
  temperature_2m_max: [0, 0, -2, 4, 8], temperature_2m_min: [-3, -5, -8, 0, 2],
  weather_code: [0, 777, 71, 95, 1], precipitation_sum: [0, 1, 2, 3, 4]
});
const displayProjection = async daily => (await import('../../client/src/state/environmentHistory.js')).projectForecastDays(daily);
const emptyDaily = { time: [], temperature_2m_max: [], temperature_2m_min: [], weather_code: [] };
const malformedDaily = [undefined, null, [], 'legacy', 4, {}, { time: '2024-02-29' }, { time: ['2024-02-28', '2024-02-29'] }];
for (const [index, daily] of malformedDaily.entries()) {
  test(`unusable daily shape${index} preserves current but admits no invented daily values`, async () => {
    const input = { current: Object.freeze({ temperature_2m: -2, weather_code: 777 }), daily };
    const saved = structuredClone(input), f = fixture(async () => ok(input));
    const result = await f.fetchWeatherForecast(12, 34);
    assert.equal(result.current, input.current); assert.deepEqual(input, saved);
    assert.deepEqual(await displayProjection(result.daily), []);
    assert.deepEqual(await displayProjection(daily), []);
    if (!Array.isArray(daily?.time)) assert.deepEqual(result.daily, emptyDaily);
    assertReleased(f);
  });
}

for (const [column, invalid] of [
  ['time', '2024-02-30'], ['time', '2023-02-29'], ['time', '2024-13-01'], ['time', '2024-2-01'],
  ['time', '2024-02-29T00:00:00Z'], ['time', ''], ['time', null], ['time', 1],
  ...['temperature_2m_max', 'temperature_2m_min', 'weather_code'].flatMap(key => [null, undefined, '0', false, NaN, Infinity, -Infinity].map(value => [key, value]))
]) {
  test(`daily row rejects ${column}=${String(invalid)} without shifting any other slot`, async () => {
    const daily = dailyFixture(); daily[column][1] = invalid;
    const before = structuredClone(daily), normalized = fixture().projectDailyForecast(daily);
    dailyColumns.forEach(key => {
      assert.equal(normalized[key][1], null);
      assert.equal(normalized[key][0], daily[key][0]); assert.equal(normalized[key][2], daily[key][2]);
      assert.equal(normalized[key].length, daily.time.length);
    });
    assert.deepEqual(daily, before); assert.deepEqual(fixture().projectDailyForecast(normalized), normalized);
    assert.deepEqual(await displayProjection(normalized), await displayProjection(daily));
    assert.deepEqual((await displayProjection(normalized)).map(row => row.time), ['2024-03-01', '2024-03-02']);
  });
}

test('daily aligned holes/short columns and inverted ranges stay unavailable, not coerced or compacted', async () => {
  const daily = dailyFixture(); delete daily.time[0]; daily.temperature_2m_max.length = 3;
  daily.temperature_2m_min[2] = 99;
  const normalized = fixture().projectDailyForecast(daily);
  dailyColumns.forEach(key => assert.deepEqual(normalized[key].map(value => value === null), [true, false, true, true, true]));
  assert.deepEqual(await displayProjection(normalized), [{ time: '2024-02-29', maximum: 0, minimum: -5, code: 777 }]);
  assert.deepEqual(await displayProjection(daily), await displayProjection(normalized));
});

test('valid daily data is immutable, retains zero/negative/unknown WMO and skips slot zero before filtering', async () => {
  const daily = Object.freeze(Object.fromEntries(Object.entries(dailyFixture()).map(([key, value]) => [key, Object.freeze(value)])));
  const normalized = fixture().projectDailyForecast(daily);
  assert.deepEqual(normalized, daily); assert.notEqual(normalized, daily); assert.equal(normalized.precipitation_sum, daily.precipitation_sum);
  const rows = await displayProjection(daily);
  assert.deepEqual(rows.map(row => row.time), ['2024-02-29', '2024-03-01', '2024-03-02']);
  assert.deepEqual(rows[0], { time: '2024-02-29', maximum: 0, minimum: -5, code: 777 });
  const brokenFirst = { ...daily, time: ['invalid', ...daily.time.slice(1)] };
  assert.deepEqual(await displayProjection(fixture().projectDailyForecast(brokenFirst)), rows);
});

// Real HTTP route + periodic owner, closed local provider; never the production daemon.
async function dailyHttpFixture(t, serviceSource = source) {
  const express = require('express'), { createRequire } = require('node:module'), path = require('node:path');
  const app = express(), server = http.createServer(app);
  let payload, cache = null, providerCalls = 0, broadcasts = 0;
  const state = { autoLocation: false, manualLocation: fallback };
  app.get('/fixture-provider', (_req, res) => { providerCalls++; res.json(payload); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { const stopped = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await stopped; });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const f = fixture((_url, options) => fetch(origin + '/fixture-provider', options), true, serviceSource);
  const filename = path.resolve(__dirname, '../routes.js'), nativeRequire = createRequire(filename), routes = { exports: {} };
  compileFunction(readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(routes,
    name => ['./services/weather.js', './services/googlePhotos.js'].includes(name) ? {} : nativeRequire(name));
  const setWeatherData = value => { cache = value; };
  routes.exports({ app, state, collections: {}, getWeatherData: () => cache, setWeatherData,
    resolveWeatherLocation: f.resolveActiveLocation, fetchWeather: f.fetchWeatherForecast });
  const runtime = createEnvironmentRefreshRuntime({ state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
    resolveActiveLocation: f.resolveActiveLocation, fetchWeatherForecast: f.fetchWeatherForecast,
    classifyWeatherCode: f.classifyWeatherCode, setWeatherData, broadcastStateSync: () => { broadcasts++; }, log: { log() {}, error() {} } });
  return { f, state, runtime, get cache() { return cache; }, get broadcasts() { return broadcasts; }, get providerCalls() { return providerCalls; },
    setPayload(value) { payload = value; cache = null; }, read: async () => {
      const response = await fetch(origin + '/api/weather'); return { status: response.status, body: await response.json() };
    } };
}

for (const consumer of ['route', 'periodic']) {
  test(`${consumer} actual HTTP admits partial/all-unavailable daily, preserves current and recovers valid rows`, async t => {
    const h = await dailyHttpFixture(t);
    const partial = dailyFixture(); partial.time[0] = 'invalid'; partial.temperature_2m_max[2] = null;
    const partialExpected = { ...partial, time: [null,'2024-02-29',null,'2024-03-02','2024-03-03'],
      temperature_2m_max: [null,0,null,4,8], temperature_2m_min: [null,-5,null,0,2], weather_code: [null,777,null,95,1] };
    const shapes = [...malformedDaily.map(daily => ({ daily, expected: Array.isArray(daily?.time)
      ? {time:[null,null],temperature_2m_max:[null,null],temperature_2m_min:[null,null],weather_code:[null,null]} : emptyDaily })),
      {daily:partial,expected:partialExpected},{daily:dailyFixture(),expected:dailyFixture()}];
    for (const {daily,expected} of shapes) {
      h.setPayload({ current: { temperature_2m: 0, weather_code: 777 }, daily });
      if (consumer === 'periodic') {
        assert.ok(await h.runtime.updateServerWeather());
        assert.deepEqual(h.state.physicalWeather, { temp: 0, condition: 'Cloudy / Overcast', weatherMatch: 'Cloudy' });
      }
      const { status, body } = await h.read(); assert.equal(status, 200);
      assert.equal(body.current.temperature_2m, 0); assert.equal(body.current.weather_code, 777);
      assert.deepEqual(body.daily, expected);
      assert.deepEqual(await displayProjection(body.daily), await displayProjection(daily));
      assert.equal(h.cache.current.temperature_2m, 0); assertReleased(h.f);
    }
    assert.equal(h.providerCalls, shapes.length, 'Cache GET must not query the provider again');
    assert.equal(h.broadcasts, consumer === 'periodic' ? shapes.length : 0);
  });
  test(`${consumer} sanitizer-disabled negative control fails actual cache daily oracle`, async t => {
    const disabled = source.replace('daily: projectDailyForecast(record.daily)', 'daily: record.daily'); assert.notEqual(disabled, source);
    const h = await dailyHttpFixture(t, disabled), daily = { time: ['2024-02-28', '2024-02-29'] };
    h.setPayload({ current: { temperature_2m: 0, weather_code: 777 }, daily });
    if (consumer === 'periodic') await h.runtime.updateServerWeather();
    const result = await h.read(); assert.equal(result.status, 200);
    assert.throws(() => assert.deepEqual(result.body.daily, {time:[null,null],temperature_2m_max:[null,null],temperature_2m_min:[null,null],weather_code:[null,null]}), assert.AssertionError);
    assertReleased(h.f);
  });
}


// News shares this existing environment-refresh owner, not a provider-facing test.
const newsQuiet = {log(){},warn(){},error(){}};
const { analyzeNewsRss } = require('./sentiment.js');
const newsXml = title => `<rss><channel><title>Google News</title><item><title>${title}</title></item></channel></rss>`;
const newsDeferred = () => { let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject}; };

test('news runtime distinguishes cold/neutral, retains actual last-good time through invalid data and recovers', async () => {
  const state={newsSentiment:{status:'unobserved',score:0,label:'Overcast / Calm',weatherMatch:'Cloudy',headlinesCount:0}};
  let value=null,clock=10000;const snapshots=[];
  const runtime=createEnvironmentRefreshRuntime({state,collections:{},activeFeedRuntime:{},jsonPath:'unused',analyzeSentiment:analyzeNewsRss,
    readNewsRss:async()=>{if(value instanceof Error)throw value;return value;},now:()=>clock,log:newsQuiet,
    broadcastStateSync:()=>snapshots.push(structuredClone(state.newsSentiment))});
  assert.equal(await runtime.updateNewsSentiment(),null);assert.equal(state.newsSentiment.status,'unavailable');assert.equal(state.newsSentiment.observedAt,undefined);
  value=newsXml('Municipal report published');await runtime.updateNewsSentiment();
  assert.equal(state.newsSentiment.score,0);assert.equal(state.newsSentiment.headlinesCount,1);assert.equal(state.newsSentiment.status,'ready');
  clock=20000;await runtime.updateNewsSentiment();assert.equal(state.newsSentiment.observedAt,new Date(20000).toISOString());
  const valid={...state.newsSentiment};
  for(const bad of [null,'<html><title>Peace</title></html>','<rss><channel><title>Google News</title></channel></rss>',new Error('unavailable')]){
    value=bad;clock+=10000;assert.equal(await runtime.updateNewsSentiment(),null);
    assert.deepEqual(state.newsSentiment,{...valid,status:'unavailable'});
  }
  value=newsXml('Peace and Innovation');await runtime.updateNewsSentiment();assert.equal(state.newsSentiment.weatherMatch,'Sunny');assert.equal(state.newsSentiment.status,'ready');
  const {buildDomainState,buildSnapshot}=require('../domain/snapshot.js');
  const delivered=buildSnapshot(buildDomainState(state,{}));assert.deepEqual(delivered.newsSentiment,state.newsSentiment);
  assert.equal(snapshots.length,8);
});

const newsFeed = content => `<rss version="2.0"><channel><title>Google News</title><link>https://fixture.example.test/news</link><description>Fixture feed</description>${content}</channel></rss>`;
const fakeNewsItem = '<item><title>Crisis and conflict</title></item>';
const metadataNamespace = 'urn:fixture:metadata';
const namespaceNewsFeed = content => newsFeed(content).replace('<rss version="2.0">', `<rss version="2.0" xmlns:n="${metadataNamespace}" xmlns:media="http://search.yahoo.com/mrss/">`);
const prefixedNewsMetadata = '<n:item><n:title>Crisis and conflict</n:title></n:item>';
const defaultNewsMetadata = `<item xmlns="${metadataNamespace}"><title>Crisis and conflict</title></item>`;
const nonHeadlineFeeds = [
  newsFeed(`<!-- ${fakeNewsItem} -->`),
  newsFeed(`<description><![CDATA[Documentation: ${fakeNewsItem}]]></description>`),
  newsFeed('<item><description><title>Crisis and conflict</title></description></item>'),
  newsFeed(`<metadata>${fakeNewsItem}</metadata>`),
  newsFeed(`<item><description><![CDATA[${fakeNewsItem}]]></description></item>`),
  namespaceNewsFeed(prefixedNewsMetadata),
  namespaceNewsFeed(defaultNewsMetadata),
  namespaceNewsFeed('<item><n:title>Crisis and conflict</n:title></item>'),
  namespaceNewsFeed(`<item><title xmlns="${metadataNamespace}">Crisis and conflict</title></item>`),
  `<rss xmlns="${metadataNamespace}"><channel>${fakeNewsItem}</channel></rss>`,
  `<rss><channel xmlns="${metadataNamespace}">${fakeNewsItem}</channel></rss>`,
  namespaceNewsFeed(`<item xmlns="${metadataNamespace}"><title xmlns="">Crisis and conflict</title></item>`),
  namespaceNewsFeed(`<metadata xmlns="${metadataNamespace}"><item xmlns=""><title>Crisis and conflict</title></item></metadata>`)
];

for (const retained of [false, true]) test(`news RSS structure never promotes non-headline data in ${retained ? 'retained' : 'cold'} runtime`, async () => {
  const { createNewsRssFetcher } = require('../runtime/environmentRefresh.js');
  const state = { newsSentiment: { status: 'unobserved', score: 0, label: 'Overcast / Calm', weatherMatch: 'Cloudy', headlinesCount: 0 } };
  let body = newsXml('<![CDATA[Peace and Innovation]]>'), clock = 1000;
  const snapshots = [], signals = [];
  const readNewsRss = createNewsRssFetcher({ log: newsQuiet, fetchImpl: async (_url, { signal }) => {
    signals.push(signal);
    return { ok: true, text: async () => body };
  } });
  const runtime = createEnvironmentRefreshRuntime({ state, collections: {}, activeFeedRuntime: {}, jsonPath: 'unused',
    analyzeSentiment: analyzeNewsRss, readNewsRss, now: () => clock, log: newsQuiet,
    broadcastStateSync: () => snapshots.push(structuredClone(state.newsSentiment)) });
  if (retained) {
    await runtime.updateNewsSentiment();
    assert.equal(state.newsSentiment.weatherMatch, 'Sunny');
    assert.equal(state.newsSentiment.score, 0.667);
  }
  const previous = { ...state.newsSentiment };
  for (const invalid of nonHeadlineFeeds) {
    body = invalid;
    clock += 1000;
    assert.equal(await runtime.updateNewsSentiment(), null, invalid);
    assert.deepEqual(state.newsSentiment, { ...previous, status: 'unavailable' });
    assert.deepEqual(snapshots.at(-1), state.newsSentiment);
  }
  // One real title among comments, description CDATA and nested metadata is one observation.
  body = newsFeed(`<!-- ${fakeNewsItem} --><description><![CDATA[${fakeNewsItem}]]></description><metadata>${fakeNewsItem}</metadata><item><description><title>War</title></description><title>Peace <![CDATA[and Innovation]]><!-- conflict --></title></item>`);
  clock += 1000;
  await runtime.updateNewsSentiment();
  assert.deepEqual(state.newsSentiment, { score: 0.667, headlinesCount: 1, label: 'Sunny / Hopeful', weatherMatch: 'Sunny', status: 'ready', observedAt: new Date(clock).toISOString() });
  body = namespaceNewsFeed(`${prefixedNewsMetadata}${defaultNewsMetadata}<item><title>Municipal report published</title></item>`);
  clock += 1000;
  await runtime.updateNewsSentiment();
  assert.deepEqual(state.newsSentiment, { score: 0, headlinesCount: 1, label: 'Overcast / Calm', weatherMatch: 'Cloudy', status: 'ready', observedAt: new Date(clock).toISOString() });
  body = namespaceNewsFeed(`<item xmlns=""><n:title>Conflict</n:title><title xmlns="${metadataNamespace}">Conflict</title><title><![CDATA[Peace and Innovation]]></title><media:content url="https://fixture.example.test/media"/></item>`);
  clock += 1000;
  await runtime.updateNewsSentiment();
  assert.deepEqual(state.newsSentiment, { score: 0.667, headlinesCount: 1, label: 'Sunny / Hopeful', weatherMatch: 'Sunny', status: 'ready', observedAt: new Date(clock).toISOString() });
  body = newsXml('<![CDATA[Municipal report published]]>');
  clock += 1000;
  await runtime.updateNewsSentiment();
  assert.equal(state.newsSentiment.score, 0);
  assert.equal(state.newsSentiment.headlinesCount, 1);
  assert.equal(state.newsSentiment.status, 'ready');
  assert.equal(state.newsSentiment.observedAt, new Date(clock).toISOString());
  assert(signals.every(signal => signal.aborted), 'Every fake fetch releases its controller');
  assert.equal(snapshots.length, nonHeadlineFeeds.length + 4 + Number(retained));
});

test('newest news attempt owns publication, including newer failure and stopped/legacy calls', async () => {
  let next=newsDeferred(),active=true,calls=0;const state={newsSentiment:{weatherMatch:'Cloudy'}};const events=[];
  const runtime=createEnvironmentRefreshRuntime({state,collections:{},activeFeedRuntime:{},jsonPath:'unused',analyzeSentiment:analyzeNewsRss,
    readNewsRss:()=>{calls++;return next.promise;},isActive:()=>active,log:newsQuiet,now:()=>1000,broadcastStateSync:()=>events.push(structuredClone(state.newsSentiment))});
  const old=next,a=runtime.updateNewsSentiment();next=newsDeferred();const fresh=runtime.updateNewsSentiment();next.resolve(newsXml('Crisis and conflict'));await fresh;
  old.resolve(newsXml('Peace and Innovation'));assert.equal(await a,null);assert.equal(state.newsSentiment.weatherMatch,'Rainy');assert.equal(events.length,1);
  next=newsDeferred();const late=next,b=runtime.updateNewsSentiment();next=newsDeferred();const failure=runtime.updateNewsSentiment();next.resolve(null);await failure;
  late.reject(new Error('obsolete failure'));await b;assert.equal(events.length,2);assert.equal(state.newsSentiment.weatherMatch,'Rainy');assert.equal(state.newsSentiment.status,'unavailable');
  next=newsDeferred();const stopped=runtime.updateNewsSentiment();active=false;next.resolve(newsXml('Peace'));assert.equal(await stopped,null);assert.equal(events.length,2);
  const before=calls;assert.equal(await runtime.updateNewsSentiment(),null);assert.equal(calls,before);
});

function newsFetchFixture(fetchImpl) {
  const module={exports:{}},timers=new Map();
  const file=require('node:path').join(__dirname,'../runtime/environmentRefresh.js');
  const nativeRequire=require('node:module').createRequire(file);
  compileFunction(readFileSync(file,'utf8'),['module','require','fetch','AbortController','setTimeout','clearTimeout'],{filename:file})(
    module,nativeRequire,()=>{throw new Error('No external fetch permitted');},AbortController,
    (callback,ms)=>{const handle={};timers.set(handle,{callback,ms});return handle;},handle=>timers.delete(handle));
  return {timers,read:module.exports.createNewsRssFetcher({fetchImpl,log:newsQuiet})};
}
for(const stage of ['fetch','body'])test(`news whole fetch/body deadline settles abort-ignoring ${stage} and fresh recovery`,async()=>{
  let blocked=newsDeferred(),signal;let good=false;
  const f=newsFetchFixture(async(_url,options)=>{signal=options.signal;return good?{ok:true,text:async()=>newsXml('Peace')}
    :stage==='fetch'?blocked.promise:{ok:true,text:()=>blocked.promise};});
  const pending=f.read();await flush();assert.equal(f.timers.size,1);const timer=[...f.timers.values()][0];assert.equal(timer.ms,5000);
  const rejected=assert.rejects(pending,/News RSS deadline/);timer.callback();await rejected;assert(signal.aborted);assert.equal(f.timers.size,0);
  blocked.resolve(stage==='fetch'?{ok:true,text:async()=>newsXml('Conflict')}:newsXml('Conflict'));await flush();
  good=true;assert.equal(await f.read(),newsXml('Peace'));assert.equal(f.timers.size,0);assert(signal.aborted);
});
test('news non-OK never consumes body; rejected fetch/body always releases its deadline',async()=>{
  let mode='status';const f=newsFetchFixture(async()=>{
    if(mode==='fetch')throw new Error('fetch refused');
    return {ok:mode!=='status',text:async()=>{throw new Error('body refused');}};
  });
  assert.equal(await f.read(),null);assert.equal(f.timers.size,0);
  for(const bad of ['fetch','body']){mode=bad;await assert.rejects(f.read(),/refused/);assert.equal(f.timers.size,0);}
});
for(const stage of ['headers','body'])test(`native news request bounds stalled ${stage} without provider traffic`,{timeout:3000},async t=>{
  const {createNewsRssFetcher}=require('../runtime/environmentRefresh.js');let arrived;const requested=new Promise(resolve=>arrived=resolve);
  const server=http.createServer((request,response)=>{
    if(request.url==='/ready')return response.end('ready');
    if(stage==='body'){response.writeHead(200,{'Content-Type':'application/rss+xml'});response.write('<rss>');}arrived();
  });
  t.after(async()=>{const closed=new Promise(resolve=>server.close(resolve));server.closeAllConnections();await closed;});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+server.address().port;
  await(await fetch(url+'/ready')).text();const read=createNewsRssFetcher({url:url+'/fixture',timeoutMs:500,log:newsQuiet});
  const pending=read();const rejected=assert.rejects(pending,/deadline/i);await Promise.race([requested,pending]);await rejected;
});
