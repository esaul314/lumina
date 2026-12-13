// @ts-check

const config = require('./configLoader.js');
const { randomUUID } = require('node:crypto');
const { collectKeywordTerms } = require('../utils/keywordSpecs.js');

/** @typedef {Record<string, unknown>} FeedSourceConfig */
/** @typedef {Record<string, FeedSourceConfig>} CategoryFeedConfig */
/** @typedef {Record<string, unknown>} KeywordMap */

/**
 * @param {string[]} keywords
 * @returns {CategoryFeedConfig}
 */
const createKeywordSourceConfig = (keywords) => ({
  unsplash: { enabled: true, keywords: [...keywords] },
  wallhaven: { enabled: true, keywords: [...keywords] },
  tumblrTags: { enabled: false, tags: [...keywords] }
});

/** @type {Readonly<Record<string, FeedSourceConfig>>} */
const builtInFeedConfigOverrides = Object.freeze({
  'Scenic Nature': {
    reddit: { enabled: true, subreddits: ['EarthPorn', 'landscapephotography'] },
    tumblr: { enabled: true, blogs: ['scenic-nature-lands', 'earthlandscape', 'nature-scenery'] },
    tumblrTags: { enabled: false, tags: ['landscape', 'nature', 'mountains'] },
    picsum: { enabled: true },
    bing: { enabled: true }
  },
  'Cosmic Space': {
    reddit: { enabled: true, subreddits: ['spaceporn', 'Astrophotography'] },
    tumblr: { enabled: true, blogs: ['nasaimages', 'cosmic-space-explorer'] },
    tumblrTags: { enabled: false, tags: ['space', 'nebula', 'astrophotography'] },
    nasaApod: { enabled: true }
  },
  'Abstract Art': {
    tumblr: { enabled: true, blogs: ['abstractartgallery', 'generative-art'] },
    tumblrTags: { enabled: false, tags: ['abstract', 'generative art', 'minimalism'] }
  },
  'Liminal Spaces': {
    tumblr: { enabled: true, blogs: ['liminal-spaces', 'emptycorridors'] },
    tumblrTags: { enabled: false, tags: ['liminal spaces', 'empty rooms', 'backrooms'] }
  },
  'AI Creations': {
    tumblr: { enabled: true, blogs: ['aiartgenerator', 'midjourneycreations'] },
    tumblrTags: { enabled: false, tags: ['ai art', 'midjourney', 'surreal landscape'] },
    midjourney: { enabled: true }
  }
});

/**
 * Project ordered keyword terms into shared search sources plus category defaults.
 *
 * @param {KeywordMap} keywordsMap
 * @returns {Record<string, CategoryFeedConfig>}
 */
function buildFeedConfigsFromKeywords(keywordsMap) {
  return Object.fromEntries(
    Object.entries(keywordsMap).map(([category, kws]) => {
      const keywords = collectKeywordTerms(kws);
      return [
        category,
        {
          ...createKeywordSourceConfig(keywords),
          ...(builtInFeedConfigOverrides[category] ?? {})
        }
      ];
    })
  );
}

const defaultKeywords = {
  'Scenic Nature': ['scenic nature', 'landscape', 'mountains', 'forest'],
  'Cosmic Space': ['cosmic space', 'nebula', 'galaxy', 'stars'],
  'Abstract Art': ['abstract art', 'abstract painting', 'minimalist art', 'geometric abstract'],
  'Liminal Spaces': ['liminal spaces', 'empty corridor', 'backrooms'],
  'AI Creations': ['surreal digital art', 'generative art', 'midjourney landscape', 'cyberpunk landscape']
};

/** @param {any} photo */
const photoUrl = photo => photo?.url;

/** @type {unknown} */
let _activePhoto = null;

/**
 * 🌌 screensaverState
 * Central reactive configuration state of the Lumina smart display network.
 * Synchronized in real-time with both screensaver client and remote control view.
 */
const screensaverState = {
  get activePhoto() {
    return _activePhoto;
  },
  /** @param {unknown} val */
  set activePhoto(val) {
    if (photoUrl(_activePhoto) !== photoUrl(val)) this.slideshowRevision = randomUUID();
    _activePhoto = val;
    this.activeSecondPhoto = null;
  },
  activeSecondPhoto: null,
  currentCategory: 'Scenic Nature',
  theme: 'Zen Retreat', // Zen Retreat, Cosmic Night, Art Museum, Cyberpunk Rain
  scaleMode: 'cover',
  unratedPlaybackWeight: 10,
  splitPortrait: false,
  splitCropPercent: 50,
  widgets: {
    clock: true,
    weather: true,
    weatherLocation: true,
    indoorEnvironment: true,
    qrcode: false,
    blueLightFilter: false,
    particles: false,  // Default: Low Power Mode
    auraglow: false,   // Default: Low Power Mode
    animations: false  // Default: Low Power Mode (0% CPU)
  },
  photosList: [],
  inactivityTimeout: 600000, // 10 minutes
  screensaverActive: false,
  slideshowInterval: 120000, // 2 minutes
  alignTimeOfDay: false,     // evening/night image alignment
  alignWeather: false,       // rainy image alignment
  allowOpenAiFallback: false, // strict token budget consent gate
  nightPercentage: 50,
  searchKeywords: { ...defaultKeywords },
  feedConfigs: buildFeedConfigsFromKeywords(defaultKeywords),
  excludedKeywords: [],
  autoLocation: false,
  manualLocation: {
    ...config.location
  },
  newsSentiment: {
    status: 'unobserved',
    score: 0,
    label: 'Overcast / Calm',
    weatherMatch: 'Cloudy',
    headlinesCount: 0
  },
  physicalWeather: {
    temp: 15,
    condition: 'Cloudy / Overcast',
    weatherMatch: 'Cloudy'
  }
};

module.exports = { screensaverState, buildFeedConfigsFromKeywords };
