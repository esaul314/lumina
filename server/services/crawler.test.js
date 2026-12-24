// Offline source-boundary regressions; no global fetch, private cache or credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { crawlAllCollections, fetchUnsplashImages, fetchAicImages } = require('./crawler.js');

const ok = (data) => ({ ok: true, status: 200, json: async () => data });
const denied = (status) => ({ ok: false, status, json: async () => { throw Error('Must not decode a rejected response'); } });
const reddit = (id) => ok({ data: { children: [{ data: { title: 'Sunny fixture', author: 'fixture', url: `https://example.test/${id}.jpg` } }] } });
const unsplash = (id) => ok({ results: [{ width: 1200, height: 800, urls: { raw: `https://images.unsplash.com/${id}` }, description: 'Fixture image' }] });
const cached = () => ({
  A: [{ url: 'https://example.test/cached.jpg', title: 'Saved', rating: 10, loved: true, comment: 'Keep me' }],
  B: [{ url: 'https://example.test/legacy.jpg', title: 'Legacy', cropPercent: 42 }]
});
const feeds = () => Object.fromEntries(['A', 'B'].map(category => [category, {
  reddit: { enabled: true, subreddits: ['first', 'second', 'third'] },
  unsplash: { enabled: true, keywords: ['forest', { keywords: ['mist', 'rain'], timeStart: '06:00', timeEnd: '10:00' }] }
}]));
const crawl = (fetchImpl, collections = cached(), options = {}) => crawlAllCollections(
  collections, feeds(), null, [], null, () => new Date('2026-11-24T00:00:00Z'),
  { fetchImpl, requestTimeoutMs: 1000, ...options }
);

for (const [status, kind] of [[401, 'authentication'], [403, 'policy'], [429, 'rate-limit'], [503, 'service']]) {
  test(`HTTP${status} stops each rejected source once across variants, queries and pools`, async () => {
    const calls = [];
    const input = cached(), before = structuredClone(input);
    const result = await crawl(async url => { calls.push(url); return denied(status); }, input);
    assert.equal(calls.filter(url => url.includes('reddit.com')).length, 1);
    assert.equal(calls.filter(url => url.includes('unsplash.com')).length, 1);
    assert.deepEqual(result.providerFailures, [
      { provider: 'reddit', kind, status }, { provider: 'unsplash', kind, status }
    ]);
    assert.equal(result.updatedAny, false);
    assert.deepEqual(result.updatedCollections, before);
    assert.deepEqual(input, before);
  });
}

test('a rejected source does not suppress healthy sources, timed keywords or a fresh recovery pass', async () => {
  const calls = [];
  const partial = await crawl(async url => {
    calls.push(url);
    return url.includes('reddit.com') ? denied(403) : unsplash(String(calls.length));
  });
  assert.equal(partial.providerFailures.length, 1);
  assert.equal(partial.updatedAny, true);
  assert.ok(partial.updatedCollections.A.some(photo => photo.queryKeyword === 'mist'
    && photo.timeRanges[0].start === '06:00'));
  assert.equal(partial.updatedCollections.A[0].comment, 'Keep me');
  const recovered = await crawl(async url => url.includes('reddit.com') ? reddit('recovered') : ok({ results: [] }));
  assert.deepEqual(recovered.providerFailures, []);
  assert.ok(recovered.updatedCollections.A.some(photo => photo.url.endsWith('recovered.jpg')));
});


test('the declarative parameter traversal retains legacy iterable inputs', async () => {
  const configs = { A: { reddit: { enabled: true, subreddits: new Set(['first', 'second']) } } };
  const calls = [];
  const result = await crawlAllCollections(cached(), configs, null, [], null, undefined, {
    fetchImpl: async url => { calls.push(url); return ok({ data: { children: [] } }); }
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('/first/'));
  assert.ok(calls[1].includes('/second/'));
  assert.deepEqual(result.providerFailures, []);
});

test('size-target suppression is reported without changing saved photos', async () => {
  const originals = Array.from({ length: 20 }, (_, index) => ({ url: `https://example.test/old-${index}` }));
  const pools = { A: originals };
  const unsplashOnly = { A: { unsplash: { enabled: true, keywords: ['fixture'] } } };
  const twoSources = { A: { ...unsplashOnly.A, reddit: { enabled: true, subreddits: ['fixture'] } } };
  let requests = 0;
  const crawlAt = (maxPhotos, fetchImpl, config = unsplashOnly, input = pools) => crawlAllCollections(
    input, config, null, [], { A: { maxPhotos, retentionDays: 30 } },
    () => new Date('2026-11-24T00:00:00Z'), { fetchImpl }
  );
  const fetchNew = async url => String(url).includes('reddit.com')
    ? reddit(`synthetic-${++requests}`) : unsplash(`synthetic-${++requests}`);
  const blocked = await crawlAt(20, fetchNew, twoSources);
  assert.equal(blocked.updatedAny, false);
  assert.deepEqual(blocked.updatedCollections, pools);
  assert.deepEqual(blocked.sizeTargetBlockedPools, ['A']);
  assert.equal(pools.A.length, 20);

  const room = await crawlAt(21, fetchNew);
  assert.equal(room.updatedAny, true);
  assert.equal(room.updatedCollections.A.length, 21);
  assert.equal(room.sizeTargetBlockedPools, undefined);

  const mixed = await crawlAt(20, fetchNew, twoSources, { A: originals.slice(0, 19) });
  assert.equal(mixed.updatedAny, true);
  assert.equal(mixed.updatedCollections.A.length, 20);
  assert.deepEqual(mixed.sizeTargetBlockedPools, ['A']);

  const empty = await crawlAt(20, async () => ok({ results: [] }));
  assert.equal(empty.updatedAny, false);
  assert.equal(empty.sizeTargetBlockedPools, undefined);
});

test('a query-local404 does not disable the whole source', async () => {
  let redditCalls = 0;
  const result = await crawl(async url => {
    if (!url.includes('reddit.com')) return ok({ results: [] });
    redditCalls += 1;
    return redditCalls === 1 ? denied(404) : reddit('after-miss');
  });
  assert.equal(redditCalls, 6);
  assert.deepEqual(result.providerFailures, []);
  assert.ok(result.updatedCollections.A.some(photo => photo.url.endsWith('after-miss.jpg')));
});

test('malformed Unsplash image rows do not discard later valid results', async () => {
  let calls = 0;
  const valid = id => ({ width: 1200, height: 800, urls: { raw: `https://images.unsplash.com/${id}` }, description: 'Fixture' });
  const photos = await fetchUnsplashImages('fixture', 20, async () => {
    calls++;
    if (calls === 1) return ok({ results: [null, {}, { urls: {} }, { urls: { raw: 42 } },
      { ...valid('excluded'), premium: true }, valid('same-page')] });
    return ok({ results: [valid('must-not-fetch')] });
  });
  assert.equal(calls, 1, 'malformed input must not increase provider requests');
  assert.deepEqual(photos.map(photo => photo.url), ['https://images.unsplash.com/same-page']);
});

test('excluded premium rows without image URLs do not stop later Unsplash variants', async () => {
  let calls = 0;
  const photos = await fetchUnsplashImages('fixture', 20, async () => {
    calls++;
    if (calls === 1) return ok({ results: [{ premium: true }] });
    if (calls === 2) return unsplash('after-premium');
    return ok({ results: [] });
  });
  assert.equal(calls, 3);
  assert.equal(photos.length, 1);
  assert.ok(photos[0].url.includes('after-premium'));
});

test('malformed Unsplash response preserves good rows and reaches the recrawl warning', async () => {
  const { createRecrawlJobService } = require('../jobs/recrawl.js');
  const collections = cached(), calls = [], events = [];
  const state = { feedConfigs: feeds(), searchKeywords: {}, currentCategory: 'A' };
  const service = createRecrawlJobService({
    state, collections, io: { emit: (event, payload) => events.push({ event, payload }) },
    crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(
      rows, configs, keywords, excluded, policies, () => new Date('2026-11-24T00:00:00Z'),
      { fetchImpl: async url => {
        calls.push(url);
        return url.includes('reddit.com') ? reddit('healthy')
          : ok({ results: [null, { width: 1200, height: 800, urls: { raw: 'https://images.unsplash.com/safe' }, description: 'Fixture' }] });
      }, requestTimeoutMs: 1000 }),
    persistCollections: () => {}, buildActiveFeed: (_categories, rows) => rows.A,
    getActiveCategories: () => ['A'], broadcastStateSync: () => {},
    triggerImageAnalysisBackground: async () => {}, createJobId: () => 'malformed-fixture'
  });
  await service.submit({ categories: ['A'] }); await service.waitForIdle();
  const job = service.getLatestJob();
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(job.result.providerFailures, [{ provider: 'unsplash', kind: 'malformed-response' }]);
  assert.match(job.progress.message, /warnings: unsplash \(malformed-response\)/);
  assert.equal(calls.filter(url => url.includes('unsplash.com')).length, 1);
  assert.ok(collections.A.some(photo => photo.url.includes('unsplash.com/safe')));
  assert.ok(collections.A.some(photo => photo.url.endsWith('healthy.jpg')));
  assert.equal(collections.A[0].comment, 'Keep me');
  assert.match(events.findLast(({event}) => event === 'job-status').payload.progress.message, /malformed-response/);
});

test('successful Unsplash results survive a later HTTP rejection in the same query', async () => {
  let calls = 0;
  const photos = await fetchUnsplashImages('fixture', 20, async () => ++calls === 1 ? unsplash('first-good') : denied(401));
  assert.equal(calls, 2);
  assert.equal(photos.length, 1);
  assert.ok(photos[0].url.includes('first-good'));
});


test('rejected-body cleanup cannot replace HTTP status or discard earlier photos', async () => {
  let calls = 0;
  const result = await crawl(async url => {
    if (url.includes('reddit.com')) return ok({ data: { children: [] } });
    calls++;
    if (calls === 1) return unsplash('keep-before-rejection');
    const body = new ReadableStream({ start(controller) { controller.error(Error('body failed')); } });
    return new Response(body, { status: 503 });
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.providerFailures, [{ provider: 'unsplash', kind: 'service', status: 503 }]);
  assert.ok(result.updatedCollections.A.some(photo => photo.url.includes('keep-before-rejection')));
  assert.equal(result.updatedCollections.A[0].comment, 'Keep me');
});

for (const [label, failure, kind] of [
  ['transport', async () => { throw Error('offline'); }, 'transport'],
  ['decoding', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad JSON'); } }), 'decoding']
]) {
  test(`${label} failure is bounded per source without losing saved data`, async () => {
    let calls = 0;
    const result = await crawl(async (...args) => { calls++; return failure(...args); });
    assert.equal(calls, 2);
    assert.deepEqual(result.providerFailures.map(({ kind }) => kind), [kind, kind]);
    assert.deepEqual(result.updatedCollections, cached());
  });
}

test('headers and a stalled JSON body both respect the per-request deadline', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/ready') return res.end('ready');
    hits++;
    if (hits === 1) res.writeHead(200, { 'content-type': 'application/json' }).write('{');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const local = `http://127.0.0.1:${server.address().port}/`;
    // Warm native fetch outside the deadline; test stalls, not cold-start scheduling.
    await (await fetch(local + 'ready')).text();
    const result = await crawl((_url, options) => fetch(local, options), cached(), { requestTimeoutMs: 500 });
    assert.equal(hits, 2);
    assert.deepEqual(result.providerFailures.map(({ kind }) => kind), ['timeout', 'timeout']);
    assert.deepEqual(result.updatedCollections, cached());
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});


const wallhavenResponse = id => ok({ data: [{ id, path: `https://wallhaven.example.test/${id}.jpg`, uploader: { username: 'Fixture' } }] });
const wallhavenConfigs = () => Object.fromEntries(['A', 'B'].map(category => [category, {
  wallhaven: { enabled: true, keywords: ['forest', { keywords: ['mist', 'rain'], timeStart: '06:00', timeEnd: '10:00' }] }
}]));
const wallhavenCrawl = (fetchImpl, collections = cached(), options = {}) => crawlAllCollections(
  collections, wallhavenConfigs(), null, [], null, () => new Date('2026-11-24T00:00:00Z'),
  { fetchImpl, requestTimeoutMs: 1000, ...options }
);

// Source-local module fixture: no global fetch/cache/env patches or provider calls.
function isolatedCrawler(fetchImpl) {
  const fs = require('node:fs'), path = require('node:path'), { createRequire } = require('node:module');
  const { compileFunction } = require('node:vm');
  const filename = path.join(__dirname, 'crawler.js'), localRequire = createRequire(filename), module = { exports: {} };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'fetch', 'console'], { filename })(
    module, name => name === '../config/env.js' ? { readEnvVar: (_name, fallback = '') => fallback } : localRequire(name),
    fetchImpl, { log() {}, warn() {}, error() {} }
  );
  return module.exports;
}

