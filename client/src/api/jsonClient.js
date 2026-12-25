// @ts-check

/**
 * @typedef {Error & { status?: number, path?: string, payload?: unknown }} ApiError
 */

/**
 * @typedef {{ error?: unknown, message?: unknown }} ApiErrorPayload
 */

/**
 * @typedef {{ method?: string, body?: unknown, requireJson?: boolean, signal?: AbortSignal, redirect?: RequestRedirect }} JsonRequestOptions
 */

/**
 * Keep response interpretation deterministic and separate from transport.
 *
 * @param {string | null | undefined} contentType
 * @returns {boolean}
 */
export const isJsonContentType = (contentType) => {
  if (typeof contentType !== 'string') return false;
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType.endsWith('+json');
};

/**
 * @param {number} status
 * @returns {Error}
 */
export const createJsonUnavailableError = (status) => (
  new Error(`JSON API unavailable (${status})`)
);

/**
 * @param {unknown} payload
 * @param {number} status
 * @param {string} path
 * @returns {ApiError}
 */
const createRequestError = (payload, status, path) => {
  const record = payload && typeof payload === 'object'
    ? /** @type {ApiErrorPayload} */ (payload)
    : {};
  const message = typeof record.error === 'string'
    ? record.error
    : (typeof record.message === 'string' ? record.message : `Request failed: ${status}`);
  const error = /** @type {ApiError} */ (new Error(message));
  error.status = status;
  error.path = path;
  error.payload = payload;
  return error;
};

/**
 * @returns {string}
 */
export const getApiBaseUrl = () => (
  window.location.port === '5173'
    ? `${window.location.protocol}//${window.location.hostname}:5000`
    : window.location.origin
);

/**
 * Interpret one JSON REST request. Fetch and response parsing are deliberately
 * kept here as the imperative edge; callers receive a stable JSON contract.
 *
 * @template Payload
 * @param {string} path
 * @param {JsonRequestOptions} [options]
 * @returns {Promise<Payload>}
 */
export async function requestJson(path, {
  method = 'GET',
  body,
  requireJson = false,
  signal,
  redirect
} = {}) {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(signal ? { signal } : {}),
    ...(redirect ? { redirect } : {})
  });

  if (requireJson && response.headers?.get && !isJsonContentType(response.headers.get('content-type'))) {
    throw createJsonUnavailableError(response.status);
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw createRequestError(payload, response.status, path);
  return /** @type {Payload} */ (payload);
}

/**
 * @template Payload
 * @param {string} path
 * @returns {Promise<Payload>}
 */
export const readJson = (path) => requestJson(path, { requireJson: true });

/**
 * @template Payload
 * @param {string} path
 * @param {unknown} body
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<Payload>}
 */
export const postJson = (path, body, { signal } = {}) => requestJson(path, {
  method: 'POST',
  body,
  signal
});
