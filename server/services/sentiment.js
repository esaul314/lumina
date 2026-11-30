// @ts-check

/**
 * 📰 News Sentiment Analysis Service
 * Uses pure functional mappings and declarative parsing to analyze real-time news headlines.
 * Maps headline word scores to screensaver mood preferences.
 */

/**
 * @typedef {'Stormy / Tense' | 'Sunny / Hopeful' | 'Overcast / Calm'} SentimentLabel
 * @typedef {'Rainy' | 'Sunny' | 'Cloudy'} SentimentWeatherMatch
 * @typedef {{ label: SentimentLabel, weatherMatch: SentimentWeatherMatch }} SentimentClassification
 * @typedef {SentimentClassification & { score: number, headlinesCount: number }} SentimentResult
 * @typedef {(text: string) => number} WordMatchCounter
 */

// Heuristic positive and negative lexicon arrays
/** @type {string[]} */
const positiveWords = [
  'hope', 'breakthrough', 'success', 'win', 'wins', 'won', 'celebrate', 'celebrates', 'celebration', 
  'good', 'great', 'growth', 'rising', 'rise', 'agreement', 'peace', 'sunny', 'love', 'bright', 
  'positive', 'joy', 'happy', 'heals', 'healing', 'cure', 'cured', 'recovery', 'recovers', 
  'innovation', 'advancement', 'progress', 'benefit', 'beautiful', 'friendly', 'smile', 'smiles', 
  'gains', 'gain', 'optimism', 'optimistic', 'green'
];

/** @type {string[]} */
const negativeWords = [
  'crash', 'tragedy', 'crisis', 'tension', 'tensions', 'storm', 'storms', 'war', 'conflict', 'clash', 
  'clashes', 'dispute', 'protest', 'protests', 'strike', 'strikes', 'attack', 'attacks', 'killed', 
  'death', 'dead', 'fear', 'panic', 'drop', 'drops', 'dropped', 'decline', 'declines', 'inflation', 
  'threat', 'threatens', 'threatened', 'danger', 'dangerous', 'dread', 'disaster', 'damage', 
  'damages', 'damaged', 'concern', 'concerns', 'worries', 'worry', 'loss', 'losses', 'lost', 
  'fired', 'firing', 'collapse', 'collapses', 'collapsed', 'arrest', 'arrests', 'arrested', 
  'accused', 'charge', 'charges', 'investigation', 'probe'
];

const { curry, reduce } = require('../utils/fn.js');

/**
 * 🔍 countWordMatches
 * Curried match counter that supports partial execution.
 *
 * @param {string[]} wordList
 * @returns {WordMatchCounter}
 */
/** @type {(wordList: string[]) => WordMatchCounter} */
const countWordMatches = curry((wordList, text) => 
  reduce((acc, word) => {
    const regex = new RegExp('\\b' + word + '\\b', 'g');
    const matches = text.match(regex);
    return acc + (matches ? matches.length : 0);
  }, 0, wordList)
);

// Partially execute the counter to create dedicated positive/negative taggers
const countPositives = countWordMatches(positiveWords);
const countNegatives = countWordMatches(negativeWords);

/**
 * 📰 getHeadlines
 * Pure declarative extractor of headline titles from XML.
 *
 * @param {string} xmlText
 * @returns {string[]}
 */
const getHeadlines = (xmlText) => {
  const titleRegex = /<title>([^<]+)<\/title>/g;
  const matches = [...xmlText.matchAll(titleRegex)].map(m => m[1].toLowerCase());
  // Skip the main RSS feed title if it includes "google news"
  return matches.length > 0 && matches[0].includes('google news') ? matches.slice(1) : matches;
};

/**
 * 🧠 classifyScore
 * Pure helper to map a sentiment score to screensaver label and weather matches.
 *
 * @param {number} score
 * @returns {SentimentClassification}
 */
const classifyScore = (score) => {
  if (score <= -0.1) {
    return { label: 'Stormy / Tense', weatherMatch: 'Rainy' };
  }
  if (score >= 0.1) {
    return { label: 'Sunny / Hopeful', weatherMatch: 'Sunny' };
  }
  return { label: 'Overcast / Calm', weatherMatch: 'Cloudy' };
};

/**
 * 🧠 analyzeSentiment
 * Functional sentiment scoring engine. Takes raw Google News RSS XML,
 * parses headlines, and scores net positivity/negativity.
 *
 * @param {string} rssXmlText
 * @returns {SentimentResult}
 */
function analyzeSentiment(rssXmlText) {
  return scoreHeadlines(getHeadlines(rssXmlText));
}