for (const [status, kind] of [[401, 'authentication'], [403, 'policy'], [429, 'rate-limit'], [503, 'service']]) {
  test(`Wallhaven HTTP${status} is bounded once across pools/timed queries without losing cached metadata`, async () => {
    const input = cached(), before = structuredClone(input); let calls = 0;
    const result = await wallhavenCrawl(async () => { calls++; return denied(status); }, input);
    assert.equal(calls, 1);
    assert.deepEqual(result.providerFailures, [{ provider: 'wallhaven', kind, status }]);
    assert.equal(result.updatedAny, false); assert.deepEqual(result.updatedCollections, before); assert.deepEqual(input, before);
  });
}

test('Wallhaven retains accepted earlier queries and a fresh pass recovers with timed metadata/SFW parameters', async () => {
  let calls = 0;
  const partial = await wallhavenCrawl(async () => ++calls === 1 ? wallhavenResponse('first') : denied(429));
  assert.equal(calls, 2); assert.equal(partial.updatedCollections.A[0].comment, 'Keep me');
  assert.ok(partial.updatedCollections.A.some(photo => photo.url.endsWith('/first.jpg')));
  assert.deepEqual(partial.updatedCollections.B, cached().B);
  calls = 0;
  const recovered = await wallhavenCrawl(async (url, options) => {
    assert.ok(url.includes('purity=100') && url.includes('ratios=16x9,16x10'));
    assert.match(options.headers['User-Agent'], /^LuminaScreensaver\//);
    return wallhavenResponse(`recovered-${++calls}`);
  });
  assert.equal(calls, 6); assert.deepEqual(recovered.providerFailures, []);
  const mist = recovered.updatedCollections.A.find(photo => photo.queryKeyword === 'mist');
  assert.deepEqual(mist.timeRanges, [{ start: '06:00', end: '10:00' }]);
  assert.equal(mist.source, 'wallhaven'); assert.equal(mist.addedAt, '2026-11-24T00:00:00.000Z');
});

test('a Wallhaven query-local404 does not disable healthy later queries', async () => {
  let calls = 0;
  const result = await wallhavenCrawl(async () => ++calls === 1 ? denied(404) : wallhavenResponse(String(calls)));
  assert.equal(calls, 6); assert.deepEqual(result.providerFailures, []); assert.equal(result.updatedAny, true);
});

for (const [label, failure, kind] of [
  ['transport', async () => { throw new Error('offline'); }, 'transport'],
  ['decoding', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad JSON'); } }), 'decoding'],
  ['null transport', async () => { throw null; }, 'transport']
]) {
  test(`Wallhaven ${label} failure stays run-local and preserves saved data`, async () => {
    let calls = 0; const result = await wallhavenCrawl(async (...args) => { calls++; return failure(...args); });
    assert.equal(calls, 1); assert.equal(result.providerFailures[0].kind, kind);
    assert.deepEqual(result.updatedCollections, cached());
  });
}

for (const stage of ['headers', 'body']) {
  test(`Wallhaven stalled ${stage} respects a configured request deadline and stops later work`, { timeout: 15000 }, async () => {
    let hits = 0;
    const server = http.createServer((req, res) => { if (req.url === '/warmup') return res.end('ready'); hits++; if (stage === 'body') res.writeHead(200, { 'content-type': 'application/json' }).write('{'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      await (await fetch(url + 'warmup')).text();
      const result = await wallhavenCrawl((_url, options) => fetch(url, options), cached(), { requestTimeoutMs: 1000 });
      assert.equal(hits, 1); assert.equal(result.providerFailures[0].kind, 'timeout');
      assert.deepEqual(result.updatedCollections, cached());
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  });
}

for (const primary of [false, true]) {
  test(`keyless AI fallback shares the Wallhaven budget with primary enabled=${primary}`, async () => {
    const urls = [];
    const fetchImpl = async url => {
      urls.push(url);
      return url.includes('wallhaven.cc') ? denied(429)
        : ok({ images: [{ src: 'https://lexica.example.test/healthy.jpg', prompt: 'Fixture', width: 1200, height: 800 }] });
    };
    const service = isolatedCrawler(fetchImpl), input = { 'AI Creations': cached().A };
    const result = await service.crawlAllCollections(input, { 'AI Creations': {
      midjourney: { enabled: true }, wallhaven: { enabled: primary, keywords: ['first', 'second'] }
    } }, null, [], null, () => new Date('2026-11-24T00:00:00Z'), { fetchImpl });
    assert.equal(urls.filter(url => url.includes('wallhaven.cc')).length, 1);
    assert.equal(urls.filter(url => url.includes('lexica.art')).length, 1);
    assert.deepEqual(result.providerFailures, [{ provider: 'wallhaven', kind: 'rate-limit', status: 429 }]);
    assert.ok(result.updatedCollections['AI Creations'].some(photo => photo.source === 'lexica'));
    assert.equal(result.updatedCollections['AI Creations'][0].comment, 'Keep me');
  });
}

test('healthy keyless fallback keeps Lexica concurrent and preserves round-robin source identity/cardinality', async () => {
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const calls = [];
  const service = isolatedCrawler(async url => {
    if (url.includes('lexica.art')) {
      calls.push('lexica');
      return ok({ images: [1, 2].map(n => ({ src: `https://lexica.example.test/${n}.jpg`, prompt: 'Fixture', width: 1200, height: 800 })) });
    }
    const number = calls.filter(value => value.startsWith('wall')).length + 1;
    calls.push(`wall${number}`);
    if (number === 1) { entered(); await blocked; }
    return ok({ data: [1, 2].map(n => ({ id: `${number}-${n}`, path: `https://wallhaven.example.test/${number}-${n}.jpg` })) });
  });
  const pending = service.fetchMidjourneyImages(2); await started;
  assert.deepEqual(calls, ['lexica', 'wall1']); release(); const result = await pending;
  assert.deepEqual(calls, ['lexica', 'wall1', 'wall2']);
  assert.deepEqual(result.map(photo => photo.url), [
    'https://lexica.example.test/1.jpg', 'https://wallhaven.example.test/1-1.jpg', 'https://wallhaven.example.test/2-1.jpg',
    'https://lexica.example.test/2.jpg', 'https://wallhaven.example.test/1-2.jpg', 'https://wallhaven.example.test/2-2.jpg'
  ]);
  assert.deepEqual(result.map(photo => photo.source), ['lexica', 'wallhaven', 'wallhaven', 'lexica', 'wallhaven', 'wallhaven']);
});


const aicResponse = id => ok({ data: [{ image_id: id, title: 'Fixture art', artist_title: 'Fixture Artist' }] });
const aicConfigs = () => Object.fromEntries(['A', 'B'].map(category => [category, {
  artic: { enabled: true, keywords: ['forest', { keywords: ['mist', 'rain'], timeStart: '06:00', timeEnd: '10:00' }] }
}]));
const aicCrawl = (fetchImpl, collections = cached(), options = {}) => crawlAllCollections(
  collections, aicConfigs(), null, [], null, () => new Date('2026-11-24T00:00:00Z'),
  { fetchImpl, requestTimeoutMs: 1000, ...options }
);

for (const [status, kind] of [[401, 'authentication'], [403, 'policy'], [429, 'rate-limit'], [503, 'service']]) {
  test('Art Institute HTTP' + status + ' stops once across pools/timed queries and preserves human metadata', async () => {
    const input = cached(), before = structuredClone(input); let calls = 0;
    const result = await aicCrawl(async () => { calls++; return denied(status); }, input);
    assert.equal(calls, 1);
    assert.deepEqual(result.providerFailures, [{ provider: 'artic', kind, status }]);
    assert.equal(result.updatedAny, false); assert.deepEqual(result.updatedCollections, before); assert.deepEqual(input, before);
  });
}

test('Art Institute keeps earlier accepted queries and recovers with timed IIIF metadata on the next run', async () => {
  let calls = 0;
  const partial = await aicCrawl(async () => ++calls === 1 ? aicResponse('first') : denied(403));
  assert.equal(calls, 2); assert.equal(partial.updatedCollections.A[0].comment, 'Keep me');
  assert.ok(partial.updatedCollections.A.some(photo => photo.url.includes('/first/full/843,/0/default.jpg')));
  assert.deepEqual(partial.updatedCollections.B, cached().B);
  calls = 0;
  const recovered = await aicCrawl(async (url, options) => {
    const target = new URL(url);
    assert.equal(target.hostname, 'api.artic.edu'); assert.equal(target.searchParams.get('limit'), '10');
    assert.equal(target.searchParams.get('fields'), 'id,title,image_id,artist_title');
    assert.match(options.headers['User-Agent'], /^LuminaScreensaver\//);
    return aicResponse('recovered-' + ++calls);
  });
  assert.equal(calls, 6); assert.deepEqual(recovered.providerFailures, []);
  const mist = recovered.updatedCollections.A.find(photo => photo.queryKeyword === 'mist');
  assert.deepEqual(mist.timeRanges, [{ start: '06:00', end: '10:00' }]);
  assert.equal(mist.source, 'artic'); assert.equal(mist.author, 'Fixture Artist');
  assert.equal(mist.addedAt, '2026-11-24T00:00:00.000Z');
  assert.ok(mist.url.startsWith('https://www.artic.edu/iiif/2/'));
});

test('an Art Institute query-local404 permits healthy later queries', async () => {
  let calls = 0;
  const result = await aicCrawl(async () => ++calls === 1 ? denied(404) : aicResponse(String(calls)));
  assert.equal(calls, 6); assert.deepEqual(result.providerFailures, []); assert.equal(result.updatedAny, true);
});

for (const [label, failure, kind] of [
  ['transport', async () => { throw Error('offline'); }, 'transport'],
  ['decoding', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad JSON'); } }), 'decoding'],
  ['null transport', async () => { throw null; }, 'transport']
]) {
  test('Art Institute ' + label + ' is bounded without losing the saved collection', async () => {
    let calls = 0; const result = await aicCrawl(async (...args) => { calls++; return failure(...args); });
    assert.equal(calls, 1); assert.equal(result.providerFailures[0].kind, kind);
    assert.deepEqual(result.updatedCollections, cached());
  });
}

for (const stage of ['headers', 'body']) {
  test('Art Institute stalled ' + stage + ' observes a configured deadline and stops later queries', { timeout: 15000 }, async () => {
    let hits = 0;
    const server = http.createServer((req, res) => { if (req.url === '/warmup') return res.end('ready'); hits++; if (stage === 'body') res.writeHead(200, { 'content-type': 'application/json' }).write('{'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = 'http://127.0.0.1:' + server.address().port + '/';
      // Warm Node's lazy HTTP client outside the measured provider deadline.
      await (await fetch(url + 'warmup')).text();
      const result = await aicCrawl((_url, options) => fetch(url, options), cached(), { requestTimeoutMs: 1000 });
      assert.equal(hits, 1); assert.equal(result.providerFailures[0].kind, 'timeout');
      assert.deepEqual(result.updatedCollections, cached());
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  });
}

test('Art Institute concrete request preserves query/count, IIIF base, missing-image filtering and display defaults', async () => {
  const title = 'A'.repeat(60);
  const photos = await fetchAicImages('mist & rain', 3, async (url, options) => {
    const target = new URL(url);
    assert.equal(target.searchParams.get('q'), 'mist & rain'); assert.equal(target.searchParams.get('limit'), '3');
    assert.match(options.headers['User-Agent'], /^LuminaScreensaver\//);
    return ok({ config: { iiif_url: 'https://iiif.example.test/base' }, data: [
      { image_id: 'one', title, artist_title: 'Author' }, { title: 'No image' }, { image_id: 'two' }
    ] });
  });
  assert.deepEqual(photos, [
    { url: 'https://iiif.example.test/base/one/full/843,/0/default.jpg', title: 'A'.repeat(52) + '...', author: 'Author',
      source: 'artic', isNight: false, isRain: false, isSunny: true, isCloudy: false, isSnowy: false },
    { url: 'https://iiif.example.test/base/two/full/843,/0/default.jpg', title: 'mist & rain Artwork', author: 'Unknown Artist',
      source: 'artic', isNight: false, isRain: false, isSunny: true, isCloudy: false, isSnowy: false }
  ]);
});


const unsplashOnlyConfigs = () => Object.fromEntries(['A', 'B'].map(category => [category, {
  unsplash: { enabled: true, keywords: [{ keywords: ['mist', 'rain'], timeStart: '06:00', timeEnd: '10:00' }, 'forest'] }
}]));
const partialUnsplashCrawl = (fetchImpl, collections = cached(), options = {}) => crawlAllCollections(
  collections, unsplashOnlyConfigs(), null, [], null, () => new Date('2026-11-24T00:00:00Z'),
  { fetchImpl, requestTimeoutMs: 1000, ...options }
);

for (const [label, failure, kind] of [
  ['transport', async () => { throw Error('later offline'); }, 'transport'],
  ['decoding', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('later bad JSON'); } }), 'decoding'],
  ['null transport', async () => { throw null; }, 'transport']
]) {
  test('accepted Unsplash query photos survive later ' + label + ' with warnings/metadata and next-run recovery', async () => {
    const input = cached(), before = structuredClone(input); let calls = 0;
    const result = await partialUnsplashCrawl(async (...args) => ++calls === 1 ? unsplash('accepted-first') : failure(...args), input);
    assert.equal(calls, 2); assert.equal(result.updatedAny, true);
    assert.deepEqual(result.providerFailures, [{ provider: 'unsplash', kind }]);
    assert.deepEqual(input, before); assert.equal(result.updatedCollections.A[0].comment, 'Keep me');
    assert.deepEqual(result.updatedCollections.B, before.B);
    const accepted = result.updatedCollections.A.find(photo => photo.url.includes('accepted-first'));
    assert.equal(accepted.source, 'unsplash'); assert.equal(accepted.author, 'Unsplash Photographer');
    assert.equal(accepted.queryKeyword, 'mist'); assert.equal(accepted.addedAt, '2026-11-24T00:00:00.000Z');
    assert.deepEqual(accepted.timeRanges, [{ start: '06:00', end: '10:00' }]);
    let recoveryCalls = 0;
    const recovered = await partialUnsplashCrawl(async () => unsplash('recovered-' + ++recoveryCalls));
    assert.equal(recoveryCalls, 18); assert.deepEqual(recovered.providerFailures, []);
    assert.ok(recovered.updatedCollections.B.some(photo => photo.url.includes('recovered-')));
  });
}

for (const stage of ['headers', 'body']) {
  test('accepted Unsplash variant survives a later stalled ' + stage + ' deadline without repeating source work', { timeout: 15000 }, async () => {
    let hits = 0, calls = 0;
    const server = http.createServer((req, res) => { if (req.url === '/warmup') return res.end('ready'); hits++; if (stage === 'body') res.writeHead(200, { 'content-type': 'application/json' }).write('{'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const local = 'http://127.0.0.1:' + server.address().port + '/';
      await (await fetch(local + 'warmup')).text();
      const result = await partialUnsplashCrawl((_url, options) => ++calls === 1
        ? Promise.resolve(unsplash('before-timeout')) : fetch(local, options), cached(), { requestTimeoutMs: 1000 });
      assert.equal(calls, 2); assert.equal(hits, 1);
      assert.deepEqual(result.providerFailures, [{ provider: 'unsplash', kind: 'timeout' }]);
      assert.ok(result.updatedCollections.A.some(photo => photo.url.includes('before-timeout')));
      assert.equal(result.updatedCollections.A[0].comment, 'Keep me');
      assert.deepEqual(result.updatedCollections.B, cached().B);
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  });
}

test('unfinished Unsplash results keep count/dedup/landscape/premium policy and normalized display metadata', async () => {
  let calls = 0;
  const item = (id, extras = {}) => ({
    width: 1200, height: 800, urls: { raw: 'https://images.unsplash.com/' + id },
    description: 'l'.repeat(70), user: { name: 'Fixture Author' }, ...extras
  });
  const photos = await fetchUnsplashImages('fixture', 2, async () => {
    calls++;
    if (calls > 1) throw new Error('later transport');
    return ok({ results: [
      item('first?ixid=one'), item('first?ixid=two'), item('portrait', { width: 800, height: 1200 }),
      item('premium', { premium: true }), item('plus', { plus: true }), item('second'), item('third')
    ] });
  });
  assert.equal(calls, 2); assert.equal(photos.length, 2);
  assert.deepEqual(photos.map(photo => photo.url), [
    'https://images.unsplash.com/first?q=80&w=2560&auto=format&fit=crop', 'https://images.unsplash.com/second'
  ]);
  assert.equal(photos[0].title, 'L' + 'l'.repeat(51) + '...');
  assert.deepEqual(photos.map(({ author, source, isNight, isRain, isSunny, isCloudy, isSnowy }) =>
    ({ author, source, isNight, isRain, isSunny, isCloudy, isSnowy })), Array.from({ length: 2 }, () => ({
      author: 'Fixture Author', source: 'unsplash', isNight: false, isRain: false, isSunny: true, isCloudy: false, isSnowy: false
    })));
});


// Fixture-local absent credentials never mutate process.env or turn undefined into a string.
// Assertions stay outside adapter try/catch boundaries, after transport AND JSON have settled.
const daytimePhoto = { isNight: false, isRain: false, isSunny: true, isCloudy: false, isSnowy: false };
const providerFixtures = [
  {
    name: 'MetMuseum', invoke: service => service.fetchMetMuseumImages('mist & rain', 1),
    requests: [
      'https://collectionapi.metmuseum.org/public/collection/v1/search?hasImages=true&q=mist%20%26%20rain',
      'https://collectionapi.metmuseum.org/public/collection/v1/objects/1',
      'https://collectionapi.metmuseum.org/public/collection/v1/objects/2'
    ],
    responses: [{ objectIDs: [1, 2, 3] }, { title: 'Missing image' }, {
      primaryImageSmall: 'https://example.test/museum.jpg', title: 'Museum fixture', artistDisplayName: 'Fixture Artist'
    }],
    expected: [{ ...daytimePhoto, url: 'https://example.test/museum.jpg', title: 'Museum fixture', author: 'Fixture Artist', source: 'metmuseum' }]
  },
  {
    name: 'AIC', invoke: service => service.fetchAicImages('mist & rain', 2),
    requests: ['https://api.artic.edu/api/v1/artworks/search?q=mist%20%26%20rain&limit=2&fields=id,title,image_id,artist_title'],
    responses: [{ data: [{ title: 'Missing image' }, { image_id: 'fixture', title: 'Art fixture', artist_title: 'Fixture Artist' }] }],
    expected: [{ ...daytimePhoto, url: 'https://www.artic.edu/iiif/2/fixture/full/843,/0/default.jpg',
      title: 'Art fixture', author: 'Fixture Artist', source: 'artic' }]
  },
  {
    name: 'Wallhaven', invoke: service => service.fetchWallhavenImages('mist & rain', 'Scenic Nature', 1),
    requests: ['https://wallhaven.cc/api/v1/search?q=mist%20%26%20rain&purity=100&ratios=16x9,16x10'],
    responses: [{ data: [{ id: 'missing' }, { id: 'wall', path: 'https://example.test/wall.jpg', uploader: { username: 'Fixture Artist' } },
      { id: 'excess', path: 'https://example.test/excess.jpg' }] }],
    expected: [{ ...daytimePhoto, url: 'https://example.test/wall.jpg', title: 'Scenic Nature Frame #wall', author: 'Fixture Artist',
      source: 'wallhaven', isRain: true, isSunny: false, isCloudy: true }]
  },
  {
    name: 'NASA APOD', invoke: service => service.fetchNasaApod(1),
    requests: ['https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY&count=1'],
    responses: [[{ media_type: 'video', url: 'https://example.test/video' }, { media_type: 'image' }, {
      media_type: 'image', url: 'https://example.test/nebula.jpg', hdurl: 'https://example.test/nebula-hd.jpg',
      title: 'nebula fixture', copyright: '  Fixture\nArtist  '
    }]],
    expected: [{ ...daytimePhoto, url: 'https://example.test/nebula-hd.jpg', title: 'Nebula fixture', author: 'Fixture Artist',
      source: 'nasa_apod', isNight: true, isSunny: false, isCloudy: true }]
  },
  {
    name: 'Bing', invoke: service => service.fetchBingImageOfTheDay(2),
    requests: ['https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=2&mkt=en-US'],
    responses: [{ images: [
      { url: '/fixture.jpg', copyright: 'Morning coast (© Fixture Artist)' },
      { url: 'https://example.test/bing.jpg', title: 'Daily fixture' }
    ] }],
    expected: [
      { ...daytimePhoto, url: 'https://www.bing.com/fixture.jpg', title: 'Morning coast', author: 'Fixture Artist', source: 'bing', isCloudy: true },
      { ...daytimePhoto, url: 'https://example.test/bing.jpg', title: 'Daily fixture', author: 'Bing Photography', source: 'bing', isCloudy: true }
    ]
  },
  {
    name: 'keyless Midjourney', invoke: service => service.fetchMidjourneyImages(1),
    requests: [
      'https://lexica.art/api/v1/search?q=midjourney%20landscape%20surreal%20dreamscape',
      'https://wallhaven.cc/api/v1/search?q=cyberpunk%20landscape%20surreal&purity=100&ratios=16x9,16x10',
      'https://wallhaven.cc/api/v1/search?q=surreal%20digital%20art%20dreamscape&purity=100&ratios=16x9,16x10'
    ],
    responses: [{ images: [
      { src: 'https://example.test/portrait.jpg', width: 800, height: 1200 },
      { src: 'https://example.test/lexica.jpg', prompt: 'surreal fixture', width: 1200, height: 800 }
    ] }, { data: [] }, { data: [] }],
    expected: [{ ...daytimePhoto, url: 'https://example.test/lexica.jpg', title: 'Surreal fixture', author: 'Lexica AI Art', source: 'lexica', isSunny: false }]
  }
];
const requestShape = raw => {
  const { origin, pathname, searchParams } = new URL(raw);
  searchParams.delete('sorting'); // Random sorting is not a provider contract.
  return { endpoint: origin + pathname, params: Object.fromEntries(searchParams) };
};

for (const { name, invoke, requests, responses, expected } of providerFixtures) {
  test(`${name} awaits offline transport and late JSON before asserting mapped photos`, async () => {
    const calls = [], decoded = [];
    const service = isolatedCrawler(async url => {
      const index = calls.push(url) - 1;
      await new Promise(resolve => setImmediate(resolve));
      return { ...ok(responses[index]), json: async () => {
        await new Promise(resolve => setImmediate(resolve));
        decoded.push(index);
        return responses[index];
      } };
    });
    const photos = await invoke(service);
    assert.deepEqual(calls.map(requestShape), requests.map(requestShape));
    assert.equal(decoded.length, responses.length);
    assert.deepEqual(photos, expected);
  });

  test(`${name} awaits rejected offline transport and returns its empty fallback`, async () => {
    const calls = [];
    const service = isolatedCrawler(async url => {
      calls.push(url);
      await new Promise(resolve => setImmediate(resolve));
      throw new Error('Fixture transport rejected');
    });
    assert.deepEqual(await invoke(service), []);
    const expectedRequests = name === 'keyless Midjourney' ? requests : requests.slice(0, 1);
    assert.deepEqual(calls.map(requestShape), expectedRequests.map(requestShape));
  });
}

test('Tumblr missing-key skip awaits an empty result without transport or credential mutation', async () => {
  const names = ['TUMBLR_API_KEY', 'USEAPI_TOKEN'];
  const before = names.map(name => Object.getOwnPropertyDescriptor(process.env, name));
  const calls = [];
  const service = isolatedCrawler(async url => { calls.push(url); throw new Error('Unexpected transport'); });
  assert.deepEqual(await service.fetchTumblrTaggedImages('landscape', 2), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(names.map(name => Object.getOwnPropertyDescriptor(process.env, name)), before);
});

test('crawlAllCollections consumes custom searchKeywords in requests and accepted metadata, not static defaults', async () => {
  const calls = [], keywords = ['aurora & mist', 'quiet valley'];
  const input = { 'Custom fixture': cached().A }, before = structuredClone(input);
  const fetchImpl = async url => {
    calls.push(url);
    await new Promise(resolve => setImmediate(resolve));
    return url.includes('unsplash.com') ? unsplash(`custom-${calls.length}`) : wallhavenResponse(`custom-${calls.length}`);
  };
  const result = await isolatedCrawler(fetchImpl).crawlAllCollections(
    input, null, { 'Custom fixture': keywords }, [], null, () => new Date('2026-11-24T00:00:00Z'), { fetchImpl }
  );
  const queries = calls.map(url => { const target = new URL(url); return target.searchParams.get('query') ?? target.searchParams.get('q'); });
  assert.deepEqual(queries, [...keywords.flatMap(keyword => [keyword, `${keyword} wallpaper`, `${keyword} 4k`]), ...keywords]);
  assert.equal(result.updatedAny, true);
  assert.deepEqual(result.providerFailures, []);
  assert.deepEqual(input, before);
  const accepted = result.updatedCollections['Custom fixture'].slice(1);
  assert.equal(accepted.length, 8);
  assert.deepEqual([...new Set(accepted.map(photo => photo.queryKeyword))], keywords);
  assert.ok(accepted.every(photo => photo.addedAt === '2026-11-24T00:00:00.000Z'));
  assert.equal(result.updatedCollections['Custom fixture'][0].comment, 'Keep me');
});

test('legacy assertTest callbacks contain no async functions (AST inventory)', () => {
  const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
  const source = ts.createSourceFile('run-tests.js', fs.readFileSync(path.join(__dirname, '../../run-tests.js'), 'utf8'), ts.ScriptTarget.Latest, true);
  const violations = [];
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'assertTest'
      && node.arguments.some(argument => (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
        && argument.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword))) {
      violations.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.deepEqual(violations, [], 'Use assertAsyncTest or node:test so asynchronous assertions are awaited');
});

// Exercise live ingestion as well as its immutable serialization/reconstruction.
for (const seam of ['manual recrawl', 'daily refresh']) {
  test(`${seam} admits unrated photos consistently in live, broadcast and durable collections`, async () => {
    const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
    const { executeRecrawlPass } = require('../jobs/recrawl.js');
    const { createEnvironmentRefreshRuntime } = require('../runtime/environmentRefresh.js');
    const { buildBalancedFeed } = require('../domain/selectors.js');
    const { syncLegacySnapshot } = require('../domain/snapshot.js');
    const { createInitialCollectionsSnapshot, saveCollectionsSnapshot, loadCollectionsSnapshot } = require('../config/collectionsCodec.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-crawl-unrated-'));
    const jsonPath = path.join(dir, 'collections.json'), emissions = [];
    const legacy = [10, false, null].map((rating, index) => ({ url: `https://example.test/old-${index}`, rating, loved: true }));
    const collections = { A: structuredClone(legacy) };
    const state = { currentCategory: 'A', photosList: [], widgets: {}, feedConfigs: {}, searchKeywords: {}, poolPolicies: {}, excludedKeywords: [] };
    const feed = () => buildBalancedFeed({ selectedCategories: ['A'], collections });
    let calls = 0;
    const fetchImpl = async () => ++calls === 1 ? unsplash('new-unrated') : ok({ results: [] });
    const crawler = isolatedCrawler(fetchImpl);
    const options = {
      state, collections, jsonPath,
      crawlCollections: rows => crawler.crawlAllCollections(rows, { A: { unsplash: { enabled: true, keywords: ['fixture'] } } },
        null, [], null, () => new Date('2026-11-26T00:00:00Z'), { fetchImpl }),
      persistCollections: (rows, current, extra) => saveCollectionsSnapshot({ jsonPath, collections: rows, state: current, ...extra }),
      broadcastStateSync: () => emissions.push(structuredClone(syncLegacySnapshot(state, collections))),
      triggerImageAnalysisBackground: async () => {}
    };
    try {
      // Match startup: the first-run collection file exists before crawls begin.
      createInitialCollectionsSnapshot(jsonPath, { collections, persistedState: state });
      if (seam === 'manual recrawl') {
        await executeRecrawlPass({ ...options, buildActiveFeed: feed, getActiveCategories: () => ['A'] });
      } else {
        await createEnvironmentRefreshRuntime({ ...options,
          activeFeedRuntime: { refreshActiveFeed: () => { state.photosList = feed(); } },
          now: () => 2000000000000, log: { log() {}, warn() {}, error() {} }
        }).updateFeedsDaily();
      }
      const url = collections.A.find(row => row.url.includes('new-unrated')).url;
      const disk = JSON.parse(fs.readFileSync(jsonPath, 'utf8')).feeds.A;
      const reconstructed = loadCollectionsSnapshot({ jsonPath, defaultCollections: {}, defaultState: {}, buildFeedConfigsFromKeywords: () => ({}) }).collections.A;
      for (const rows of [collections.A, state.photosList, emissions.at(-1).photosList, disk, reconstructed]) {
        const admitted = rows.find(row => row.url === url);
        assert.ok(Object.hasOwn(admitted, 'rating'));
        assert.equal(admitted.rating, null, `${seam} must publish canonical null before restart`);
        assert.ok(admitted.addedAt);
      }
      for (const rows of [collections.A, disk, reconstructed]) assert.deepEqual(rows.slice(0, 3), legacy.map(row => ({ ...row, category: 'A' })));
      assert.equal(emissions.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}


test('lifecycle boundaries preserve age-only legacy exemption and source-specific size rules', () => {
  const { pruneExpiredPhotos, applyPoolPolicy, capPoolPhotos } = require('../domain/poolRetention.js');
  const { capCollectionLimit } = require('./crawler.js');
  const now = '2026-11-26T00:00:00Z';
  const rows = [
    { url: 'expired', addedAt: '2026-11-24T23:59:59.999Z' },
    { url: 'cutoff', addedAt: '2026-11-25T00:00:00Z' },
    { url: 'invalid', addedAt: 'invalid' }, { url: 'undated' },
    { url: 'loved', addedAt: '2000-01-01', loved: true }
  ];
  assert.deepEqual(pruneExpiredPhotos(now, { retentionDays: 1 })(rows).map(row => row.url),
    ['cutoff', 'invalid', 'undated', 'loved']);
  assert.deepEqual(capPoolPhotos(rows.slice(2), 1).map(row => row.url), ['loved'], 'Legacy exemption does not protect from size capping');
  const loved = Array.from({ length: 13 }, (_, i) => ({ url: 'loved-' + i, loved: true }));
  assert.equal(applyPoolPolicy(now, { retentionDays: 1, maxPhotos: 12 })(loved).length, 13);
  const regular = Array.from({ length: 20 }, (_, i) => ({ url: 'regular-' + i }));
  assert.equal(capCollectionLimit(regular, 20, 12).length, 20, 'Curated prefix + slice(-0) is existing behavior, not a strict cap');
  assert.equal(capCollectionLimit(regular.concat(loved), 12, 16).length, 29, 'Loved rows do not subtract from ordinary allowance');
});

test('pool policy protects referenced rows without changing loved or scores', () => {
  const {applyPoolPolicy,capPoolPhotos}=require('../domain/poolRetention.js');
  const pinned={id:'PINNED',addedAt:'2000-01-01T00:00:00Z',loved:false,rating:8};
  const loved={id:'LOVED',addedAt:'2000-01-01T00:00:00Z',loved:true,rating:5};
  const ordinary=Array.from({length:12},(_,id)=>({id:String(id),addedAt:'2026-12-01T00:00:00Z'}));
  const input=[pinned,loved,...ordinary], before=structuredClone(input), protect=row=>row?.id==='PINNED';
  const result=applyPoolPolicy('2026-12-02T00:00:00Z',{retentionDays:2,maxPhotos:12},protect)(input);
  assert.equal(result.length,12);assert.equal(result[0],pinned);assert.equal(result[1],loved);
  assert.deepEqual(input,before);assert.equal(result[0].loved,false);assert.equal(result[0].rating,8);
  assert.deepEqual(capPoolPhotos([pinned,loved],1,protect),[pinned,loved], 'protected rows may exceed a size target');
  assert.equal(applyPoolPolicy('2026-12-02T00:00:00Z',{retentionDays:2,maxPhotos:12})(input).includes(pinned),false,
    'without a reference the normal age policy remains in force');
});

test('referenced local rows survive crawl expiry and count target without becoming permanent',async()=>{
  const {capCollectionLimit}=require('./crawler.js');
  const referenced={url:'https://example.test/old',localReferenceId:'fixture-reference',addedAt:'2000-01-01T00:00:00Z',rating:8,loved:false};
  const input={A:[referenced]},now=()=>new Date('2026-12-04T00:00:00Z');
  const guarded=await crawlAllCollections(input,{A:{}},null,[],{A:{retentionDays:1,maxPhotos:12}},now,
    {protectedLocalIds:['fixture-reference'],fetchImpl:()=>assert.fail('no provider')});
  assert.deepEqual(guarded.updatedCollections.A,[referenced]);assert.equal(guarded.updatedAny,false);
  const unguarded=await crawlAllCollections(input,{A:{}},null,[],{A:{retentionDays:1,maxPhotos:12}},now,
    {fetchImpl:()=>assert.fail('no provider')});
  assert.deepEqual(unguarded.updatedCollections.A,[]);assert.equal(unguarded.updatedAny,true);
  const originals=Array.from({length:12},(_,i)=>({url:'original-'+i}));
  const items=[...originals,referenced,{url:'middle'},{url:'newest'}];
  const capped=capCollectionLimit(items,items.length,13,row=>row?.localReferenceId==='fixture-reference');
  assert(capped.includes(referenced));assert.equal(capped.length,14,'referenced rows may exceed the target');
  assert.equal(referenced.loved,false);assert.equal(referenced.rating,8);
});

test('crawl publication guard rejects a lost or ambiguous referenced local occurrence',()=>{
  const {preservesReferencedCrawlRows}=require('../domain/crawlRebase.js');
  const row={url:'a',localReferenceId:'reference',rating:8}, current={A:[row],B:[{url:'other'}]};
  assert.equal(preservesReferencedCrawlRows(current,{A:[{...row}]},['reference']),true);
  assert.equal(preservesReferencedCrawlRows(current,{A:[]},['reference']),false);
  assert.equal(preservesReferencedCrawlRows(current,{A:[{...row,rating:3}]},['reference']),false);
  assert.equal(preservesReferencedCrawlRows(current,{A:[]},[]),true);
  assert.equal(preservesReferencedCrawlRows({...current,B:[{...row,url:'duplicate'}]},{A:[row]},['reference']),false);
  assert.equal(preservesReferencedCrawlRows(current,{A:[row,row]},['reference']),false);
  assert.equal(preservesReferencedCrawlRows(current,{A:[],B:[current.B[0],row]},['reference']),false, 'moving a referenced row is refused');
  assert.equal(preservesReferencedCrawlRows(current,{A:[row],B:[current.B[0],row]},['reference']),false, 'a new alias is refused');
  assert.equal(preservesReferencedCrawlRows(current,{A:null},['reference']),false, 'malformed updated pools are refused');
  assert.equal(preservesReferencedCrawlRows({...current,B:null},{A:[row]},['reference']),false, 'malformed other pools are refused');
  assert.equal(preservesReferencedCrawlRows(current,{C:[]},['reference']),false, 'an unknown pool is refused');
  assert.equal(preservesReferencedCrawlRows(current,{A:[row]},[' reference']),false, 'noncanonical IDs are refused');
  const untouched={A:[row],B:[{url:'other',localReferenceId:'unaffected'}]};
  const before=structuredClone(untouched);
  assert.equal(preservesReferencedCrawlRows(untouched,{A:[{...row}]},['reference','unaffected']),true, 'unmodified pools remain outside the affected set');
  assert.deepEqual(untouched,before,'reference observations do not mutate inputs');
});

test('crawl publication refuses referenced IDs introduced into changed pools',()=>{
  const {preservesReferencedCrawlRows}=require('../domain/crawlRebase.js');
  const original={url:'source',localReferenceId:'referenced'},other={url:'other'};
  const current={A:[original],B:[other]}, before=structuredClone(current);
  const duplicate={B:[other,{url:'different',localReferenceId:'referenced'}]};
  const adoption={B:[other,{url:'replacement',localReferenceId:'missing'}]};
  assert.equal(preservesReferencedCrawlRows(current,duplicate,['referenced']),false,'an alias of an untouched referenced row is refused');
  assert.equal(preservesReferencedCrawlRows(current,adoption,['missing']),false,'a missing reference cannot be silently adopted');
  assert.equal(preservesReferencedCrawlRows(current,{B:[other,{url:'new'}]},['referenced']),true,'an unrelated update remains allowed');
  assert.deepEqual(current,before,'checking a candidate does not mutate current rows');
});

test('lowered crawl target does not publish a shrink without growth; age expiry still runs', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => ({ url: 'https://example.test/' + i, addedAt: '2026-11-25T00:00:00Z' }));
  const input = { A: rows.concat({ url: 'old', addedAt: '2000-01-01' }) };
  const result = await crawlAllCollections(input, { A: {} }, null, [], { A: { maxPhotos: 12, retentionDays: 2 } },
    () => new Date('2026-11-26T00:00:00Z'), { fetchImpl: () => { throw Error('No provider allowed'); } });
  assert.equal(result.updatedCollections.A.length, 24);
  assert.equal(result.updatedAny, true, 'Age expiry is published even without crawl growth');
  assert.equal(input.A.length, 25);
});

test('crawler preserves retained row metadata but cannot carry a row reference through expiry and rediscovery', async () => {
  const saved = { url: 'https://example.test/old.jpg', title: 'Human title', rating: 8,
    localReferenceId: 'synthetic-reference', addedAt: '2026-11-01T00:00:00Z' };
  const policy = { A: { retentionDays: 1, maxPhotos: 100 } };
  const config = { A: { reddit: { enabled: true, subreddits: ['fixture'] } } };
  const run = collections => crawlAllCollections(collections, config, null, [], policy,
    () => new Date('2026-12-04T00:00:00Z'), { fetchImpl: async () => reddit('old'), requestTimeoutMs: 1000 });

  const retained = { A: [{ ...saved, loved: true }] };
  const before = structuredClone(retained);
  const sameUrl = await run(retained);
  assert.deepEqual(sameUrl.updatedCollections.A, retained.A, 'existing loved row wins over the returned URL');
  assert.equal(sameUrl.updatedCollections.A[0].localReferenceId, 'synthetic-reference');
  assert.equal(sameUrl.updatedCollections.A[0].rating, 8);
  assert.deepEqual(retained, before, 'input rows remain unchanged');

  const expired = await run({ A: [saved] });
  assert.deepEqual(expired.updatedCollections.A, [], 'expired row is removed and the original URL is still deduplicated in this pass');
  assert.equal(expired.updatedAny, true);
  const rediscovered = await run(expired.updatedCollections);
  assert.equal(rediscovered.updatedCollections.A.length, 1);
  assert.equal(rediscovered.updatedCollections.A[0].url, saved.url);
  assert.equal(rediscovered.updatedCollections.A[0].localReferenceId, undefined, 'the new row is not the old reference');
  assert.equal(rediscovered.updatedCollections.A[0].rating, null, 'the old rating is not inferred after removal');
  assert.equal(saved.localReferenceId, 'synthetic-reference');
});

test('concurrent manual reference during deferred local crawl remains after source expiry', async t => {
  const { DatabaseSync } = require('node:sqlite'), { randomUUID } = require('node:crypto');
  const { initializeManualFeedStore } = require('./manualFeedStore.js');
  const { createManualFeedService } = require('./manualFeedService.js');
  const { executeRecrawlPass } = require('../jobs/recrawl.js');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = initializeManualFeedStore(db), reference = { source: 'local', id: randomUUID() };
  const collections = { A: [{ url: 'https://example.test/old.jpg', localReferenceId: reference.id,
    rating: 8, addedAt: '2026-11-01T00:00:00Z' }] };
  const service = createManualFeedService({ store, observeOwners: () => ({
    local: { status: 'available', collections }, google: { status: 'available', items: [] }
  }), confirmLocalCollection: () => true });
  const state = { feedConfigs: { A: { reddit: { enabled: true, subreddits: ['fixture'] } } },
    searchKeywords: {}, excludedKeywords: [], poolPolicies: { A: { retentionDays: 1, maxPhotos: 12 } } };
  let finish, started, saved;
  const pending = new Promise(resolve => { finish = resolve; });
  const fetching = new Promise(resolve => { started = resolve; });
  const run = executeRecrawlPass({ state, collections, categories: ['A'], getActiveCategories: () => ['A'],
    crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(rows, configs, keywords, excluded, policies,
      () => new Date('2026-12-04T00:00:00Z'), { requestTimeoutMs: 5000, fetchImpl: () => { started(); return pending; } }),
    persistCollections: rows => { saved = structuredClone(rows); }, buildActiveFeed: (_categories, rows) => rows.A,
    broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {} });
  await fetching;
  const input = { requestId: randomUUID(), name: 'Fixture feed', members: [reference] };
  const preview = service.preview(input);
  assert.equal(preview.canCreate, true, 'source is still present and resolved while provider waits');
  const created = service.create({ ...input, expected: preview.revision });
  assert.equal(service.read(created.id).members[0].status, 'resolved');
  finish(reddit('new-during-crawl'));
  await run;
  assert.deepEqual(store.read(created.id).members, [reference], 'the new membership remains saved');
  assert.equal(service.read(created.id).members[0].status, 'missing');
  assert.equal(saved.A.some(row => row.localReferenceId === reference.id), false, 'the fixture source row and score were pruned');
});

for (const seam of ['direct recrawl', 'recrawl job', 'daily refresh']) {
  test(`${seam} refuses a guarded publication before changing memory or disk`,async()=>{
    const {executeRecrawlPass,createRecrawlJobService}=require('../jobs/recrawl.js');
    const {createEnvironmentRefreshRuntime}=require('../runtime/environmentRefresh.js');
    const collections={A:[{url:'https://example.test/old',rating:8}]},before=structuredClone(collections);
    const state={feedConfigs:{},searchKeywords:{},excludedKeywords:[],poolPolicies:{}};let persisted=0,guarded=0;
    const options={state,collections,categories:['A'],getActiveCategories:()=>['A'],
      crawlCollections:async rows=>({updatedAny:true,updatedCollections:{A:[...rows.A,{url:'https://example.test/new'}]}}),
      withCrawlPublication:()=>{guarded++;throw new Error('fixture guard refused');},
      persistCollections:()=>{persisted++;},buildActiveFeed:(_categories,rows)=>rows.A,
      broadcastStateSync(){},triggerImageAnalysisBackground:async()=>{},activeFeedRuntime:{refreshActiveFeed(){}},
      fsImpl:{existsSync:()=>false},now:()=>2000000000000,log:{log(){},warn(){},error(){}}};
    if(seam==='recrawl job'){
      const service=createRecrawlJobService({...options,io:{emit(){}}});await service.submit({categories:['A']});
      await service.waitForIdle();assert.equal(service.getLatestJob().status,'failed');
    }else{
      const run=seam==='direct recrawl'?executeRecrawlPass(options):createEnvironmentRefreshRuntime(options).updateFeedsDaily();
      await assert.rejects(run,/fixture guard refused/);
    }
    assert.equal(guarded,1);assert.equal(persisted,0);assert.deepEqual(collections,before);
  });
}

for (const seam of ['direct recrawl', 'recrawl job', 'daily refresh']) {
  for (const edit of ['replace', 'in-place']) {
    test(`${seam} refuses ${edit} edit racing an actual deferred crawler`, async () => {
      const { executeRecrawlPass, createRecrawlJobService } = require('../jobs/recrawl.js');
      const { createEnvironmentRefreshRuntime } = require('../runtime/environmentRefresh.js');
      let finish, started, persisted = 0, broadcasts = 0;
      const pending = new Promise(resolve => { finish = resolve; });
      const fetching = new Promise(resolve => { started = resolve; });
      const collections = { A: [{ url: 'https://example.test/original', rating: 3 }] };
      const state = { feedConfigs: { A: { reddit: { enabled: true, subreddits: ['fixture'] } } }, searchKeywords: {}, excludedKeywords: [], poolPolicies: {} };
      const options = { state, collections, getActiveCategories: () => ['A'], categories: ['A'],
        crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(rows, configs, keywords, excluded, policies,
          () => new Date('2026-12-04T00:00:00Z'), { requestTimeoutMs: 5000, fetchImpl: () => { started(); return pending; } }),
        persistCollections: () => { persisted++; }, buildActiveFeed: (_categories, rows) => rows.A,
        broadcastStateSync: () => { broadcasts++; }, triggerImageAnalysisBackground: async () => {},
        activeFeedRuntime: { refreshActiveFeed: () => { broadcasts++; } },
        fsImpl: { existsSync: () => false }, now: () => 2000000000000, log: { log() {}, warn() {}, error() {} } };
      let run, service, rejected;
      if (seam === 'recrawl job') {
        service = createRecrawlJobService({ ...options, io: { emit() {} } });
        await service.submit({ categories: ['A'] });
      } else {
        run = seam === 'direct recrawl' ? executeRecrawlPass(options) : createEnvironmentRefreshRuntime(options).updateFeedsDaily();
        rejected = assert.rejects(run, /changed during.*crawl/i);
      }
      await fetching;
      if (edit === 'replace') collections.A = collections.A.map(row => ({ ...row, rating: 9 }));
      else collections.A[0].rating = 9;
      finish(reddit('concurrent-new'));
      if (service) {
        await service.waitForIdle();
        assert.equal(service.getLatestJob().status, 'failed');
        assert.match(service.getLatestJob().error, /changed during.*crawl/i);
      } else await rejected;
      assert.equal(collections.A[0].rating, 9, 'newer in-memory rating survives');
      assert.equal(collections.A.length, 1, 'stale crawl result not merged');
      assert.equal(persisted, 0);
      assert.equal(broadcasts, 0);
    });
  }
}

test('scoped recrawl retains an unrelated pool edit made during the crawler', async () => {
  const { executeRecrawlPass } = require('../jobs/recrawl.js');
  let finish, started, saved;
  const pending = new Promise(resolve => { finish = resolve; });
  const fetching = new Promise(resolve => { started = resolve; });
  const collections = { A: [{ url: 'https://example.test/a', rating: 3 }], B: [{ url: 'https://example.test/b', rating: 1 }] };
  const state = { feedConfigs: { A: { reddit: { enabled: true, subreddits: ['fixture'] } } }, searchKeywords: {} };
  const run = executeRecrawlPass({ state, collections, categories: ['A'], getActiveCategories: () => ['A'],
    crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(rows, configs, keywords, excluded, policies,
      () => new Date('2026-12-04T00:00:00Z'), { fetchImpl: () => { started(); return pending; }, requestTimeoutMs: 5000 }),
    persistCollections: rows => { saved = structuredClone(rows); }, buildActiveFeed: (_categories, rows) => rows.A,
    broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {} });
  await fetching;
  collections.B = [{ ...collections.B[0], rating: 9 }];
  finish(reddit('scoped-new'));
  const result = await run;
  assert.equal(result.updatedAny, true);
  assert.equal(saved.B[0].rating, 9);
  assert.equal(saved.A.length, 2);
});

test('racing recrawl preserves a newer edit in the actual collection file', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { executeRecrawlPass } = require('../jobs/recrawl.js');
  const { saveCollectionsSnapshot } = require('../config/collectionsCodec.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-recrawl-conflict-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const jsonPath = path.join(directory, 'collections.json');
  const collections = { A: [{ url: 'https://example.test/original', rating: 3 }] };
  const state = { widgets: {}, feedConfigs: { A: { reddit: { enabled: true, subreddits: ['fixture'] } } }, searchKeywords: {} };
  fs.writeFileSync(jsonPath, JSON.stringify({ feeds: collections }));
  let finish, started;
  const pending = new Promise(resolve => { finish = resolve; });
  const fetching = new Promise(resolve => { started = resolve; });
  const run = executeRecrawlPass({ state, collections, categories: ['A'], getActiveCategories: () => ['A'],
    crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(rows, configs, keywords, excluded, policies,
      () => new Date('2026-12-04T00:00:00Z'), { fetchImpl: () => { started(); return pending; }, requestTimeoutMs: 5000 }),
    persistCollections: rows => saveCollectionsSnapshot({ jsonPath, collections: rows, state }),
    buildActiveFeed: (_categories, rows) => rows.A, broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {} });
  const rejected = assert.rejects(run, /changed during.*crawl/i);
  await fetching;
  collections.A = collections.A.map(row => ({ ...row, rating: 9 }));
  saveCollectionsSnapshot({ jsonPath, collections, state });
  const newer = fs.readFileSync(jsonPath, 'utf8');
  finish(reddit('stale-new'));
  await rejected;
  assert.equal(JSON.parse(newer).feeds.A[0].rating, 9);
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), newer, 'the new save is not overwritten');
});

for (const metadata of ['unchanged', 'new']) {
  test(`scoped recrawl handles ${metadata} playback metadata from the real dispatcher`, async () => {
    const { executeRecrawlPass } = require('../jobs/recrawl.js');
    const { createDomainDispatcher } = require('../domain/dispatch.js');
    const photo = { url: 'https://example.test/original', category: 'A', rating: 3,
      ...(metadata === 'unchanged' ? { orientation: 'landscape', width: 1200, height: 800 } : {}) };
    const collections = { A: [photo] };
    const state = { currentCategory: 'A', photosList: [photo], activePhoto: photo, widgets: {}, poolPolicies: {},
      feedConfigs: { A: { reddit: { enabled: true, subreddits: ['fixture'] } } }, searchKeywords: {}, excludedKeywords: [] };
    let finish, started, crawlerSaves = 0, metadataSaves = 0;
    const pending = new Promise(resolve => { finish = resolve; });
    const fetching = new Promise(resolve => { started = resolve; });
    const dispatcher = createDomainDispatcher({ state, collections, io: { emit() {} },
      persistCollections() {}, persistPhotoMetadata() { metadataSaves++; }, persistEnvVars() {} });
    const run = executeRecrawlPass({ state, collections, categories: ['A'], getActiveCategories: () => ['A'],
      crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(rows, configs, keywords, excluded, policies,
        () => new Date('2026-12-04T00:00:00Z'), { fetchImpl: () => { started(); return pending; }, requestTimeoutMs: 5000 }),
      persistCollections() { crawlerSaves++; }, buildActiveFeed: (_categories, rows) => rows.A,
      broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {} });
    const outcome = run;
    await fetching;
    await dispatcher.dispatchCommand({ type: 'report-photo-metadata',
      payload: { url: photo.url, orientation: 'landscape', width: 1200, height: 800 } });
    finish(reddit('metadata-new'));
    await outcome;
    assert.equal(collections.A[0].width, 1200);
    assert.equal(metadataSaves, metadata === 'new' ? 1 : 0);
    assert.equal(crawlerSaves, 1);
    assert.equal(collections.A.length, 2);
  });
}

for (const change of ['duplicate', 'reorder', 'prune', 'cloned-result', 'rating', 'membership', 'duplicate-new']) {
  test(`metadata rebase rejects ${change} ambiguity`, () => {
    const { captureCrawlRows, rebaseCrawlMetadata } = require('../domain/crawlRebase.js');
    const source = { A: [{ url: 'https://example.test/a', rating: 3 }, { url: 'https://example.test/b', rating: 7 }] };
    if (change === 'duplicate') source.A[1].url = source.A[0].url;
    const observed = structuredClone(source), original = captureCrawlRows(source), current = structuredClone(source);
    current.A[0].width = 1200;
    const result = { A: [...original.A, { url: 'https://example.test/new' }] };
    if (change === 'reorder') current.A.reverse();
    if (change === 'prune') result.A.shift();
    if (change === 'cloned-result') result.A[0] = { ...result.A[0] };
    if (change === 'rating') current.A[0].rating = 9;
    if (change === 'membership') current.A.push({ url: 'https://example.test/other' });
    if (change === 'duplicate-new') result.A.push({ url: source.A[0].url });
    assert.equal(rebaseCrawlMetadata(observed, original, current, result), null);
  });
}

test('metadata rebase preserves absent, undefined and special pool keys without mutation', () => {
  const { captureCrawlRows, rebaseCrawlMetadata } = require('../domain/crawlRebase.js');
  const source = JSON.parse('{"__proto__":[{"url":"synthetic","width":99,"height":1,"orientation":"portrait"}]}');
  const observed = structuredClone(source), original = captureCrawlRows(source), current = structuredClone(source);
  delete current.__proto__[0].width; current.__proto__[0].height = undefined;
  const output = Object.fromEntries([['__proto__', [...original.__proto__, { url: 'new' }]]]);
  const result = rebaseCrawlMetadata(observed, original, current, output);
  assert.equal(Object.hasOwn(result, '__proto__'), true);
  assert.equal(Object.hasOwn(result.__proto__[0], 'width'), false);
  assert.equal(Object.hasOwn(result.__proto__[0], 'height'), true);
  assert.equal(result.__proto__[0].height, undefined);
  assert.equal(source.__proto__[0].width, 99);
  assert.equal(result.__proto__[1].url, 'new');
});

for (const seam of ['recrawl', 'recrawl job', 'daily']) {
  test(`${seam} durably preserves concurrent playback metadata and fetched photos`, async t => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const { executeRecrawlPass, createRecrawlJobService } = require('../jobs/recrawl.js');
    const { createEnvironmentRefreshRuntime } = require('../runtime/environmentRefresh.js');
    const { createDomainDispatcher } = require('../domain/dispatch.js');
    const { saveCollectionsSnapshot } = require('../config/collectionsCodec.js');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-metadata-rebase-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const jsonPath = path.join(directory, 'collections.json');
    const photo = { url: 'https://example.test/original', category: 'A', rating: 3 };
    const collections = { A: [photo] };
    const state = { currentCategory: 'A', photosList: [photo], activePhoto: photo, widgets: {}, poolPolicies: {},
      feedConfigs: { A: { reddit: { enabled: true, subreddits: ['fixture'] } } }, searchKeywords: {}, excludedKeywords: [] };
    fs.writeFileSync(jsonPath, JSON.stringify({ feeds: collections }));
    let finish, started;
    const pending = new Promise(resolve => { finish = resolve; });
    const fetching = new Promise(resolve => { started = resolve; });
    const persist = rows => saveCollectionsSnapshot({ jsonPath, collections: rows, state });
    const dispatcher = createDomainDispatcher({ state, collections, io: { emit() {} },
      persistCollections: persist, persistPhotoMetadata: persist, persistEnvVars() {} });
    const options = { state, collections, jsonPath, categories: ['A'], getActiveCategories: () => ['A'],
      crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(rows, configs, keywords, excluded, policies,
        () => new Date('2026-12-04T00:00:00Z'), { fetchImpl: () => { started(); return pending; }, requestTimeoutMs: 5000 }),
      persistCollections: persist, buildActiveFeed: (_categories, rows) => rows.A,
      activeFeedRuntime: { refreshActiveFeed() {} }, broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {},
      fsImpl: { existsSync: () => false }, now: () => 2000000000000, log: { log() {}, warn() {}, error() {} } };
    const service = seam === 'recrawl job' ? createRecrawlJobService({ ...options, io: { emit() {} } }) : null;
    const run = service ? service.submit({ categories: ['A'] })
      : seam === 'recrawl' ? executeRecrawlPass(options) : createEnvironmentRefreshRuntime(options).updateFeedsDaily();
    await fetching;
    await dispatcher.dispatchCommand({ type: 'report-photo-metadata', payload: { url: photo.url, orientation: 'landscape', width: 1200, height: 800 } });
    finish(reddit('newly-fetched'));
    await run;
    if (service) { await service.waitForIdle(); assert.equal(service.getLatestJob().status, 'succeeded'); }
    const disk = JSON.parse(fs.readFileSync(jsonPath, 'utf8')).feeds.A;
    assert.equal(disk[0].width, 1200);
    assert.equal(disk[0].height, 800);
    assert.equal(disk[0].orientation, 'landscape');
    assert.equal(disk[0].rating, 3);
    assert.ok(disk.some(row => row.url.endsWith('/newly-fetched.jpg')));
  });
}

test('metadata rebase handles a retained photo modified in place', () => {
  const { captureCrawlRows, rebaseCrawlMetadata } = require('../domain/crawlRebase.js');
  const source = { A: [{ url: 'https://example.test/a', rating: 3 }] };
  const observed = structuredClone(source), original = captureCrawlRows(source);
  source.A[0].width = 1200; source.A[0].height = 800;
  const result = rebaseCrawlMetadata(observed, original, source, { A: [...original.A, { url: 'new' }] });
  assert.equal(result.A[0].width, 1200);
  assert.equal(result.A[0].height, 800);
  assert.equal(result.A[0].rating, 3);
  assert.equal(result.A.length, 2);
});

test('metadata rebase takes latest values even when detached old result changed in place', () => {
  const { captureCrawlRows, rebaseCrawlMetadata } = require('../domain/crawlRebase.js');
  const source = { A: [{ url: 'https://example.test/a', rating: 3 }] };
  const observed = structuredClone(source), original = captureCrawlRows(source), current = structuredClone(source);
  original.A[0].width = 1200;
  const result = rebaseCrawlMetadata(observed, original, current, { A: [...original.A, { url: 'new' }] });
  assert.equal(Object.hasOwn(result.A[0], 'width'), false);
  assert.equal(result.A[0].rating, 3);
});

test('metadata rebase rejects array-shaped photo records', () => {
  const { captureCrawlRows, rebaseCrawlMetadata } = require('../domain/crawlRebase.js');
  const row = []; row.url = 'synthetic';
  const source = { A: [row] }, observed = { A: [row] }, original = captureCrawlRows(source), current = { A: [row] };
  assert.equal(rebaseCrawlMetadata(observed, original, current, { A: [row] }), null);
});

for (const [before, after, expected] of [['A', 'B', 'b'], ['B', 'A', 'a']]) {
  test(`recrawl refresh respects selection changed from ${before} to ${after} during crawl`, async () => {
    const { executeRecrawlPass } = require('../jobs/recrawl.js');
    const collections = { A: [{ url: 'a' }], B: [{ url: 'b' }] };
    const state = { feedConfigs: {}, searchKeywords: {}, photosList: collections[before] };
    let selected = [before], release;
    const pending = new Promise(resolve => { release = resolve; });
    const run = executeRecrawlPass({ state, collections, categories: ['A'],
      getActiveCategories: () => selected,
      crawlCollections: async rows => { await pending; return { updatedCollections: { A: [...rows.A, { url: 'new-a' }] }, updatedAny: true }; },
      persistCollections() {}, buildActiveFeed: (categories, rows) => categories.flatMap(category => rows[category]),
      broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {} });
    selected = [after];
    state.photosList = collections[after];
    release();
    await run;
    assert.equal(state.photosList[0].url, expected);
    assert.equal(state.photosList.some(photo => photo.url === 'new-a'), after === 'A');
  });
}


test('recrawl completion preserves selection made by the real dispatcher', async () => {
  const { executeRecrawlPass } = require('../jobs/recrawl.js');
  const { createDomainDispatcher } = require('../domain/dispatch.js');
  const collections = { A: [{ url: 'fixture-a', category: 'A', rating: 8 }],
    B: [{ url: 'fixture-b', category: 'B', rating: 8 }] };
  const state = { currentCategory: 'A', photosList: [...collections.A], activePhoto: collections.A[0],
    widgets: {}, poolPolicies: {}, feedConfigs: {}, searchKeywords: {}, excludedKeywords: [] };
  const dispatcher = createDomainDispatcher({ state, collections, io: { emit() {} },
    persistCollections() {}, persistEnvVars() {} });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const run = executeRecrawlPass({ state, collections, categories: ['A'],
    getActiveCategories: () => state.currentCategory.split(','),
    crawlCollections: async rows => { await pending; return { updatedCollections: rows, updatedAny: false }; },
    persistCollections() {}, buildActiveFeed: (categories, rows) => categories.flatMap(category => rows[category]),
    broadcastStateSync() {}, triggerImageAnalysisBackground: async () => {} });
  await dispatcher.dispatchCommand({ type: 'select-categories', payload: { categories: ['B'] } }, { rng: () => 0 });
  assert.equal(state.currentCategory, 'B');
  assert.equal(state.activePhoto.url, 'fixture-b');
  release();
  await run;
  assert.equal(state.currentCategory, 'B');
  assert.equal(state.activePhoto.url, 'fixture-b');
  assert.deepEqual(state.photosList.map(photo => photo.url), ['fixture-b']);
});


test('age retention never prunes ambiguous recorded dates after timezone changes', () => {
  const {normalizePersistedSnapshot}=require('../config/collectionsCodec.js');
  const {pruneExpiredPhotos,capPoolPhotos}=require('../domain/poolRetention.js');
  const previous=process.env.TZ;
  try {
    process.env.TZ='America/Toronto';
    const raw={feeds:{A:[{url:'ambiguous',addedAt:'2026-12-08T23:00:00'},
      {url:'impossible',addedAt:'2021-02-30T00:00:00Z'},
      {url:'old',addedAt:'2026-12-08T23:00:00Z'},
      {url:'date-only',addedAt:'2026-12-08'},
      {url:'new',addedAt:'2026-12-09T04:00:00Z'},
      {url:'loved',addedAt:'2000-01-01T00:00:00Z',loved:true}]}};
    const {collections}=normalizePersistedSnapshot(raw,{defaultCollections:{},defaultState:{},buildFeedConfigsFromKeywords:()=>({})});
    process.env.TZ='UTC';
    const retained=pruneExpiredPhotos('2027-01-08T01:00:00Z',{retentionDays:30})(collections.A);
    assert.deepEqual(retained.map(row=>row.url),['ambiguous','impossible','new','loved']);
    assert.deepEqual(capPoolPhotos(retained,1).map(row=>row.url),['loved']);
  } finally {if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}
});
