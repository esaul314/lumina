// @ts-check

/**
 * The environment response is intentionally structural: the client only
 * needs these fields for presentation and leaves adapter-specific readings
 * opaque to this module.
 *
 * @typedef {object} EnvironmentStatusSnapshot
 * @property {Record<string, string>=} units
 * @property {string|null=} observedAt
 * @property {boolean=} enabled
 * @property {boolean=} stale
 * @property {Record<string, unknown>|null=} indoor
 */

/** @typedef {{label: string, color: string}} EnvironmentStatus */

/**
 * Format a numeric metric without allowing malformed or missing sensor data
 * to leak into the view.
 *
 * @param {unknown} value
 * @param {string} [suffix='']
 * @returns {string}
 */
export const formatEnvironmentMetric = (value, suffix = '') => {
  if (value === null || value === undefined || value === '') return '—';
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? `${numericValue.toFixed(1)}${suffix}` : '—';
};

/**
 * Convert a Celsius reading into the requested display unit.
 *
 * @param {unknown} value
 * @param {string} [unit='C']
 * @returns {number|null}
 */
export const convertTemperature = (value, unit = 'C') => {
  if (value == null || typeof value === 'boolean' || value === '') return null;
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return null;
  return unit === 'F' ? (numericValue * 9) / 5 + 32 : numericValue;
};

/**
 * Convert an hPa reading into the requested display unit.
 *
 * @param {unknown} value
 * @param {string} [unit='hPa']
 * @returns {number|null}
 */
export const convertPressure = (value, unit = 'hPa') => {
  if (value == null || typeof value === 'boolean' || value === '') return null;
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return null;
  return unit === 'inHg' ? numericValue / 33.8638866667 : numericValue;
};

export const UNIT_FIELDS = [
  ['temperature', 'Temperature', ['C', 'F']],
  ['pressure', 'Pressure', ['hPa', 'inHg']],
  ['wind', 'Wind', ['km/h', 'm/s', 'mph']],
  ['rain', 'Rain', ['mm', 'in']],
  ['light', 'Light', ['lux', 'W/m²']]
];

export const DEFAULT_ENVIRONMENT_DEVICE = Object.freeze({
  name: 'New sensor device',
  adapterId: 'ecowitt-local-http',
  baseUrl: '',
  pollIntervalMs: 60_000,
  timeoutMs: 3_000
});

const slugifyDeviceId = value => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '')
  .slice(0, 48);

export const createEnvironmentDeviceId = (name, devices = []) => {
  const base = slugifyDeviceId(name) || 'sensor-device';
  const usedIds = new Set(devices.map(({ id }) => id));
  return [base, ...Array.from({ length: usedIds.size + 1 }, (_, index) => `${base}-${index + 1}`)]
    .find(candidate => !usedIds.has(candidate));
};

export const normalizeEnvironmentSettingsDraft = (settings = {}) => ({
  ...settings,
  activeDeviceId: settings.activeDeviceId ?? null,
  devices: Array.isArray(settings.devices) ? settings.devices.map(device => ({ ...device })) : [],
  units: { ...(settings.units || {}) }
});

export const createEnvironmentDevice = (settings, overrides = {}) => ({
  ...DEFAULT_ENVIRONMENT_DEVICE,
  ...overrides,
  id: createEnvironmentDeviceId(
    overrides.name || DEFAULT_ENVIRONMENT_DEVICE.name,
    settings.devices
  )
});

export const getActiveEnvironmentDevice = settings => (
  settings.devices.find(({ id }) => id === settings.activeDeviceId) || null
);

export const upsertEnvironmentDevice = (settings, device) => ({
  ...settings,
  devices: settings.devices.some(({ id }) => id === device.id)
    ? settings.devices.map(current => current.id === device.id ? { ...current, ...device } : current)
    : [...settings.devices, device]
});

export const removeEnvironmentDevice = (settings, deviceId) => ({
  ...settings,
  activeDeviceId: settings.activeDeviceId === deviceId ? null : settings.activeDeviceId,
  devices: settings.devices.filter(({ id }) => id !== deviceId)
});

export const selectEnvironmentDevice = (settings, deviceId) => ({
  ...settings,
  activeDeviceId: settings.devices.some(({ id }) => id === deviceId) ? deviceId : null
});

