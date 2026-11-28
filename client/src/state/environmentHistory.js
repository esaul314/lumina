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
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { valid: true, value: parsed }
      : { valid: false, error: 'Configuration JSON must contain an object.' };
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

/** Compact indoor-only elapsed comparison; recheck age on the existing UI clock.
 * Delta conversion scales C->F, never applies the absolute-temperature offset.
 * @param {any} environment @param {number} now @returns {{text:string,label:string}|null}
 */
export const formatIndoorTrend = (environment, now) => {
  const trend = environment?.trend;
  if (!trend || environment.enabled !== true || environment.stale !== false
    || typeof environment.observedAt !== 'string' || trend.observedAt !== environment.observedAt) return null;
  const current = Date.parse(trend.observedAt), reference = Date.parse(trend.referenceAt);
  if (!Number.isFinite(now) || !Number.isFinite(current) || !Number.isFinite(reference)
    || current > now || now - current > 600_000 || Math.abs(current - reference - 86_400_000) > 3_600_000) return null;
  /** @param {number} value */
  const signed = value => {
    const rounded = Math.round(value * 10) / 10;
    return `${rounded === 0 ? '' : rounded < 0 ? '−' : '+'}${Math.abs(rounded).toFixed(1)}`;
  };
  /** @param {unknown} value @returns {value is number} */
  const real = value => typeof value === 'number' && Number.isFinite(value);
  const unit = environment.units?.temperature === 'F' ? 'F' : 'C';
  const parts = [
    real(trend.temperatureC) ? `Temp ${signed(trend.temperatureC * (unit === 'F' ? 1.8 : 1))}°${unit}` : null,
    real(trend.humidityPercent) ? `Humidity ${signed(trend.humidityPercent)} pp` : null
  ].filter(Boolean);
  if (!parts.length) return null;
  const text = `vs ~24h ago · ${parts.join(' · ')}`;
  const label = text.replace('vs ~24h ago', 'Compared with approximately 24 hours earlier')
    .replace('Temp ', 'temperature ').replace('Humidity ', 'humidity ')
    .replace('°F', ' degrees Fahrenheit').replace('°C', ' degrees Celsius').replace(' pp', ' percentage points');
  return { text, label };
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

/** Strict bounded history presentation, separate from current-reading coercions.
 * Revalidate the existing UI clock/profile/location so an old response cannot
 * continue plotting after it becomes stale or its context changes.
 * @param {any} environment @param {any} weather @param {number} now */
export const projectIndoorSparkline = (environment, weather, now) => {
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
  const finite = finiteHistoryMetric;
  const samples = /** @type {unknown[]} */ (history.samples);
  if (!samples.every(isIndoorSparkSample) || !samples.every((row, index) =>
    Date.parse(row.observedAt) >= start && Date.parse(row.observedAt) <= observed
    && (!index || Date.parse(row.observedAt) > Date.parse(samples[index - 1].observedAt)))) return unavailable('unavailable');
  const series = blankSeries.map(series => {
    const values = samples.map(row => series.key === 'temperature'
      ? (finite(row.temperatureC) ? convertTemperature(row.temperatureC, unit) : null) : row.humidityPercent);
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
      const value = values[index], at = Date.parse(row.observedAt);
      if (!finite(value)) { interrupted = true; return; }
      const gap = row.gapBefore || index > 0 && at - Date.parse(samples[index - 1].observedAt) > 5_400_000;
      if (interrupted || gap) segments.push([]);
      segments[segments.length - 1].push({ x: 2 + (at - start) / 86_400_000 * 96, y: 26 - (value - low) / span * 24 });
      interrupted = false;
    });
    return { ...series, scale: low.toFixed(1) + '–' + high.toFixed(1), count: present.length,
      path: segments.filter(points => points.length > 1).map(points => points.map((point, i) => (i ? 'L' : 'M') + point.x.toFixed(2) + ',' + point.y.toFixed(2)).join(' ')).join(' '),
      singletons: segments.filter(points => points.length === 1).map(points => points[0]),
      observedRange: minimum.toFixed(1) + '–' + maximum.toFixed(1),
      firstAt: samples[values.findIndex(finite)].observedAt,
      lastAt: samples[values.length - 1 - [...values].reverse().findIndex(finite)].observedAt };
  });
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
