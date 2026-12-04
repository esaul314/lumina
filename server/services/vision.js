const fs = require('fs');
const { screensaverState } = require('../config/state.js');
const path = require('path');

const rootDir = path.join(__dirname, '..', '..');
const cachePath = path.join(rootDir, 'analysis_cache.json');

// Global analysis cache
let analysisCache = {};
let cacheInitialized = false;

function initCache() {
  if (cacheInitialized) return;
  cacheInitialized = true;
  if (fs.existsSync(cachePath)) {
    try {
      analysisCache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      console.log(`[Vision Service] Loaded ${Object.keys(analysisCache).length} cached image analyses.`);
    } catch {
      console.warn('[Vision Service] Could not load analysis cache.');
      analysisCache = {};
    }
  } else {
    analysisCache = {};
  }
}

function saveCache() {
  try {
    fs.writeFileSync(cachePath, JSON.stringify(analysisCache, null, 2), 'utf8');
  } catch {
    console.error('[Vision Service] Failed to write analysis cache.');
  }
}

const normalizeApiBaseUrl = (value) => String(value || '').trim().replace(/\/$/, '');

const isVisionModelId = (modelId) => {
  const normalized = String(modelId || '').toLowerCase();
  return normalized.includes('vision') || normalized.includes('vl') || normalized.includes('multimodal');
};

// Snapshot a usable destination before asynchronous work; callers recheck it before sending.
const configuredFallback = (config) => {
  if (['fallbackUrl', 'fallbackModel', 'fallbackApiKey'].some(field => config[field] != null && typeof config[field] !== 'string')) return null;
  const url = config.fallbackUrl ? config.fallbackUrl.trim() : 'https://api.openai.com/v1';
  const model = config.fallbackModel ? config.fallbackModel.trim() : 'gpt-4o';
  const key = config.fallbackApiKey ? config.fallbackApiKey.trim() : '';
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    const isOpenAi = hostname === 'openai.com' || hostname.endsWith('.openai.com');
    if (!model || (isOpenAi && !key)) return null;
    return { url, model, key };
  } catch { return null; }
};

/**
 * Resolve only a model present in the live OpenAI-compatible catalog. An
 * explicitly configured ID is the operator's choice, not proof of image
 * capability. Automatic discovery remains conservative about model names.
 */
async function discoverVisionModel(apiBaseUrl, configuredModel = '', apiKey = '') {
  const auth = apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {};
  const response = await fetch(`${apiBaseUrl}/models`, { signal: AbortSignal.timeout(5000), redirect: 'error', ...auth });
  if (!response.ok) return null;
  const data = await response.json();
  const models = Array.isArray(data.data) ? data.data : [];
  const liveIds = models
    .map((model) => String(model?.id || '').trim())
    .filter(Boolean);
  const preferred = String(configuredModel || '').trim();
  if (preferred && liveIds.includes(preferred)) {
    return preferred;
  }
  if (preferred && !liveIds.includes(preferred)) {
    console.warn('[Vision Service] Configured vision model is not live; using capability discovery.');
  }
  return liveIds.find(isVisionModelId) || null;
}

/**
 * 🖼️ fetchImageBase64
 * Downloads a remote image from URL and returns its base64 string.
 */
