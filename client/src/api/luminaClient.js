// @ts-check

import { buildMutationPlan } from './requestPlans.js';
import { readJson, requestJson } from './jsonClient.js';

export function getStateSnapshot() {
  return readJson('/api/state');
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

const withLegacySocketFallback = ({ socket, event, payload }) => async (request) => {
  try {
    return await request();
  } catch (error) {
    // Mixed-version deploys can briefly pair a REST-first client with a daemon
    // that still only understands the legacy socket mutation.
    if (error?.status === 404 && socket?.emit) {
      socket.emit(event, payload);
      return null;
    }
    throw error;
  }
};

const runMutationPlan = (buildPlan, input, { socket } = {}) => {
  const plan = buildPlan(input);

  return withLegacySocketFallback({
    socket,
    event: plan.legacy.event,
    payload: plan.legacy.payload
  })(() => requestJson(plan.path, {
    method: plan.method,
    body: plan.body
  }));
};

const selectCategoriesMutation = buildMutationPlan({
  path: '/api/state/categories',
  event: 'change-category',
  body: (categories) => ({ categories })
});

const screensaverMutation = buildMutationPlan({
  path: '/api/state/screensaver',
  event: 'set-screensaver-active',
  body: (active) => ({ active })
});

const recrawlMutation = buildMutationPlan({
  path: '/api/jobs/recrawl',
  event: 'trigger-recrawl'
});

const visionAnalysisMutation = buildMutationPlan({
  path: '/api/jobs/vision-analysis',
  event: 'trigger-vision-analysis'
});

const useApiTokenMutation = buildMutationPlan({
  path: '/api/admin/secrets/useapi-token',
  event: 'save-useapi-token',
  body: (token) => ({ token }),
  legacy: (token) => ({ token })
});

const tumblrApiKeyMutation = buildMutationPlan({
  path: '/api/admin/secrets/tumblr-api-key',
  event: 'save-tumblr-api-key',
  body: (token) => ({ token }),
  legacy: (token) => ({ token })
});

export function selectCategories(categories, { socket } = {}) {
  return runMutationPlan(selectCategoriesMutation, categories, { socket });
}

// Explicit selection uses REST only, so a failure is never silently retried.
export function selectManualCategories(categories, expectedCategories) {
  return requestJson('/api/state/categories', { method: 'POST', body: { categories, expectedCategories }, requireJson: true });
}

export function setScreensaverActive(active, { socket } = {}) {
  return runMutationPlan(screensaverMutation, active, { socket });
}

export function patchPhoto(body, { signal } = {}) {
  return requestJson('/api/photos', {
    method: 'PATCH',
    body,
    signal
  });
}

export function previewPhoto(photo) {
  return requestJson('/api/photos/preview', {
    method: 'POST',
    body: photo
  });
}

export function nextPhoto() {
  return requestJson('/api/photos/next', {
    method: 'POST'
  });
}

export function prevPhoto() {
  return requestJson('/api/photos/prev', {
    method: 'POST'
  });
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

export function startRecrawlJob(body = {}, { socket } = {}) {
  return runMutationPlan(recrawlMutation, body, { socket });
}

export function saveUseApiToken(token, { socket } = {}) {
  return runMutationPlan(useApiTokenMutation, token, { socket });
}

export function saveTumblrApiKey(token, { socket } = {}) {
  return runMutationPlan(tumblrApiKeyMutation, token, { socket });
}

export function startVisionAnalysisJob(body = {}, { socket } = {}) {
  return runMutationPlan(visionAnalysisMutation, body, { socket });
}


/** @param {string} url */
export function getPhotoComment(url) {
  return readJson(`/api/admin/photo-comment?url=${encodeURIComponent(url)}`);
}

/** @param {string} url @param {string} comment @param {string} expected */
export function setPhotoComment(url, comment, expected) {
  return requestJson('/api/admin/photo-comment', { method: 'PATCH', body: { url, comment, expected } });
}

/** @param {string} url */
export function getPhotoOccurrences(url) {
  return readJson(`/api/admin/photo-occurrence?url=${encodeURIComponent(url)}`);
}

export function setPhotoOccurrence(body) {
  return requestJson('/api/admin/photo-occurrence', {method:'PATCH',body});
}

export function getPhotoCuration(url) {
  return readJson(`/api/admin/photo-curation?url=${encodeURIComponent(url)}`);
}
/** @param {string} url @param {{rating?:number|null,loved?:boolean}} patch @param {{revision:string,owners:string}} expected */
export function setPhotoCuration(url, patch, expected) {
  // No legacy/socket fallback: a decoded request echo is not a durable confirmation.
  return requestJson('/api/admin/photo-curation', {method:'PATCH',body:{url,patch,expected,capability:'curated-fields-v1'}});
}