export const parseEnvironmentSettingsJson = (value) => {
  try {
    const parsed = JSON.parse(value);
    const validDevices = Array.isArray(parsed?.devices) && parsed.devices.every((device, index, devices) => (
      device && typeof device === 'object' && !Array.isArray(device)
      && typeof device.id === 'string' && device.id.length > 0
      && createEnvironmentDeviceId(device.id, devices.slice(0, index)) === device.id
    ));
    const validUnits = parsed?.units === undefined || (parsed.units && typeof parsed.units === 'object'
      && !Array.isArray(parsed.units) && UNIT_FIELDS.every(([key]) => parsed.units[key] === undefined || typeof parsed.units[key] === 'string'));
    const validActive = parsed?.activeDeviceId === null
      || validDevices && parsed.devices.some(device => device.id === parsed.activeDeviceId);
    return validDevices && validUnits && validActive
      ? { valid: true, value: parsed }
      : { valid: false, error: 'Configuration JSON must include a valid device catalogue and active selection.' };
  } catch (error) {
    return { valid: false, error: `Invalid configuration JSON: ${error.message}` };
  }
};

/**
 * Format a persisted observation timestamp for the operator views.
 *
 * @param {unknown} value
 * @returns {string}
 */
export const formatEnvironmentTimestamp = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'No reading yet' : date.toLocaleString([], {
    dateStyle: 'medium',
    timeStyle: 'short'
  });
};

/**
 * Project an environment response into the small status vocabulary shared by
 * the TV and remote presentations.
 *
 * @param {EnvironmentStatusSnapshot|null|undefined} environment
 * @returns {EnvironmentStatus}
 */
export const getEnvironmentStatus = (environment) => {
  if (!environment) return { label: 'Backend unavailable', color: '#ef4444' };
  if (!environment.enabled) return { label: 'Not configured', color: '#94a3b8' };
  if (environment.stale) return { label: 'Stale fallback', color: '#f59e0b' };
  if (environment.indoor) return { label: 'Online', color: '#10b981' };
  return { label: 'Waiting for device', color: '#f59e0b' };
};

/**
 * Defensive legacy-response boundary: skip the provider's slot zero BEFORE
 * omitting unusable days. Do not shift today or backfill a later forecast slot.
 * @param {unknown} input
 * @returns {{time: string, maximum: number, minimum: number, code: number}[]}
 */
export const projectForecastDays = input => {
  const daily = /** @type {Record<string, unknown>} */ (
    input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  );
  return (Array.isArray(daily.time) ? daily.time : []).slice(1, 4).flatMap((time, offset) => {
    const index = offset + 1;
    const maximum = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[index] : undefined;
    const minimum = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[index] : undefined;
    const code = Array.isArray(daily.weather_code) ? daily.weather_code[index] : undefined;
    const validDate = typeof time === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(time)
      && Number.isFinite(Date.parse(time)) && new Date(time).toISOString().slice(0, 10) === time;
    return validDate && typeof maximum === 'number' && Number.isFinite(maximum)
      && typeof minimum === 'number' && Number.isFinite(minimum) && minimum <= maximum
      && typeof code === 'number' && Number.isFinite(code) ? [{ time, maximum, minimum, code }] : [];
  });
};


/** @typedef {{observedAt:string,temperatureC:number|null,humidityPercent:number|null,gapBefore:boolean}} IndoorSparkSample */
/** @param {unknown} value @returns {value is number} */
const finiteHistoryMetric = value => typeof value === 'number' && Number.isFinite(value);
/** @param {unknown} value @returns {value is IndoorSparkSample} */
const isIndoorSparkSample = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = /** @type {Record<string,unknown>} */ (value);
  return typeof row.observedAt === 'string' && Number.isFinite(Date.parse(row.observedAt)) && typeof row.gapBefore === 'boolean'
    && (row.temperatureC === null || finiteHistoryMetric(row.temperatureC))
    && (row.humidityPercent === null || finiteHistoryMetric(row.humidityPercent) && row.humidityPercent >= 0 && row.humidityPercent <= 100);
};

