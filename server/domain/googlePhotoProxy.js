// @ts-check

const GOOGLE_PHOTO_PROXY_PREFIX = '/api/google-photos/media/';

/**
 * Decode a media id only from Lumina's Google Photos proxy URL vocabulary.
 *
 * Falsy inputs select '' before native String(...) coercion; truthy inputs
 * use native coercion (the string hint for objects), then outer trimming.
 * Only the exact, case-sensitive relative prefix matches: absolute URLs
 * are not accepted.
 * The first literal '?' ends the encoded id; its suffix is ignored, even
 * when malformed. Empty ids return '' without decoding. Non-empty ids use
 * decodeURIComponent once: '+' and fragments stay literal, encoded separators
 * decode, and decoded whitespace is not trimmed again. No URL parser, id
 * validation, or filesystem containment check is implied.
 *
 * Ordinary inputs are unchanged. For well-formed UTF-16 string ids, decoding
 * buildGooglePhotoProxyUrl(id, options) returns id independently of render
 * options. This codec round-trip is not decoder idempotence: decoded ids are
 * not necessarily proxy URLs. Keep this pure data-first projection separate
 * from validation and cache/filesystem effects.
 *
 * Native coercion and malformed percent/UTF-8 decoding failures propagate;
 * unsupported prefixes return '' before decoding. Caller coercion-hook effects
 * are not rolled back, and no fallback result is returned after a failure.
 *
 * @param {unknown} value
 * @returns {string} Once-decoded, unvalidated id, or the empty-string fallback.
 * @throws {unknown} Native string-coercion failure or URIError from decoding.
 */
function getGooglePhotoMediaItemId(value) {
  const text = String(value || '').trim();
  if (!text.startsWith(GOOGLE_PHOTO_PROXY_PREFIX)) {
    return '';
  }

  const [encodedId] = text.slice(GOOGLE_PHOTO_PROXY_PREFIX.length).split('?');
  return encodedId ? decodeURIComponent(encodedId) : '';
}

// Browser navigation normalizes root-relative dot segments and omits fragments.
// Absolute and protocol-relative inputs are not assumed to name this server.
/** @param {unknown} value @returns {string} */
function getRootRelativeGoogleProxyId(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim().replace(/[\t\r\n]/g,'');
  if (!/^[/\\]/.test(text) || /^[/\\]{2}/.test(text)) return '';
  const origin = 'http://lumina.invalid', url = new URL(text,origin);
  if (url.origin !== origin || !url.pathname.toLowerCase().startsWith(GOOGLE_PHOTO_PROXY_PREFIX)) return '';
  // The Express media route is case-insensitive and accepts one trailing slash.
  const encoded = url.pathname.slice(GOOGLE_PHOTO_PROXY_PREFIX.length);
  const id = encoded.endsWith('/') ? encoded.slice(0,-1) : encoded;
  return id.includes('/') ? '' : getGooglePhotoMediaItemId(GOOGLE_PHOTO_PROXY_PREFIX + id + url.search);
}

// A path on any HTTP(S) origin is a possible collision, never identity proof.
/** @param {unknown} value @returns {string} */
function getPossibleGoogleProxyId(value) {
  const relative = getRootRelativeGoogleProxyId(value);
  if (relative || typeof value !== 'string') return relative;
  const text = value.trim();
  let url;
  try { url = new URL(text.startsWith('//') ? `https:${text}` : text); }
  catch { return ''; }
  return ['http:', 'https:'].includes(url.protocol) ? getRootRelativeGoogleProxyId(url.pathname + url.search) : '';
}

// Compare retained Google render variants without dropping query identity.
// URL performs standard host/default-port normalization; unknown URL schemes
// and non-URL values retain exact matching only.
/** @param {unknown} value @returns {string} */
function googleSourceKey(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return value;
    url.pathname = url.pathname.replace(/(?:=(?:(?:w|h|s)\d+|d)(?:-[a-z0-9]+)*)+$/i, '');
    url.hash = '';
    return url.href;
  } catch { return value; }
}
const sameGoogleSource = (left, right) => Boolean(googleSourceKey(left)) && googleSourceKey(left) === googleSourceKey(right);

// Private observation metadata is neither serialized nor copied into feed rows.
const GOOGLE_IDENTITY_BASE_VETO = Symbol('Google identity base veto');

module.exports = { GOOGLE_PHOTO_PROXY_PREFIX, GOOGLE_IDENTITY_BASE_VETO, getGooglePhotoMediaItemId, getRootRelativeGoogleProxyId, getPossibleGoogleProxyId, googleSourceKey, sameGoogleSource };