async function fetchImageBase64(imageUrl) {
  try {
    const response = await fetch(imageUrl);
    if (!response.ok) {
      throw new Error(`HTTP Error ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return buffer.toString('base64');
  } catch (err) {
    console.error('[Vision Service] Failed to fetch image.');
    return null;
  }
}

/**
 * 👁️ analyzeImageContent
 * Uses configured primary vision API, with a fallback to configured secondary API.
 * Returns precise weather/time tags.
 */
async function analyzeImageContent(imageUrl) {
  initCache();

  // 1. Check cache first
  if (analysisCache[imageUrl]) {
    return analysisCache[imageUrl];
  }

  // Retrieve configuration from screensaverState
  const config = screensaverState.visionConfig || {};
  const primaryUrl = normalizeApiBaseUrl(config.apiUrl);
  const primaryModel = String(config.model || '').trim();
  const primaryKey = config.apiKey ? config.apiKey.trim() : '';
  const fallbackAllowedInitially = Boolean(screensaverState.allowOpenAiFallback);
  const consentRevision = screensaverState.fallbackConsentRevision;
  const settingsRevision = screensaverState.visionSettingsRevision;
  const fallbackSnapshot = configuredFallback(config);
  // Fence results after every awaited fallback operation as consent may be revoked
  // while bytes are already in flight. Previously transmitted bytes cannot be recalled.
  const fallbackStillAuthorized = () => {
    const current = configuredFallback(screensaverState.visionConfig || {});
    return fallbackAllowedInitially && screensaverState.allowOpenAiFallback && fallbackSnapshot && current &&
      screensaverState.fallbackConsentRevision === consentRevision &&
      screensaverState.visionSettingsRevision === settingsRevision &&
      ['url', 'model', 'key'].every(field => current[field] === fallbackSnapshot[field]);
  };
  const primaryUnchanged = () => {
    const current = screensaverState.visionConfig || {};
    return normalizeApiBaseUrl(current.apiUrl) === primaryUrl &&
      String(current.model || '').trim() === primaryModel &&
      (current.apiKey ? current.apiKey.trim() : '') === primaryKey;
  };

  if (!primaryUrl) {
    console.warn('[Vision Service] Vision API is not configured. Skipping background content analysis.');
    return null;
  }

  let activeModel;
  try {
    activeModel = await discoverVisionModel(primaryUrl, primaryModel, primaryKey);
  } catch (err) {
    console.warn('[Vision Service] Failed to discover a live vision model.');
  }

  if (!activeModel) {
    console.warn('[Vision Service] No live vision-capable model is exposed by the primary API.');
    const currentFallback = configuredFallback(screensaverState.visionConfig || {});
    if (!fallbackAllowedInitially || !screensaverState.allowOpenAiFallback || !fallbackSnapshot || !currentFallback ||
        (screensaverState.fallbackConsentRevision !== consentRevision || screensaverState.visionSettingsRevision !== settingsRevision) || ['url', 'model', 'key'].some(field => currentFallback[field] !== fallbackSnapshot[field])) return null;
  }

  console.log('[Vision Service] Analyzing image content.');

  // 2. Fetch image base64
  const imgB64 = await fetchImageBase64(imageUrl);
  if (!imgB64) {
    return null;
  }
  if (!primaryUnchanged()) return null;

  const promptText = 'Analyze this image and determine which weather and time conditions apply. ' +
                     'Return ONLY a valid JSON object with the following boolean keys: "isSunny", "isCloudy", "isRain", "isSnowy", "isNight". ' +
                     'Ensure "isSunny" is true if it is bright, sunny, or clear daylight. ' +
                     '"isCloudy" is true if it features mist, fog, clouds, overcast, or twilight. ' +
                     '"isRain" is true if it is actively raining, stormy, or features wet streams/lakes/rain. ' +
                     '"isSnowy" is true if it has snow, ice, or winter alpine frost. ' +
                     '"isNight" is true if it is dark, sunset, starry space, twilight, or night. ' +
                     'Do not include any markdown block formatting, code backticks, or extra text.';

  const payload = {
    model: activeModel,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: promptText
          },
          {
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${imgB64}` }
          }
        ]
      }
    ],
    max_tokens: 150
  };

  let analysisSuccess = false;
  let rawContent = '';

  // --- Step 4. Try primary API inference only when a model is available ---
  if (activeModel) try {
    const headers = { 'Content-Type': 'application/json' };
    if (primaryKey) {
      headers['Authorization'] = `Bearer ${primaryKey}`;
    }

    console.log('[Vision Service] Attempting primary inference.');
    const response = await fetch(`${primaryUrl}/chat/completions`, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload),
      redirect: 'error', // Do not forward photo data to a redirected endpoint.
      signal: AbortSignal.timeout(45000)
    });

    if (response.ok) {
      const resData = await response.json();
      if (resData.choices && resData.choices[0] && resData.choices[0].message) {
        rawContent = resData.choices[0].message.content.trim();
        analysisSuccess = true;
        console.log('[Vision Service] Primary inference completed successfully.');
      }
    } else {
      console.warn('[Vision Service] Primary inference failed.');
    }
  } catch (err) {
    console.warn('[Vision Service] Primary inference connection error.');
  }

  // --- Step 5. Fallback to secondary/OpenAI if primary failed ---
  if (!analysisSuccess) {
    const currentFallback = configuredFallback(screensaverState.visionConfig || {});
    if (!fallbackAllowedInitially || !screensaverState.allowOpenAiFallback || !fallbackSnapshot ||
        (screensaverState.fallbackConsentRevision !== consentRevision || screensaverState.visionSettingsRevision !== settingsRevision) || !currentFallback ||
        ['url', 'model', 'key'].some(field => currentFallback[field] !== fallbackSnapshot[field])) {
      console.warn('[Vision Service] Fallback disabled, invalid or changed during analysis. Skipping fallback.');
      return null;
    }
    const { url: fallbackUrl, model: fallbackModel, key: fallbackKey } = fallbackSnapshot;

    try {
      payload.model = fallbackModel;
      const headers = { 'Content-Type': 'application/json' };
      if (fallbackKey) {
        headers['Authorization'] = `Bearer ${fallbackKey}`;
      }

      console.log('[Vision Service] Attempting fallback inference.');
      const response = await fetch(`${fallbackUrl}/chat/completions`, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
        redirect: 'error', // Preserve the configured fallback's privacy boundary.
        signal: AbortSignal.timeout(30000)
      });

      if (!response.ok) {
        throw new Error(`Fallback API Error: ${response.status}`);
      }

      const resData = await response.json();
      if (!fallbackStillAuthorized()) return null;
      rawContent = resData.choices[0].message.content.trim();
      analysisSuccess = true;
      console.log('[Vision Service] Fallback inference completed successfully.');
    } catch (err) {
      console.error('[Vision Service] Fallback inference failed.');
      return null;
    }
  }

  // --- Step 6. Parse and validate JSON results ---
  try {
    const cleanJson = rawContent.replace(/```json/g, '').replace(/```/g, '').trim();
    const result = JSON.parse(cleanJson);

    const validatedResult = {
      isSunny: !!result.isSunny,
      isCloudy: !!result.isCloudy,
      isRain: !!result.isRain,
      isSnowy: !!result.isSnowy,
      isNight: !!result.isNight,
      analyzedAt: Date.now()
    };

    console.log('[Vision Service] Analysis success:', validatedResult);

    analysisCache[imageUrl] = validatedResult;
    saveCache();

    return validatedResult;
  } catch (err) {
    console.error('[Vision Service] JSON parsing failed for provider response.');
    return null;
  }
}

module.exports = {
  analyzeImageContent,
  discoverVisionModel,
  isVisionModelId,
  normalizeApiBaseUrl
};