/** @param {any} series @param {IndoorSparkSample[]} samples @param {string} unit @param {number} start */
const projectIndoorSeries = (series, samples, unit, start) => {
  const finite = finiteHistoryMetric;
  const values = samples.map(row => {
    if (series.key !== 'temperature') return row.humidityPercent;
    return finite(row.temperatureC) ? convertTemperature(row.temperatureC, unit) : null;
  });
  const present = values.filter(finite);
  if (!present.length) return series;
  const minimum = Math.min(...present), maximum = Math.max(...present);
  const padding = minimum === maximum ? Math.max(0.5, Math.abs(minimum) * 0.01) : 0;
  const low = series.key === 'humidity' ? Math.max(0, minimum - padding) : minimum - padding;
  const high = series.key === 'humidity' ? Math.min(100, maximum + padding) : maximum + padding;
  const span = high - low;
  if (!finite(span) || span <= 0) return series;
  const segments = /** @type {Array<Array<{x:number,y:number}>>} */ ([]);
  let interrupted = true;
  samples.forEach((row, index) => {
    const value = values[index];
    const at = Date.parse(row.observedAt);
    if (!finite(value)) {
      interrupted = true;
      return;
    }
    const elapsed = index > 0 ? at - Date.parse(samples[index - 1].observedAt) : 0;
    const startsNewSegment = interrupted || row.gapBefore || elapsed > 5_400_000;
    if (startsNewSegment) segments.push([]);
    segments[segments.length - 1].push({
      x: 2 + (at - start) / 86_400_000 * 96,
      y: 26 - (value - low) / span * 24
    });
    interrupted = false;
  });
  const path = segments
    .filter(points => points.length > 1)
    .map(points => points.map((point, index) =>
      (index ? 'L' : 'M') + point.x.toFixed(2) + ',' + point.y.toFixed(2)
    ).join(' '))
    .join(' ');
  const singletons = segments.filter(points => points.length === 1).map(points => points[0]);
  const firstIndex = values.findIndex(finite);
  const lastIndex = values.length - 1 - [...values].reverse().findIndex(finite);

  return {
    ...series,
    scale: low.toFixed(1) + '–' + high.toFixed(1),
    count: present.length,
    path,
    singletons,
    observedRange: minimum.toFixed(1) + '–' + maximum.toFixed(1),
    firstAt: samples[firstIndex].observedAt,
    lastAt: samples[lastIndex].observedAt
  };
};

/** Strict bounded history presentation, separate from current-reading coercions.
 * Revalidate the existing UI clock/profile/location so an old response cannot
 * continue plotting after it becomes stale or its context changes.
 * @param {any} environment @param {any} weather @param {number} now */
