// @ts-check

import { postJson, readJson, requestJson } from './jsonClient.js';

export function getStateSnapshot({ signal } = {}) {
  return requestJson('/api/state', { requireJson: true, signal });
}

export function getPools() {
  return readJson('/api/pools');
}

export function patchState(body, { signal } = {}) {
  return requestJson('/api/state', {
    method: 'PATCH',
    body,
    signal
  });
}

export const selectCategories = categories => postJson('/api/state/categories', { categories });

// Explicit selection uses REST only, so a failure is never silently retried.
export function selectCategoriesGuarded(categories, expectedCategories, { signal } = {}) {
  return requestJson('/api/state/categories', { method: 'POST', body: { categories, expectedCategories }, requireJson: true, signal });
}

/** @param {boolean} active @param {{signal?: AbortSignal}} [options] */
export const setScreensaverActive = (active, options) => postJson('/api/state/screensaver', { active }, options);

export async function patchPhoto(body, { signal } = {}) {
  // ponytail: compare the submitted JSON, not a mutable pre-serialization object.
  const serialized = JSON.stringify(body);
  const submitted = serialized === undefined ? undefined : JSON.parse(serialized);
  const response = await requestJson('/api/photos', {
    method: 'PATCH',
    body: submitted,
    requireJson: true,
    redirect: 'error',
    signal
  });
  if (signal?.aborted) throw signal.reason;
  const photo = response?.photo;
  /** @param {any} value */
  const numeric = value => parseInt(value, 10);
  /** @type {Record<string, (value: any) => any>} */
  const normalizers = {
    rating: value => value === null ? null : numeric(value),
    loved: Boolean, preventPairing: Boolean,
    cropPercent: numeric, cropPositionY: numeric, isBroken: () => true
  };
  // ponytail: validate the existing acknowledgement, not a second state owner.
  /** @type {Array<[string, unknown]>} */
  const expected = Object.entries(normalizers).flatMap(([field, normalize]) =>
    submitted?.[field] === undefined || (field === 'isBroken' && submitted[field] !== true)
      ? [] : [[field, normalize(submitted[field])]]);
  if (response?.success !== true || typeof submitted?.url !== 'string' || !submitted.url.trim()
    || photo?.url !== submitted.url.trim() || !expected.length
    || expected.some(([field, value]) => photo[field] !== value)) {
    throw new Error('Photo edit not confirmed.');
  }
  return response;
}

/** @param {unknown} photo @param {{signal?: AbortSignal}} [options] */
export function previewPhoto(photo, { signal } = {}) {
  return requestJson('/api/photos/preview', {
    method: 'POST',
    body: photo,
    requireJson: true,
    signal
  });
}

/** @param {string} path @param {{signal?: AbortSignal}} [options] */
async function advancePhoto(path, { signal } = {}) {
  const receipt = await requestJson(path, { method: 'POST', requireJson: true, signal, redirect: 'error' });
  if (signal?.aborted) throw signal.reason;
  if (receipt?.success !== true) throw new Error('Photo navigation not confirmed.');
  return receipt;
}

/** @param {{signal?: AbortSignal}} [options] */
export function nextPhoto(options) {
  return advancePhoto('/api/photos/next', options);
}

/** @param {{signal?: AbortSignal}} [options] */
export function prevPhoto(options) {
  return advancePhoto('/api/photos/prev', options);
}

export function createPool({ name, keywords }) {
  return requestJson('/api/pools', {
    method: 'POST',
    body: { name, keywords }
  });
}

export function deletePool(name, options = {}) {
  return requestJson(`/api/pools/${encodeURIComponent(name)}`, {
    method: 'DELETE', ...options
  });
}

export function patchPool(name, body) {
  return requestJson(`/api/pools/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body
  });
}

export function patchPoolFeedSource(name, source, config) {
  return requestJson(`/api/pools/${encodeURIComponent(name)}/feed-sources/${encodeURIComponent(source)}`, {
    method: 'PATCH',
    body: config
  });
}

export const startRecrawlJob = (body = {}) => postJson('/api/jobs/recrawl', body);
const saveSecret = async (secret, flag, token) => {
  const result = await requestJson(`/api/admin/secrets/${secret}`, {
    method:'POST', body:{token}, requireJson:true, redirect:'error', signal:AbortSignal.timeout(15_000)
  });
  if (result?.success !== true || result.secret !== secret || result.configured !== Boolean(token)
    || !result.state || typeof result.state !== 'object' || Array.isArray(result.state)
    || result.state[flag] !== result.configured) {
    throw new Error('Credential save not confirmed.');
  }
  return result;
};
export const saveUseApiToken = token => saveSecret('useapi-token', 'hasUseApiToken', token);
export const saveTumblrApiKey = token => saveSecret('tumblr-api-key', 'hasTumblrApiKey', token);
export const startVisionAnalysisJob = (body = {}) => postJson('/api/jobs/vision-analysis', body);


// The private note response is bounded while reading, not after buffering.
/** @param {{signal?: AbortSignal}} [options] @returns {Promise<unknown>} */
export async function readSavedPhotoNotes({ signal } = {}) {
  const response = await fetch('/api/admin/private-photo-notes/review', { method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ includePrivateComments: true }), signal });
  if (!response.ok || response.headers.get('X-Lumina-Private-Notes') !== 'v1') throw new Error('Saved notes unavailable.');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Saved notes unavailable.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 8 * 1024 * 1024 + 1024) throw new Error('Saved notes unavailable.');
      text += decoder.decode(chunk.value, { stream: true });
    }
    if (!size) throw new Error('Saved notes unavailable.');
    return JSON.parse(text + decoder.decode());
  } finally { reader.releaseLock(); }
}

/** @param {string} url @param {{signal?:AbortSignal}} [options] */
export function getPhotoComment(url, { signal } = {}) {
  return requestJson(`/api/admin/photo-comment?url=${encodeURIComponent(url)}`, { requireJson: true, signal });
}

/** @param {string} url @param {string} comment @param {string} expected @param {string} generation */
export function setPhotoComment(url, comment, expected, generation) {
  // A redirect can forward private text; the original save may still have applied.
  return requestJson('/api/admin/photo-comment', { method: 'PUT', body: { url, comment, expected, generation }, redirect: 'error' });
}

/** @param {string} url */
export function getPhotoOccurrences(url) {
  return readJson(`/api/admin/photo-occurrence?url=${encodeURIComponent(url)}`);
}

export function setPhotoOccurrence(body) {
  return requestJson('/api/admin/photo-occurrence', {method:'PATCH',body});
}

export function getPhotoCuration(url, {recovery = false, allowGoogle = false, signal} = {}) {
  return requestJson(`/api/admin/photo-curation?url=${encodeURIComponent(url)}${recovery ? '&recovery=true' : ''}${allowGoogle ? '&allowGoogle=true' : ''}`, {requireJson:true,signal});
}
/** @param {string} url @param {{rating?:number|null,loved?:boolean,isBroken?:false}} patch @param {{revision:string,owners:string}} expected */
export function setPhotoCuration(url, patch, expected, {signal, capability = 'curated-fields-v1'} = {}) {
  // No legacy/socket fallback: a decoded request echo is not a durable confirmation.
  return requestJson('/api/admin/photo-curation', {method:'PATCH',body:{url,patch,expected,capability},signal});
}
