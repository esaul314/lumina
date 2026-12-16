// @ts-check

const fs = require('fs');
const { captureCrawlRows, resolveCrawlResult, tagCrawlCollections } = require('../domain/crawlRebase.js');

const NEWS_RSS_URL = 'https://news.google.com/rss?hl=en-CA&gl=CA&ceid=CA:en';
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {'Sunny' | 'Cloudy' | 'Rainy' | 'Snowy'} WeatherMatch
 * @typedef {'Sunny / Clear' | 'Cloudy / Overcast' | 'Rainy / Stormy' | 'Snowy / Wintry'} WeatherCondition
 * @typedef {{physicalMatch: WeatherMatch, physicalCond: WeatherCondition}} WeatherClassification
 * @typedef {Record<string, unknown> & {lat: number, lon: number}} WeatherLocation
 * @typedef {Record<string, unknown> & {temperature_2m: number, weather_code: number}} CurrentWeatherSnapshot
 * @typedef {Record<string, unknown> & {current?: CurrentWeatherSnapshot | null, daily?: unknown}} WeatherForecastData
 * @typedef {{location: WeatherLocation, current: CurrentWeatherSnapshot | null | undefined, daily: unknown}} WeatherDataSnapshot
 * @typedef {{temp: number, condition: WeatherCondition, weatherMatch: WeatherMatch}} PhysicalWeatherSnapshot
 */

function createNewsRssFetcher({
  fetchImpl = fetch,
  log = console,
  url = NEWS_RSS_URL,
  timeoutMs = 5_000
} = {}) {
  return async () => {
    log.log('News Sentiment: Fetching Canadian English Google News edition RSS...');
    const controller = new AbortController();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      /** @type {Promise<never>} */
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('News RSS deadline exceeded'));
          controller.abort();
        }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000);
      });
      const attempt = async () => {
        const response = await fetchImpl(url, { signal: controller.signal });
        if (!response.ok) {
          log.warn('News Sentiment: Google News RSS unavailable');
          return null;
        }
        return response.text();
      };
      return await Promise.race([attempt(), deadline]);
    } finally {
      clearTimeout(timer);
      // ponytail: one bounded fetch+body attempt, not a retry/polling framework.
      controller.abort();
    }
  };
}

function readLastUpdatedTimestamp({
  fsImpl = fs,
  jsonPath,
  log = console
}) {
  if (!fsImpl.existsSync(jsonPath)) {
    return 0;
  }

  try {
    const fileData = JSON.parse(fsImpl.readFileSync(jsonPath, 'utf8'));
    // `lastUpdated` tracks any snapshot write (ratings, crops, vision metadata,
    // etc.). Only a completed feed crawl should postpone the next daily crawl.
    return fileData.lastFeedUpdated ?? 0;
  } catch {
    log.warn('Could not read or parse persisted curated collections for last update check.');
    return 0;
  }
}

function shouldSkipDailyFeedUpdate({
  now,
  lastUpdated,
  refreshIntervalMs = ONE_DAY_MS
}) {
  return lastUpdated > 0 && (now - lastUpdated) < refreshIntervalMs;
}

/**
 * Project the provider response to the weather cache's public snapshot shape.
 * Nested provider values remain shared references; unrelated forecast fields are omitted.
 *
 * @param {WeatherLocation} location
 * @param {WeatherForecastData} data
 * @returns {WeatherDataSnapshot}
 */
function buildWeatherDataSnapshot(location, data) {
  return {
    location,
    current: data.current,
    daily: data.daily
  };
}

/**
 * Project the current forecast into the compact physical-weather state.
 * An absent current observation has no state update to apply.
 *
 * @param {CurrentWeatherSnapshot | null | undefined} currentWeather
 * @param {(code: number) => WeatherClassification} classifyWeatherCode
 * @returns {PhysicalWeatherSnapshot | null}
 */
function buildPhysicalWeatherSnapshot(currentWeather, classifyWeatherCode) {
  if (!currentWeather) {
    return null;
  }

  const { physicalMatch, physicalCond } = classifyWeatherCode(currentWeather.weather_code);
  return {
    temp: Math.round(currentWeather.temperature_2m),
    condition: physicalCond,
    weatherMatch: physicalMatch
  };
}

/** Pure selection fingerprint, not a request generation or freshness policy.
 * Ignore inactive manual settings; include labels to prevent stale attribution.
 * @param {{autoLocation?: unknown, manualLocation?: Record<string, unknown> | null}} state
 */
const weatherLocationKey = (state) => JSON.stringify([
  state.autoLocation !== false,
  ...(state.autoLocation === false
    ? ['lat', 'lon', 'city', 'regionName', 'country'].map(key => state.manualLocation?.[key])
    : [])
]);