const projectObservedIndoorSparkline = (environment, weather, now) => {
  const unit = environment?.units?.temperature === 'F' ? 'F' : 'C';
  const blankSeries = [{ key: 'temperature', label: 'T', unit: '°' + unit }, { key: 'humidity', label: 'H', unit: '%' }]
    .map(series => ({ ...series, scale: '—', path: '', singletons: /** @type {Array<{x:number,y:number}>} */ ([]), count: 0, observedRange: '—', firstAt: '', lastAt: '' }));
  /** @param {string} status */
  const unavailable = status => ({ status, series: blankSeries, endLabel: 'Observation', text: 'History ' + status, compactText: 'History ' + status,
    summary: 'Indoor trailing 24-hour history ' + status + '. No comparable series shown.' });
  const observed = typeof environment?.observedAt === 'string' ? Date.parse(environment.observedAt) : NaN;
  if (environment?.enabled !== true || !Number.isFinite(observed) || !Number.isFinite(now) || observed > now) return unavailable('unavailable');
  if (environment.stale !== false || now - observed > 600_000) return unavailable('stale');
  /** @type {Record<string, unknown>} */
  const history = environment.sparkline && typeof environment.sparkline === 'object' && !Array.isArray(environment.sparkline) ? environment.sparkline : {};
  if (history?.status === 'error') return unavailable('error');
  if (typeof history.status !== 'string' || !['observed', 'missing'].includes(history.status)) return unavailable('unavailable');
  const start = observed - 86_400_000;
  if (!/^env-v1-[a-f0-9]{64}$/.test(environment.device) || history.device !== environment.device
    || history.source !== environment.source || history.observedAt !== environment.observedAt
    || typeof history.from !== 'string' || typeof history.to !== 'string'
    || Date.parse(history.from) !== start || Date.parse(history.to) !== observed
    || typeof history.latitude !== 'number' || !Number.isFinite(history.latitude) || history.latitude !== weather?.location?.lat
    || typeof history.longitude !== 'number' || !Number.isFinite(history.longitude) || history.longitude !== weather?.location?.lon
    || !Array.isArray(history.samples) || history.samples.length > 26) return unavailable('unavailable');
  const samples = /** @type {unknown[]} */ (history.samples);
  if (!samples.every(isIndoorSparkSample) || !samples.every((row, index) =>
    Date.parse(row.observedAt) >= start && Date.parse(row.observedAt) <= observed
    && (!index || Date.parse(row.observedAt) > Date.parse(samples[index - 1].observedAt)))) return unavailable('unavailable');
  const series = blankSeries.map(series => projectIndoorSeries(series, samples, unit, start));
  const plotted = series.filter(row => row.count > 0);
  const gaps = samples.some((row, index) => row.gapBefore && index > 0 || row.temperatureC === null || row.humidityPercent === null);
  const partial = samples.length < 24 || !samples.length || Date.parse(samples[0].observedAt) > start + 3_600_000;
  const status = !plotted.length ? 'missing' : partial || plotted.some(row => row.count < 2) ? 'sparse' : 'observed';
  const text = !plotted.length ? 'No comparable history' : `${samples.length} obs · ${partial ? 'partial · ' : ''}${gaps ? 'gaps · ' : ''}independent scales`;
  return { status, series, text, compactText: !plotted.length ? 'No history' : `${samples.length} obs${partial ? ' · partial' : ''}${gaps ? ' · gaps' : ''}`, endLabel: 'Obs ' + new Date(observed).toISOString().slice(11, 16) + 'Z',
    summary: `Indoor trailing 24 elapsed hours ending ${environment.observedAt}. ${text}. `
      + series.map(row => row.count ? `${row.key} observed range ${row.observedRange}${row.unit}, ${row.count} points from ${row.firstAt} to ${row.lastAt}; independent scale ${row.scale}${row.unit}.`
        : row.key + ' history missing or not plottable.').join(' ')
      + ' Temperature solid; humidity dashed. Only adjacent observations within 90 minutes connect; gaps are not interpolated.' };
};


/** Compact immutable observation, never a second poll/store or a recursively
 * retained environment. Raw hourly samples keep their original endpoint.
 * @param {any} environment */
const historySnapshot = environment => environment ? {
  enabled: environment.enabled, stale: environment.stale, source: environment.source,
  device: environment.device, observedAt: environment.observedAt, sparkline: environment.sparkline
} : null;
/** @param {any} snapshot @param {number} now */
const snapshotChart = (snapshot, now) => projectObservedIndoorSparkline(snapshot,
  { location: { lat: snapshot?.sparkline?.latitude, lon: snapshot?.sparkline?.longitude } }, now);
/** @param {any} chart */
const plottedKeys = chart => chart.series.filter((/** @type {any} */ series) => series.count > 0).map((/** @type {any} */ series) => series.key);
/** @param {any} environment */
export const clearIndoorHistory = environment => !environment || !environment.lastHistory && environment.sparkline?.status === 'unavailable' && environment.latestObservedAt === null
  ? environment : { ...environment, lastHistory: null, latestObservedAt: null, sparkline: { status: 'unavailable', samples: [] } };

/** Invalidate in the existing weather-success shell, including a return to an
 * earlier location: old context cannot reappear without a new observation.
 * @param {any} environment @param {any} weather */
export const matchIndoorHistoryLocation = (environment, weather) => {
  const snapshots = [environment?.lastHistory, environment].filter(snapshot => snapshot?.sparkline?.latitude !== undefined);
  const { lat, lon } = weather?.location || {};
  return snapshots.some(snapshot => !finiteHistoryMetric(lat) || !finiteHistoryMetric(lon)
    || snapshot.sparkline.latitude !== lat || snapshot.sparkline.longitude !== lon)
    ? clearIndoorHistory(environment) : environment;
};

/** One existing environment owner retains at most one proven26-row snapshot.
 * An incomplete response never combines old/new samples into an invented series.
 * @param {any} current @param {any} reply @param {number} now */
