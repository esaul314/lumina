// @ts-check

/**
 * @typedef {{timeStart: string, timeEnd: string, keywords: string[]}} FeedParameter
 * @typedef {FeedParameter|string} ParsedFeedParameter
 */

/** @type {RegExp} */
const KEYWORD_SEPARATOR_PATTERN = /[;,\r\n]+/;

/**
 * Split pasted keyword text without changing the phrase text itself.
 * Commas, semicolons, and line breaks are all accepted as separators.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function splitKeywordInput(value) {
  return typeof value === 'string'
    ? value.split(KEYWORD_SEPARATOR_PATTERN).map((item) => item.trim()).filter(Boolean)
    : [];
}

/** Append new phrases once, preserving existing entries and first spelling.
 * @param {string[]} existing
 * @param {unknown} value
 * @returns {string[]}
 */
export function appendUniqueKeywords(existing, value) {
  const seen = new Set(existing.map(word => word.toLowerCase()));
  return [...existing, ...splitKeywordInput(value).filter(word => {
    const key = word.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  })];
}

/**
 * Parse feed-editor lines into timed keyword records or untimed phrases.
 *
 * The parser deliberately leaves validation and persistence to their owning
 * boundaries: malformed/non-string input becomes an empty list, while the
 * supplied regular expression defines the accepted time-range syntax.
 *
 * @param {unknown} value
 * @param {RegExp} timeRangePattern
 * @returns {ParsedFeedParameter[]}
 */
export function parseFeedParameterInput(value, timeRangePattern) {
  const inputLines = typeof value === 'string' ? value.split(/\r?\n/) : [];

  return inputLines.flatMap((line) => {
    const inputLine = line.trim();
    if (!inputLine) {
      return [];
    }

    const match = inputLine.match(timeRangePattern);
    if (match) {
      const [, start, end, keywords] = match;
      return [{
        timeStart: start,
        timeEnd: end,
        keywords: splitKeywordInput(keywords)
      }];
    }

    return splitKeywordInput(inputLine);
  });
}

/** Prepare the existing keyword-driven scenic-pool payload without changing its draft.
 * Keep phrase order and existing chip de-duplication; no manual-feed semantics.
 * @param {{name?: unknown, keywords?: unknown, input?: unknown}} draft
 * @returns {{name: string, keywords: string[], error: string}}
 */
export function prepareScenicPool(draft) {
  const name = typeof draft.name === 'string' ? draft.name.trim().replace(/,/g, ' ').trim() : '';
  const chips = splitKeywordInput(draft.keywords);
  const keywords = appendUniqueKeywords(chips, draft.input);
  const error = !name ? 'Enter a pool name.' : name.toLowerCase() === 'google photos'
    ? 'Google Photos is reserved. Choose a different pool name.' : !keywords.length ? 'Enter at least one initial keyword.' : '';
  return { name, keywords, error };
}