function createEnvironmentRefreshRuntime({
  state,
  collections,
  activeFeedRuntime,
  jsonPath,
  setWeatherData,
  resolveActiveLocation,
  fetchWeatherForecast,
  classifyWeatherCode,
  analyzeSentiment,
  crawlCollections,
  persistCollections,
  withCrawlPublication = (_current, _updated, publish) => publish(),
  broadcastStateSync,
  triggerImageAnalysisBackground,
  readNewsRss = createNewsRssFetcher(),
  fsImpl = fs,
  now = () => Date.now(),
  isActive = () => true,
  refreshIntervalMs = ONE_DAY_MS,
  log = console
}) {
  let newsAttempt = 0;
  const updateNewsSentiment = async () => {
    if (!isActive()) return null;
    const attempt = ++newsAttempt;
    const current = () => isActive() && attempt === newsAttempt;
    const unavailable = () => {
      if (!current()) return null;
      state.newsSentiment = { ...state.newsSentiment, status: 'unavailable' };
      broadcastStateSync();
      return null;
    };
    try {
      const rssText = await readNewsRss();
      if (!current()) return null;
      const sentiment = rssText ? analyzeSentiment(rssText) : null;
      if (!sentiment || !Number.isFinite(sentiment.score) || Math.abs(sentiment.score) > 1
        || !Number.isInteger(sentiment.headlinesCount) || sentiment.headlinesCount <= 0
        || !['Sunny', 'Rainy', 'Cloudy'].includes(sentiment.weatherMatch) || typeof sentiment.label !== 'string') {
        return unavailable();
      }
      const nextSentiment = { ...sentiment, status: 'ready', observedAt: new Date(now()).toISOString() };
      state.newsSentiment = nextSentiment;
      log.log(`News Sentiment: ${nextSentiment.headlinesCount} usable headlines, score=${nextSentiment.score.toFixed(3)} (${nextSentiment.label})`);
      broadcastStateSync();
      return nextSentiment;
    } catch (error) {
      if (!current()) return null;
      log.error('Failed to update news sentiment:', error instanceof Error ? error.message : String(error));
      return unavailable();
    }
  };

  const updateServerWeather = async () => {
    const selection = weatherLocationKey(state);
    try {
      const location = await resolveActiveLocation(state);
      if (selection !== weatherLocationKey(state)) return null;
      const weatherData = await fetchWeatherForecast(location.lat, location.lon);
      if (selection !== weatherLocationKey(state) || !weatherData || weatherData.error) {
        return null;
      }

      const nextWeatherData = buildWeatherDataSnapshot(location, weatherData);
      const nextPhysicalWeather = buildPhysicalWeatherSnapshot(weatherData.current, classifyWeatherCode);
      // Prepare both projections before publishing either; failure retains prior state.
      setWeatherData(nextWeatherData);
      if (nextPhysicalWeather) {
        state.physicalWeather = nextPhysicalWeather;
      }

      log.log('Server weather cache updated successfully.');
      broadcastStateSync();
      return nextWeatherData;
    } catch (error) {
      log.error('Failed to update server weather cache:', error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  const updateFeedsDaily = async () => {
    if (!isActive()) throw new Error('Daily feed refresh stopped before completion.');
    log.log('Checking for daily dynamic feed updates...');

    const lastUpdated = readLastUpdatedTimestamp({
      fsImpl,
      jsonPath,
      log
    });
    const currentTime = now();
    if (shouldSkipDailyFeedUpdate({ now: currentTime, lastUpdated, refreshIntervalMs })) {
      log.log('Feeds were updated less than 24 hours ago. Skipping daily update.');
      return {
        skipped: true,
        updatedAny: false,
        lastUpdated
      };
    }

    const observedCollections = structuredClone(collections);
    const originalRows = captureCrawlRows(collections);
    const { updatedCollections: crawledCollections, updatedAny, providerFailures = [] } = await crawlCollections(
      collections,
      state.feedConfigs,
      state.searchKeywords,
      state.excludedKeywords,
      state.poolPolicies
    );

    // ponytail: do not publish results from a disposed app lifetime.
    if (!isActive()) throw new Error('Daily feed refresh stopped before completion.');
    const updatedCollections = resolveCrawlResult(observedCollections, originalRows, collections, crawledCollections);
    if (!updatedCollections) throw new Error('Collections changed during the crawl. Review and retry.');

    if (providerFailures.length) {
      log.warn('Daily feed refresh completed with provider warnings:', providerFailures);
    }

    if (!updatedAny) {
      return {
        skipped: false,
        ...(providerFailures.length ? { providerFailures } : {}),
        updatedAny: false,
        lastUpdated
      };
    }

    const taggedCollections = tagCrawlCollections(updatedCollections);
    withCrawlPublication(collections, taggedCollections, () => {
      // ponytail: compare the old feeds and commit before publishing the candidate.
      persistCollections({ ...collections, ...taggedCollections }, state, { lastFeedUpdated: currentTime, previousCollections: collections });
      Object.assign(collections, taggedCollections);
    });
    activeFeedRuntime.refreshActiveFeed();
    broadcastStateSync();
    triggerImageAnalysisBackground().catch(() => {
      log.error('Error in background image analysis.');
    });

    return {
      skipped: false,
      ...(providerFailures.length ? { providerFailures } : {}),
      updatedAny: true,
      lastUpdated
    };
  };

  return {
    updateFeedsDaily,
    updateNewsSentiment,
    updateServerWeather
  };
}

module.exports = {
  NEWS_RSS_URL,
  ONE_DAY_MS,
  buildPhysicalWeatherSnapshot,
  buildWeatherDataSnapshot,
  createEnvironmentRefreshRuntime,
  createNewsRssFetcher,
  readLastUpdatedTimestamp,
  shouldSkipDailyFeedUpdate,
  weatherLocationKey
};