export const updateIndoorEnvironment = (current, reply, now) => {
  const received = reply && typeof reply === 'object' && !Array.isArray(reply) && !reply.error;
  const next = received ? { ...reply, lastHistory: null }
    : current ? { ...current, trend: null, sparkline: { status: 'error', samples: [] }, lastHistory: null } : null;
  if (!next) return null;
  const prior = current?.lastHistory || historySnapshot(current), priorChart = snapshotChart(prior, now);
  const previous = plottedKeys(priorChart).length ? prior : null;
  const history = next.sparkline;
  const chart = snapshotChart(next, now), keys = plottedKeys(chart);
  const observed = typeof next.observedAt === 'string' ? Date.parse(next.observedAt) : NaN;
  const wrongClock = next.observedAt != null && (!Number.isFinite(observed) || observed > now);
  const sameContext = current && next.device === current.device && next.source === current.source
    && ['latitude','longitude'].every(key => next.sparkline?.[key] === undefined || (current.sparkline?.[key] ?? current.lastHistory?.sparkline?.[key]) === undefined
      || next.sparkline[key] === (current.sparkline?.[key] ?? current.lastHistory?.sparkline?.[key]));
  // ponytail: keep the freshness frontier as one timestamp, not an array pipeline.
  let frontier = -Infinity;
  if (sameContext) {
    const priorObservedAt = current.latestObservedAt === undefined ? current.observedAt : current.latestObservedAt;
    const priorTime = typeof priorObservedAt === 'string' ? Date.parse(priorObservedAt) : NaN;
    if (Number.isFinite(priorTime) && priorTime <= now) frontier = priorTime;
  }
  if (received && Number.isFinite(observed) && observed < frontier) return current;
  const newest = Math.max(frontier, Number.isFinite(observed) && observed <= now ? observed : -Infinity);
  next.latestObservedAt = Number.isFinite(newest) ? new Date(newest).toISOString() : null;
  const unproven = next.enabled !== true || ![false,true].includes(next.stale) || wrongClock
    || !/^env-v1-[a-f0-9]{64}$/.test(next.device) || typeof next.source !== 'string' || !next.source
    || previous && (next.device !== previous.device || next.source !== previous.source);
  const changedHistory = previous && history && ['device','source','latitude','longitude'].some(key =>
    history[key] !== undefined && history[key] !== previous.sparkline[key]);
  const malformed = history != null && (typeof history !== 'object' || Array.isArray(history)
    || !['observed','missing','error','unavailable','stale'].includes(history.status)
    || ['observed','missing'].includes(history.status) && chart.status === 'unavailable');
  if (unproven || changedHistory || malformed) return next;
  if (received && previous && Number.isFinite(observed) && observed < Date.parse(previous.observedAt)) return current;
  const keepPrevious = previous && plottedKeys(priorChart).some((/** @type {string} */ key) => !keys.includes(key));
  return { ...next, lastHistory: keepPrevious ? previous : keys.length ? historySnapshot(next) : null };
};

/** Current projection remains strict; only an explicitly retained, compatible,
 * still-within10minutes snapshot may bridge an incomplete replacement.
 * @param {any} environment @param {any} weather @param {number} now */
export const projectIndoorSparkline = (environment, weather, now) => {
  const current = projectObservedIndoorSparkline(environment, weather, now), saved = environment?.lastHistory;
  const observed = typeof environment?.observedAt === 'string' ? Date.parse(environment.observedAt) : NaN;
  if (!saved || environment.observedAt != null && (!Number.isFinite(observed) || observed > now)
    || environment.enabled !== true || ![false,true].includes(environment.stale)
    || environment.device !== saved.device || environment.source !== saved.source) return current;
  const previous = projectObservedIndoorSparkline({ ...saved, units: environment.units }, weather, now);
  const keys = plottedKeys(previous);
  if (!keys.length || keys.every((/** @type {string} */ key) => plottedKeys(current).includes(key))) return current;
  const age = Math.max(0, Math.floor((now - Date.parse(saved.observedAt)) / 60000));
  const reason = current.status === 'error' ? 'error' : plottedKeys(current).length ? 'partial' : current.status;
  return { ...previous, status: current.status, retained: true, compactText: age + 'm old · ' + reason,
    summary: 'Last compatible plot retained after ' + reason + ' refresh; observation age ' + age + ' minutes. '
      + previous.summary + ' Current readings are separate; no new observations or interpolated points were added.' };
};
