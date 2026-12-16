// @ts-check

const assert = require('assert');
const { createRecrawlJobService } = require('./recrawl.js');
const { createVisionAnalysisJobService } = require('./visionAnalysis.js');
const { normalizeScopeCategories } = require('./jobService.js');

function createState() {
  return {
    currentCategory: 'Scenic Nature',
    photosList: [{ url: 'old-1', category: 'Scenic Nature' }],
    feedConfigs: {
      'Scenic Nature': {
        reddit: { enabled: true, subreddits: ['EarthPorn'] }
      }
    },
    searchKeywords: {
      'Scenic Nature': ['forest']
    },
    excludedKeywords: []
  };
}

function createCollections() {
  return {
    'Scenic Nature': [{ url: 'old-1' }],
    'Liminal Spaces': [{ url: 'hall-1' }]
  };
}

function createDeferred() {
  /** @type {(value?: unknown) => void} */
  let resolve;
  /** @type {(reason?: unknown) => void} */
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function runRecrawlJobTests(assertAsyncTest) {
  await assertAsyncTest('shared async job scope projection normalizes aliases and keeps fallback categories pure', async () => {
    const collections = createCollections();
    const requested = [' Liminal Space ', 'missing', 'Liminal Spaces'];

    assert.deepStrictEqual(
      normalizeScopeCategories(requested, collections, ['Scenic Nature']),
      ['Liminal Spaces']
    );
    assert.deepStrictEqual(requested, [' Liminal Space ', 'missing', 'Liminal Spaces']);
    assert.deepStrictEqual(
      normalizeScopeCategories([], {}, ['Liminal Spaces']),
      ['Liminal Spaces']
    );
  });

  await assertAsyncTest('recrawl job service runs one shared background pass and emits progress plus terminal events', async () => {
    const state = createState();
    const collections = createCollections();
    const emitted = [];
    let persisted = 0;
    let broadcasts = 0;
    let analyses = 0;
    let analysisPayload = null;

    const service = createRecrawlJobService({
      state,
      collections,
      io: {
        emit: (event, payload) => emitted.push({ event, payload })
      },
      crawlCollections: async () => ({
        updatedCollections: {
          'Scenic Nature': [{ url: 'fresh-1' }, { url: 'fresh-2' }]
        },
        updatedAny: true
      }),
      persistCollections: () => {
        persisted += 1;
      },
      buildActiveFeed: (categories, currentCollections) => categories.flatMap((category) =>
        (currentCollections[category] || []).map((photo) => ({ ...photo, category }))
      ),
      getActiveCategories: () => ['Scenic Nature'],
      broadcastStateSync: () => {
        broadcasts += 1;
      },
      triggerImageAnalysisBackground: async (payload) => {
        analyses += 1;
        analysisPayload = payload;
      },
      now: (() => {
        let tick = 0;
        return () => new Date(`2026-07-09T12:00:0${tick++}Z`);
      })(),
      createJobId: () => 'job-1'
    });

    const submission = await service.submit({});
    await service.waitForIdle();

    assert.strictEqual(submission.reused, false);
    assert.strictEqual(submission.job.id, 'job-1');
    assert.strictEqual(persisted, 1);
    assert.strictEqual(broadcasts, 1);
    assert.strictEqual(analyses, 1);
    assert.deepStrictEqual(analysisPayload, {
      categories: ['Scenic Nature', 'Liminal Spaces']
    });
    assert.deepStrictEqual(collections['Scenic Nature'], [
      { url: 'fresh-1', category: 'Scenic Nature' },
      { url: 'fresh-2', category: 'Scenic Nature' }
    ]);
    assert.deepStrictEqual(state.photosList, [
      { url: 'fresh-1', category: 'Scenic Nature' },
      { url: 'fresh-2', category: 'Scenic Nature' }
    ]);

    const statusEvents = emitted.filter(({ event }) => event === 'job-status');
    assert.ok(statusEvents.length >= 3, 'expected queued, running, and terminal job-status events');
    assert.strictEqual(statusEvents.at(-1)?.payload.status, 'succeeded');
    assert.deepStrictEqual(statusEvents.at(-1)?.payload.result, {
      categories: ['Scenic Nature', 'Liminal Spaces'],
      updatedAny: true,
      visibleCount: 2,
      categoryCounts: [
        { name: 'Scenic Nature', photoCount: 2 },
        { name: 'Liminal Spaces', photoCount: 1 }
      ]
    });

    assert.strictEqual(emitted.some(({event}) => event === 'recrawl-complete'), false);
  });

  await assertAsyncTest('recrawl job service reuses an active job instead of spawning overlapping runs', async () => {
    const state = createState();
    const collections = createCollections();
    const deferred = createDeferred();
    let crawlCalls = 0;

    const service = createRecrawlJobService({
      state,
      collections,
      io: { emit: () => {} },
      crawlCollections: async () => {
        crawlCalls += 1;
        await deferred.promise;
        return {
          updatedCollections: {},
          updatedAny: false
        };
      },
      persistCollections: () => {},
      buildActiveFeed: () => state.photosList,
      getActiveCategories: () => ['Scenic Nature'],
      broadcastStateSync: () => {},
      triggerImageAnalysisBackground: async () => {},
      createJobId: () => 'job-overlap'
    });

    const firstSubmission = await service.submit({});
    const secondSubmission = await service.submit({});
    deferred.resolve();
    await service.waitForIdle();

    assert.strictEqual(firstSubmission.job.id, 'job-overlap');
    assert.strictEqual(secondSubmission.job.id, 'job-overlap');
    assert.strictEqual(secondSubmission.reused, true);
    assert.strictEqual(crawlCalls, 1);
  });

  await assertAsyncTest('recrawl job service surfaces crawler failures as terminal job errors', async () => {
    const emitted = [];
    const service = createRecrawlJobService({
      state: createState(),
      collections: createCollections(),
      io: {
        emit: (event, payload) => emitted.push({ event, payload })
      },
      crawlCollections: async () => {
        throw new Error('crawler offline');
      },
      persistCollections: () => {},
      buildActiveFeed: () => [],
      getActiveCategories: () => ['Scenic Nature'],
      broadcastStateSync: () => {},
      triggerImageAnalysisBackground: async () => {}
    });

    await service.submit({});
    await service.waitForIdle();

    const latestStatus = emitted.filter(({ event }) => event === 'job-status').at(-1)?.payload;
    assert.strictEqual(latestStatus?.status, 'failed');
    assert.strictEqual(latestStatus?.error, 'Feed recrawl failed.');

    assert.strictEqual(emitted.some(({event}) => event === 'recrawl-complete'), false);
  });


  await assertAsyncTest('recrawl reports photos blocked by a size target without changing collections', async () => {
    const { crawlAllCollections } = require('../services/crawler.js');
    const state = createState(), emitted = [];
    const collections = { 'Scenic Nature': Array.from({ length: 20 }, (_, index) => ({ url: `https://example.test/old-${index}` })) };
    const before = structuredClone(collections);
    state.feedConfigs = { 'Scenic Nature': { unsplash: { enabled: true, keywords: ['fixture'] } } };
    state.poolPolicies = { 'Scenic Nature': { maxPhotos: 20, retentionDays: 30 } };
    let persisted = 0;
    const service = createRecrawlJobService({
      state, collections, io: { emit: (event, payload) => emitted.push({ event, payload }) },
      crawlCollections: (rows, configs, keywords, excluded, policies) => crawlAllCollections(
        rows, configs, keywords, excluded, policies, () => new Date('2026-11-24T00:00:00Z'), {
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ results: [
            { width: 1200, height: 800, urls: { raw: 'https://images.unsplash.com/new-fixture' }, description: 'Fixture' }
          ] }) })
        }
      ),
      persistCollections: () => { persisted++; },
      buildActiveFeed: categories => categories.flatMap(category => collections[category]),
      getActiveCategories: () => ['Scenic Nature'], broadcastStateSync: () => {},
      triggerImageAnalysisBackground: async () => {}, createJobId: () => 'target-limit'
    });
    await service.submit({});
    await service.waitForIdle();
    const terminal = service.getLatestJob();
    assert.strictEqual(terminal.status, 'succeeded');
    assert.deepStrictEqual(terminal.result.sizeTargetBlockedPools, ['Scenic Nature']);
    assert.match(terminal.progress.message, /Scenic Nature/);
    assert.match(terminal.progress.message, /not added/);
    assert.doesNotMatch(terminal.progress.message, /No new photos/);
    assert.ok(emitted.filter(({ event }) => event === 'job-status')
      .every(({ payload }) => !payload.progress?.message?.includes('No new photos found')));
    assert.strictEqual(persisted, 0);
    assert.deepStrictEqual(collections, before);
  });

  for (const updatedAny of [false, true]) {
    await assertAsyncTest(`recrawl retains provider warnings with updatedAny=${updatedAny} and clears them on recovery`, async () => {
      const state = createState(), collections = createCollections(), emitted = [];
      const providerFailures = [{ provider: 'reddit', kind: 'policy', status: 403 }];
      const sizeTargetBlockedPools = ['Scenic Nature'];
      let recovered = false, persisted = 0, sequence = 0;
      const service = createRecrawlJobService({
        state, collections, io: { emit: (event, payload) => emitted.push({ event, payload }) },
        crawlCollections: async () => ({
          updatedAny, updatedCollections: { 'Scenic Nature': [{ url: 'fresh-safe' }] },
          ...(recovered ? {} : { providerFailures, sizeTargetBlockedPools })
        }),
        persistCollections: () => { persisted++; },
        buildActiveFeed: categories => categories.flatMap(category => collections[category]),
        getActiveCategories: () => ['Scenic Nature'], broadcastStateSync: () => {},
        triggerImageAnalysisBackground: async () => {},
        createJobId: () => `degraded-${++sequence}`
      });
      await service.submit({});
      await service.waitForIdle();
      const terminal = service.getLatestJob();
      assert.strictEqual(terminal.status, 'succeeded');
      assert.deepStrictEqual(terminal.result.providerFailures, providerFailures);
      assert.deepStrictEqual(terminal.result.sizeTargetBlockedPools, sizeTargetBlockedPools);
      assert.match(terminal.progress.message, /At least one new source item was not added/);
      assert.match(terminal.progress.message, /warnings: reddit \(policy, HTTP 403\)/);
      assert.strictEqual(terminal.progress.message.includes('not saved by this pass'), !updatedAny);
      assert.ok(terminal.completedAt);
      const published = emitted.findLast(({ event }) => event === 'job-status').payload;
      assert.strictEqual(published.status, 'succeeded');
      assert.strictEqual(published.progress.message, terminal.progress.message);
      assert.strictEqual(persisted, Number(updatedAny));
      assert.strictEqual(collections['Scenic Nature'][0].url, updatedAny ? 'fresh-safe' : 'old-1');

      recovered = true;
      await service.submit({});
      await service.waitForIdle();
      assert.strictEqual(service.getLatestJob().result.providerFailures, undefined);
      assert.strictEqual(service.getLatestJob().result.sizeTargetBlockedPools, undefined);
      const expected = 'Feed recrawl completed successfully.' + (updatedAny ? '' : ' No collection changes; the in-memory feed was not saved by this pass.');
      assert.strictEqual(service.getLatestJob().progress.message, expected);
      assert.strictEqual(emitted.findLast(({ event }) => event === 'job-status').payload.progress.message, expected);
    });

    await assertAsyncTest(`daily feed refresh exposes warnings with updatedAny=${updatedAny} without extra persistence`, async () => {
      const { createEnvironmentRefreshRuntime } = require('../runtime/environmentRefresh.js');
      const collections = createCollections(), warnings = [];
      const providerFailures = [{ provider: 'unsplash', kind: 'authentication', status: 401 }];
      let persisted = 0;
      const runtime = createEnvironmentRefreshRuntime({
        state: createState(), collections, jsonPath: 'unused',
        crawlCollections: async () => ({
          updatedAny, updatedCollections: { 'Scenic Nature': [{ url: 'safe-new' }] }, providerFailures
        }),
        persistCollections: () => { persisted++; },
        activeFeedRuntime: { refreshActiveFeed: () => {} },
        broadcastStateSync: () => {}, triggerImageAnalysisBackground: async () => {},
        fsImpl: { existsSync: () => false }, now: () => 123,
        log: { log() {}, warn: (...args) => warnings.push(args), error() {} }
      });
      const result = await runtime.updateFeedsDaily();
      assert.deepStrictEqual(result.providerFailures, providerFailures);
      assert.strictEqual(result.updatedAny, updatedAny);
      assert.strictEqual(warnings.length, 1);
      assert.deepStrictEqual(warnings[0][1], providerFailures);
      assert.strictEqual(persisted, Number(updatedAny));
      assert.strictEqual(collections['Scenic Nature'][0].url, updatedAny ? 'safe-new' : 'old-1');
    });
  }

  await assertAsyncTest('vision-analysis job service emits progress and terminal results for scoped categories', async () => {
    const emitted = [];
    let receivedPayload = null;

    const service = createVisionAnalysisJobService({
      state: createState(),
      collections: createCollections(),
      io: {
        emit: (event, payload) => emitted.push({ event, payload })
      },
      getActiveCategories: () => ['Scenic Nature'],
      triggerImageAnalysisBackground: async (payload) => {
        receivedPayload = payload;
        payload.emitProgress({
          phase: 'analyzing',
          message: 'Processed 1 of 2 photos...'
        });
        return {
          categories: payload.categories,
          processedCount: 2,
          taggedCount: 2,
          changedCount: 1,
          categoryCounts: [
            { name: 'Scenic Nature', photoCount: 1 },
            { name: 'Liminal Spaces', photoCount: 1 }
          ]
        };
      },
      now: (() => {
        let tick = 0;
        return () => new Date(`2026-07-09T13:00:0${tick++}Z`);
      })(),
      createJobId: () => 'vision-job-1'
    });

    const submission = await service.submit({});
    await service.waitForIdle();

    assert.strictEqual(submission.reused, false);
    assert.strictEqual(submission.job.id, 'vision-job-1');
    assert.strictEqual(receivedPayload.requireConfigured, true);
    assert.deepStrictEqual(receivedPayload.categories, ['Scenic Nature', 'Liminal Spaces']);

    const statusEvents = emitted.filter(({ event }) => event === 'job-status');
    assert.ok(statusEvents.length >= 3, 'expected queued, running, progress, and terminal job-status events');
    assert.strictEqual(statusEvents.at(-1)?.payload.type, 'vision-analysis');
    assert.strictEqual(statusEvents.at(-1)?.payload.status, 'succeeded');
    assert.deepStrictEqual(statusEvents.at(-1)?.payload.result, {
      categories: ['Scenic Nature', 'Liminal Spaces'],
      processedCount: 2,
      taggedCount: 2,
      changedCount: 1,
      categoryCounts: [
        { name: 'Scenic Nature', photoCount: 1 },
        { name: 'Liminal Spaces', photoCount: 1 }
      ]
    });
  });

  await assertAsyncTest('vision-analysis job service surfaces analyzer failures as terminal job errors', async () => {
    const emitted = [];
    const service = createVisionAnalysisJobService({
      state: createState(),
      collections: createCollections(),
      io: {
        emit: (event, payload) => emitted.push({ event, payload })
      },
      getActiveCategories: () => ['Scenic Nature'],
      triggerImageAnalysisBackground: async () => {
        throw new Error('Vision API is not configured.');
      }
    });

    await service.submit({});
    await service.waitForIdle();

    const latestStatus = emitted.filter(({ event }) => event === 'job-status').at(-1)?.payload;
    assert.strictEqual(latestStatus?.type, 'vision-analysis');
    assert.strictEqual(latestStatus?.status, 'failed');
    assert.strictEqual(latestStatus?.error, 'Vision analysis failed.');
  });
}

module.exports = {
  runRecrawlJobTests
};