/** @param {string[]} headlines @returns {SentimentResult} */
function scoreHeadlines(headlines) {
  if (headlines.length === 0) {
    return { score: 0, label: 'Overcast / Calm', weatherMatch: 'Cloudy', headlinesCount: 0 };
  }

  // Pure declarative reduction using partially executed counters
  const { posCount, negCount } = headlines.reduce(
    (acc, headline) => ({
      posCount: acc.posCount + countPositives(headline),
      negCount: acc.negCount + countNegatives(headline)
    }), 
    { posCount: 0, negCount: 0 }
  );

  const totalMatches = posCount + negCount;
  const score = totalMatches > 0 ? (posCount - negCount) / (totalMatches + 1) : 0;
  const roundedScore = parseFloat(score.toFixed(3));

  return {
    score: roundedScore,
    headlinesCount: headlines.length,
    ...classifyScore(roundedScore)
  };
}

/** Read only direct rss/channel/item/title text in the supported RSS subset.
 * Comments and CDATA are tokens, never markup to search again. The local stack
 * validates matching tags and effective default namespaces without a tree.
 * RSS2 ancestry must be unprefixed and unnamespaced; nesting is bounded.
 * This is not a general XML parser or an entity-expanding reader.
 * @param {string} xml @returns {string[] | null}
 */
function readNewsHeadlines(xml) {
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?[A-Za-z_][\w.:-]*(?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy;
  /** @type {{ name: string, namespace: string }[]} */
  const stack = [];
  /** @type {string[]} */
  const headlines = [];
  let offset = 0, rootSeen = false, channelSeen = false, titleSeen = false;
  let titleText = '', titleIsText = true;
  /** @type {string | null} */
  let itemTitle = null;
  const titlePath = 'rss/channel/item/title';
  const currentPath = () => stack.every(frame => !frame.namespace) ? stack.map(frame => frame.name).join('/') : '';
  /** @param {string} name */
  const closeElement = name => {
    if (stack.at(-1)?.name !== name) return false;
    if (currentPath() === titlePath) itemTitle = titleIsText ? titleText.trim().toLowerCase() : null;
    if (currentPath() === 'rss/channel/item' && itemTitle) headlines.push(itemTitle);
    stack.pop();
    return true;
  };

  // ponytail: a single lexical pass keeps literal metadata out of element ancestry.
  for (const [token] of xml.matchAll(tokens)) {
    offset += token.length;
    if (token.startsWith('<!--')) {
      if (token.slice(4, -3).includes('--')) return null;
      continue;
    }
    if (token.startsWith('<![CDATA[')) {
      if (!stack.length) return null;
      if (currentPath() === titlePath) titleText += token.slice(9, -3);
      continue;
    }
    if (token.startsWith('<?')) continue;
    if (!token.startsWith('<')) {
      if (!stack.length && token.trim()) return null;
      if (currentPath() === titlePath) titleText += token;
      continue;
    }
    if (token.startsWith('</')) {
      const closing = token.match(/^<\/([A-Za-z_][\w.:-]*)\s*>$/);
      if (!closing || !closeElement(closing[1])) return null;
      continue;
    }
    const name = token.match(/^<([A-Za-z_][\w.:-]*)/)?.[1];
    if (!name || stack.length >= 64) return null;
    // Consume complete quoted attributes so xmlns-looking data is not a declaration.
    const declarations = [...token.matchAll(/\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
      .filter(([, attribute]) => attribute === 'xmlns');
    if (declarations.length > 1) return null;
    const declaration = declarations[0];
    const namespace = declaration ? declaration[2] ?? declaration[3] : stack.at(-1)?.namespace ?? '';
    const parent = currentPath();
    if (!stack.length) {
      if (name !== 'rss' || namespace || rootSeen) return null;
      rootSeen = true;
    }
    if (parent === 'rss') {
      if (name !== 'channel' || namespace || channelSeen) return null;
      channelSeen = true;
    }
    if (parent === 'rss/channel' && name === 'item' && !namespace) {
      itemTitle = null;
      titleSeen = false;
    }
    if (parent === 'rss/channel/item' && name === 'title' && !namespace) {
      if (titleSeen) return null;
      titleSeen = true;
      titleText = '';
      titleIsText = true;
    } else if (parent === titlePath || parent.startsWith(titlePath + '/')) {
      titleIsText = false;
    }
    stack.push({ name, namespace });
    if (token.endsWith('/>') && !closeElement(name)) return null;
  }
  return offset === xml.length && !stack.length && rootSeen && channelSeen ? headlines : null;
}

/** Accept supported RSS item titles only, never a channel/HTML title as news.
 * The legacy raw analyzer remains compatible for its direct callers.
 * @param {unknown} xml @returns {SentimentResult | null}
 */
function analyzeNewsRss(xml) {
  if (typeof xml !== 'string' || /<!DOCTYPE|<!ENTITY/i.test(xml)) return null;
  const headlines = readNewsHeadlines(xml);
  return headlines?.length ? scoreHeadlines(headlines) : null;
}

module.exports = {
  positiveWords,
  negativeWords,
  analyzeSentiment,
  analyzeNewsRss
};
