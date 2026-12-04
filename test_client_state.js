// Client-state/control and transport-boundary regressions.
// The existing runner owns reporting, counters, ordering and process exit.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { SOCKET_COMMAND_LISTENER_SPECS } = require('./server/domain/commands.js');
const { createSocketCommandSpecInterpreter } = require('./server/sockets.js');
const googlePhotos = require('./server/services/googlePhotos.js');
const { buildGooglePhotoProxyUrl } = googlePhotos;
const { compileFunction } = require('node:vm');

// Exercise the actual socket/compatibility chain with isolated effect imports;
// never patch the global require cache, call providers or write collection files.
function createLegacyCategoryHarness(createSocketHarness, { crawl, analyze = () => Promise.resolve(), ...extraEnv } = {}) {
  const events = [], saves = [], analysisArgs = [], errors = [], imports = [];
  const dependencies = {
    './domain/commands.js': require('./server/domain/commands.js'),
    './domain/statePatch.js': require('./server/domain/statePatch.js'),
    './domain/snapshot.js': require('./server/domain/snapshot.js'),
    './utils/fn.js': require('./server/utils/fn.js'),
    './utils/photoPolicy.js': require('./server/utils/photoPolicy.js'),
    './services/googlePhotos.js': {},
    './services/notifier.js': {},
    './services/system.js': {},
    './config/env.js': {},
    './config/collections.js': {
      saveCuratedCollections: (collections, state) => {
        events.push('save');
        saves.push(structuredClone({ collections, state }));
      }
    },
    './services/crawler.js': {
      crawlAllCollections: async (...args) => {
        events.push('crawl');
        return crawl ? crawl(...args) : { updatedCollections: args[0], updatedAny: false };
      }
    }
  };
  const load = (name) => {
    const filename = path.join(__dirname, 'server', name);
    const module = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'console'], { filename })(
      module,
      (request) => {
        imports.push(request);
        if (request === './socketLegacyCompatibility.js') return load('socketLegacyCompatibility.js');
        assert.ok(Object.hasOwn(dependencies, request), `Unexpected socket dependency: ${request}`);
        return dependencies[request];
      },
      { log() {}, warn() {}, error: (...args) => errors.push(args) }
    );
    return module.exports;
  };
  const harness = createSocketHarness({
    ...extraEnv,
    broadcastStateSync: () => events.push('broadcast'),
    triggerImageAnalysisBackground: (...args) => {
      events.push('analyze');
      analysisArgs.push(args);
      return analyze(...args);
    }
  }, load('sockets.js'));
  const callLegacyAdd = async payload => {
    const command = SOCKET_COMMAND_LISTENER_SPECS.find(spec => spec.event === 'add-category').decode(payload);
    if (!command) return;
    const { createSocketLegacyCompatibility } = load('socketLegacyCompatibility.js');
    const compatibility = createSocketLegacyCompatibility({
      io: { emit: (event, value) => harness.ioEmits.push([event, value]) },
      state: harness.state, collections: harness.collections,
      combineFeedsBalanced: extraEnv.combineFeedsBalanced,
      getSmartPhoto: extraEnv.getSmartPhoto,
      triggerImageAnalysisBackground: (...args) => {
        events.push('analyze');
        analysisArgs.push(args);
        return analyze(...args);
      },
      broadcast: () => events.push('broadcast')
    });
    await compatibility.addPool(command);
  };
  return { ...harness, events, saves, analysisArgs, errors, imports, callLegacyAdd };
}

async function runClientStateTests({
  logSuite, assertTest, assertAsyncTest, importClientModule, createSocketHarness
}) {
  logSuite('Remote Feed Control Snapshot Mutations');

  const {
    createEnvironmentDevice,
    convertPressure,
    convertTemperature,
    formatEnvironmentMetric,
    formatEnvironmentTimestamp,
    getActiveEnvironmentDevice,
    getEnvironmentStatus,
    normalizeEnvironmentSettingsDraft,
    removeEnvironmentDevice,
    selectEnvironmentDevice,
    upsertEnvironmentDevice,
    parseEnvironmentSettingsJson
  } = await importClientModule('./client/src/state/environmentHistory.js');

  assertTest('environment UI helpers present normalized sensor status and safe metric fallbacks', () => {
    assert.strictEqual(formatEnvironmentMetric(24.75, '°C'), '24.8°C');
    assert.strictEqual(formatEnvironmentMetric(null, '%'), '—');
    assert.strictEqual(convertTemperature(20, 'F'), 68);
    assert.strictEqual(convertTemperature(0, 'F'), 32);
    assert.strictEqual(convertTemperature(null, 'F'), null);
    assert.strictEqual(convertPressure(null), null);
    assert.strictEqual(formatEnvironmentMetric(0, '%'), '0.0%');
    assert.strictEqual(convertTemperature('not-a-number', 'F'), null);
    assert.strictEqual(convertPressure(1013.25, 'hPa'), 1013.25);
    assert.strictEqual(convertPressure(1013.25, 'inHg'), 29.921255347112236);
    assert.strictEqual(formatEnvironmentTimestamp('not-a-timestamp'), 'No reading yet');
    assert.deepStrictEqual(getEnvironmentStatus({ enabled: true, stale: false, indoor: { temperatureC: 22 } }), {
      label: 'Online',
      color: '#10b981'
    });
    assert.strictEqual(getEnvironmentStatus(null).label, 'Backend unavailable');
    assert.deepStrictEqual(parseEnvironmentSettingsJson('{"enabled":true,"baseUrl":"http://gateway"}'), {
      valid: true,
      value: { enabled: true, baseUrl: 'http://gateway' }
    });
    assert.strictEqual(parseEnvironmentSettingsJson('[]').valid, false);
    assert.strictEqual(getEnvironmentStatus({ enabled: true, stale: true }).label, 'Stale fallback');
  });

  assertTest('environment device helpers add, select, edit, and remove saved profiles immutably', () => {
    const empty = normalizeEnvironmentSettingsDraft({ devices: [], units: { temperature: 'C' } });
    const first = createEnvironmentDevice(empty, { name: 'Living room', baseUrl: 'http://living.local' });
    const withFirst = upsertEnvironmentDevice(empty, first);
    const selected = selectEnvironmentDevice(withFirst, first.id);
    const renamed = upsertEnvironmentDevice(selected, { ...first, name: 'Main room' });
    const removed = removeEnvironmentDevice(renamed, first.id);

    assert.deepStrictEqual(empty.devices, []);
    assert.strictEqual(first.id, 'living-room');
    assert.strictEqual(getActiveEnvironmentDevice(selected).baseUrl, 'http://living.local');
    assert.strictEqual(renamed.devices[0].name, 'Main room');
    assert.strictEqual(removed.activeDeviceId, null);
    assert.deepStrictEqual(removed.devices, []);
  });

  const {
    projectRatingDeck,
    applyPhotoEvent,
    getConfirmedPhotoPatch,
    normalizeSnapshot: normalizeClientSnapshot,
    normalizeSnapshotResponse,
    projectPhotoEvent
  } = await importClientModule('./client/src/state/frameSelectors.js');
  assertTest('Rating Deck cursor retains observed URL across refresh and clamps removal without mutating photos', () => {
    const a=Object.freeze({url:'a'}),b=Object.freeze({url:'b'}),c=Object.freeze({url:'c'});
    const photos=Object.freeze([a,b,c]),cursor=Object.freeze({url:'b',index:1});
    assert.deepStrictEqual(projectRatingDeck(photos,cursor),{index:1,photo:b});
    assert.deepStrictEqual(projectRatingDeck([c,a,b],cursor),{index:2,photo:b});
    assert.deepStrictEqual(projectRatingDeck([c,b],{url:'b',index:2}),{index:1,photo:b});
    assert.deepStrictEqual(projectRatingDeck([a,c],cursor),{index:1,photo:c});
    assert.deepStrictEqual(projectRatingDeck([a],cursor),{index:0,photo:a});
    assert.deepStrictEqual(projectRatingDeck([],cursor),{index:0,photo:null});
    assert.deepStrictEqual(projectRatingDeck(null,{url:null,index:NaN}),{index:0,photo:null});
    assert.deepStrictEqual(projectRatingDeck([a,b,b],{url:'b',index:2}),{index:2,photo:b});
    assert.deepStrictEqual(cursor,{url:'b',index:1});assert.deepStrictEqual(photos,[a,b,c]);
  });
  const { projectJobEvent, projectJobStatus, createRecrawlFeedback, beginRecrawlRequest, finishRecrawlRequest, observeRecrawlEvent } = await importClientModule('./client/src/state/jobStatus.js');
  const { projectCredentialSaveStatus } = await importClientModule('./client/src/state/credentialStatus.js');
  const credentialStatusSource = fs.readFileSync(
    path.join(__dirname, 'client/src/state/credentialStatus.js'),
    'utf8'
  );
  const {
    buildFieldPatch,
    buildWidgetVisibilityPatch
  } = await importClientModule('./client/src/state/actionPlans.js');
  const { buildMutationPlan } = await importClientModule('./client/src/api/requestPlans.js');
  const {
    createJsonUnavailableError,
    isJsonContentType,
    postJson,
    readJson
  } = await importClientModule('./client/src/api/jsonClient.js');

  assertTest('client state action plans are pure, partially applicable, and REST-shaped', () => {
    const buildThemePatch = buildFieldPatch('theme');
    const buildWidgetPatch = buildWidgetVisibilityPatch('clock');

    assert.deepStrictEqual(buildThemePatch('Cosmic Night'), { theme: 'Cosmic Night' });
    assert.deepStrictEqual(buildWidgetPatch(false), { widgets: { clock: false } });
    assert.deepStrictEqual(buildThemePatch(undefined), { theme: undefined });
  });

  assertTest('client action plans expose checked patch contracts', () => {
    const actionPlansSource = fs.readFileSync(
      path.join(__dirname, 'client/src/state/actionPlans.js'),
      'utf8'
    );

    assert.match(actionPlansSource, /^\/\/ @ts-check/);
    assert.match(actionPlansSource, /@typedef \{Record<string, unknown>\} StatePatch/);
    assert.match(
      actionPlansSource,
      /@typedef \{\{widgets: Record<string, boolean>\}\} WidgetVisibilityPatch/
    );
    assert.match(actionPlansSource, /@returns \{\(value: unknown\) => StatePatch\}/);
    assert.match(
      actionPlansSource,
      /@returns \{\(visible: boolean\) => WidgetVisibilityPatch\}/
    );
  });

  assertTest('client mutation plans keep REST and legacy payload projections declarative', () => {
    const buildCategoryPlan = buildMutationPlan({
      path: '/api/state/categories',
      event: 'change-category',
      body: (categories) => ({ categories })
    });
    const buildScreensaverPlan = buildMutationPlan({
      path: '/api/state/screensaver',
      event: 'set-screensaver-active',
      body: (active) => ({ active })
    });

    assert.deepStrictEqual(buildCategoryPlan('Scenic Nature,Liminal Spaces'), {
      path: '/api/state/categories',
      method: 'POST',
      body: { categories: 'Scenic Nature,Liminal Spaces' },
      legacy: {
        event: 'change-category',
        payload: 'Scenic Nature,Liminal Spaces'
      }
    });
    assert.deepStrictEqual(buildScreensaverPlan(false), {
      path: '/api/state/screensaver',
      method: 'POST',
      body: { active: false },
      legacy: {
        event: 'set-screensaver-active',
        payload: false
      }
    });
  });

  assertTest('client mutation plans expose a checked legacy transport contract', () => {
    const requestPlansSource = fs.readFileSync(
      path.join(__dirname, 'client/src/api/requestPlans.js'),
      'utf8'
    );

    assert.match(requestPlansSource, /^\/\/ @ts-check/);
    assert.match(requestPlansSource, /@typedef \{\{event: string, payload: unknown\}\} LegacyMutation/);
    assert.match(requestPlansSource, /legacy: LegacyMutation/);
    assert.match(requestPlansSource, /@typedef \{\{/);
    assert.match(requestPlansSource, /\}\} MutationPlanSpec/);
    assert.match(requestPlansSource, /@param \{MutationPlanSpec<Input>\} spec/);
    assert.match(requestPlansSource, /@returns \{\(input: Input\) => MutationPlan\}/);
  });

  assertTest('client JSON response contracts classify media types without transport state', () => {
    assert.strictEqual(isJsonContentType('application/json; charset=utf-8'), true);
    assert.strictEqual(isJsonContentType('application/problem+json'), true);
    assert.strictEqual(isJsonContentType('application/jsonp'), false);
    assert.strictEqual(isJsonContentType('text/html'), false);
    assert.strictEqual(createJsonUnavailableError(502).message, 'JSON API unavailable (502)');
  });

  assertTest('client JSON transport exposes checked payload and option contracts', () => {
    const jsonClientSource = fs.readFileSync(
      path.join(__dirname, 'client/src/api/jsonClient.js'),
      'utf8'
    );

    assert.match(jsonClientSource, /^\/\/ @ts-check/);
    assert.match(
      jsonClientSource,
      /@typedef \{\{ error\?: unknown, message\?: unknown \}\} ApiErrorPayload/
    );
    assert.match(
      jsonClientSource,
      /@typedef \{\{ method\?: string, body\?: unknown, requireJson\?: boolean, signal\?: AbortSignal \}\} JsonRequestOptions/
    );
    assert.match(jsonClientSource, /@type \{ApiErrorPayload\}/);
    assert.match(jsonClientSource, /@template Payload/);
    assert.match(jsonClientSource, /@param \{JsonRequestOptions\} \[options\]/);
    assert.match(jsonClientSource, /@returns \{Promise<Payload>\}/);
  });

  assertTest('client photo event projection updates the selected frame side immutably', () => {
    const snapshot = normalizeClientSnapshot({
      activePhoto: { url: 'primary-before' },
      activeSecondPhoto: { url: 'secondary-before' },
      currentFrame: {
        primary: { url: 'primary-before' },
        secondary: { url: 'secondary-before' },
        layout: 'split',
        crop: { primaryPercent: 40, secondaryPercent: 60 },
        context: { categories: ['Scenic Nature'] }
      }
    });
    const nextPrimary = { url: 'primary-after', title: 'Primary' };
    const nextSecondary = { url: 'secondary-after', title: 'Secondary' };

    const primaryResult = applyPhotoEvent(snapshot, 'primary', nextPrimary);
    const secondaryResult = applyPhotoEvent(snapshot, 'secondary', nextSecondary);

    assert.notStrictEqual(primaryResult, snapshot);
    assert.notStrictEqual(secondaryResult, snapshot);
    assert.deepStrictEqual(primaryResult.activePhoto, nextPrimary);
    assert.deepStrictEqual(primaryResult.currentFrame.primary, nextPrimary);
    assert.deepStrictEqual(primaryResult.currentFrame.secondary, snapshot.currentFrame.secondary);
    assert.deepStrictEqual(secondaryResult.activeSecondPhoto, nextSecondary);
    assert.deepStrictEqual(secondaryResult.currentFrame.secondary, nextSecondary);
    assert.deepStrictEqual(secondaryResult.currentFrame.primary, snapshot.currentFrame.primary);
    assert.deepStrictEqual(snapshot.activePhoto, { url: 'primary-before' });
    assert.deepStrictEqual(snapshot.activeSecondPhoto, { url: 'secondary-before' });
  });

  assertTest('client photo event projection preserves identity for missing snapshots or sides', () => {
    const snapshot = { activePhoto: { url: 'primary' } };

    assert.strictEqual(applyPhotoEvent(null, 'primary', { url: 'next' }), null);
    assert.strictEqual(applyPhotoEvent(snapshot, 'unknown', { url: 'next' }), snapshot);
  });

  assertTest('client photo event envelopes select the canonical frame side', () => {
    const primary = { url: 'primary' };
    const secondary = { url: 'secondary' };

    assert.deepStrictEqual(projectPhotoEvent('photo-update', primary), {
      side: 'primary',
      photo: primary
    });
    assert.deepStrictEqual(projectPhotoEvent('second-photo-update', secondary), {
      side: 'secondary',
      photo: secondary
    });
    assert.strictEqual(projectPhotoEvent('unknown-photo-event', primary), null);
    assert.strictEqual(projectPhotoEvent('toString', primary), null);
  });

  assertTest('client job status projection shares recrawl and vision state transitions', () => {
    assert.deepStrictEqual(projectJobStatus({
      type: 'recrawl',
      status: 'running',
      progress: { message: 'Fetching feeds' }
    }), {
      status: 'loading',
      message: 'Fetching feeds'
    });
    assert.deepStrictEqual(projectJobStatus({
      type: 'vision-analysis',
      status: 'succeeded',
      result: { taggedCount: 12 }
    }), {
      status: 'success',
      count: 12,
      message: 'Vision analysis completed successfully.',
      reset: true
    });
    assert.deepStrictEqual(projectJobStatus({
      type: 'recrawl',
      status: 'failed',
      error: 'Feed source unavailable'
    }), {
      status: 'error',
      message: 'Feed source unavailable',
      reset: true
    });
    assert.strictEqual(projectJobStatus({ type: 'unknown', status: 'running' }), null);
    assert.strictEqual(projectJobStatus({ type: 'toString', status: 'running' }), null);
    assert.strictEqual(projectJobStatus({ type: 'recrawl', status: 'cancelled' }), null);
    assert.deepStrictEqual(projectJobStatus({ type: 'recrawl', status: 'queued' }), {
      status: 'loading',
      message: 'Crawling web feeds & self-healing links...'
    });
    assert.strictEqual(projectJobStatus(null), null);
  });


  assertTest('modern and legacy recrawl completions retain the same degraded meaning', () => {
    const message = 'Feed recrawl completed with warnings: reddit (policy, HTTP 403). Cached photos remain available.';
    const modern = projectJobEvent('job-status', {
      type: 'recrawl', status: 'succeeded', progress: { message }, result: { visibleCount: 3 }
    });
    const legacy = projectJobEvent('recrawl-complete', { success: true, count: 3, message });
    assert.deepStrictEqual(legacy, modern);
    assert.strictEqual(legacy.update.message, message);
    assert.strictEqual(legacy.update.status, 'success');
    assert.strictEqual(legacy.update.count, 3);
    assert.strictEqual(projectJobEvent('recrawl-complete', {
      success: true, message: { unsafe: 'not a text message' }
    }).update.message, 'Feed recrawl completed successfully.');
  });

  assertTest('client job event projection normalizes legacy recrawl completion', () => {
    assert.deepStrictEqual(projectJobEvent('job-status', {
      type: 'vision-analysis',
      status: 'running'
    }), {
      type: 'vision-analysis',
      update: {
        status: 'loading',
        message: 'Analyzing photo metadata...'
      }
    });
    assert.deepStrictEqual(projectJobEvent('recrawl-complete', {
      success: true,
      count: 18
    }), {
      type: 'recrawl',
      update: {
        status: 'success',
        count: 18,
        message: 'Feed recrawl completed successfully.',
        reset: true
      }
    });
    assert.deepStrictEqual(projectJobEvent('recrawl-complete', {
      success: false,
      error: 'Feed source unavailable'
    }), {
      type: 'recrawl',
      update: {
        status: 'error',
        message: 'Feed source unavailable',
        reset: true
      }
    });
    assert.strictEqual(projectJobEvent('unknown', {}), null);
    assert.deepStrictEqual(projectJobEvent('job-status', null), {
      type: undefined,
      update: null
    });
  });

  assertTest('recrawl request uncertainty is recoverable without inventing an observed failure or count', () => {
    for (const response of [null, {}, { job: {} }, { job: { id: 'bad', type: 'recrawl', status: 'succeeded' } }]) {
      const request = {}, initial = createRecrawlFeedback();
      const pending = beginRecrawlRequest(initial, request);
      const settled = finishRecrawlRequest(pending, request, response);
      assert.equal(settled.status, 'unconfirmed'); assert.equal(settled.count, null); assert.equal(settled.request, null);
      assert.match(settled.message, /may already be running/); assert.equal(initial.request, null);
    }
  });

  const recrawlJob = (status, fields = {}) => ({ id: 'recrawl-1', type: 'recrawl', status,
    requestedAt: '2026-11-30T03:00:00.000Z', ...fields });
  assertTest('recrawl REST and live events retain warnings and genuine zero without claiming a current playback count', () => {
    for (const count of [0, 7]) {
      const request = {}, job = recrawlJob('succeeded', { progress: { message: 'Completed with warnings: fixture unavailable' }, result: { visibleCount: count } });
      const receipt = finishRecrawlRequest(beginRecrawlRequest(createRecrawlFeedback(), request), request, { job });
      const event = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', job);
      assert.equal(receipt.count, count); assert.equal(receipt.message, event.message); assert.match(receipt.message, /warnings/);
    }
    const malformed = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', recrawlJob('succeeded', { progress: { message: {} }, result: { visibleCount: '7' } }));
    assert.equal(malformed.count, null); assert.equal(typeof malformed.message, 'string');
  });

  assertTest('recrawl latest event wins over lost, malformed or old queued HTTP delivery in the same state queue', () => {
    for (const response of [null, {}, { job: recrawlJob('queued') }]) {
      const request = {}, pending = beginRecrawlRequest(createRecrawlFeedback(), request);
      const terminal = observeRecrawlEvent(pending, 'job-status', recrawlJob('succeeded', { result: { visibleCount: 9 } }));
      const settled = finishRecrawlRequest(terminal, request, response);
      assert.equal(settled.status, 'success'); assert.equal(settled.count, 9); assert.equal(settled.request, null);
      const running = observeRecrawlEvent(terminal, 'job-status', recrawlJob('running'));
      assert.strictEqual(running, terminal);
    }
  });

  assertTest('recrawl old job, contradictory terminal and duplicate unscoped legacy completion cannot erase a newer observation', () => {
    const newer = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', recrawlJob('failed', { id: 'recrawl-2', requestedAt: '2026-11-30T04:00:00.000Z', error: 'New failure' }));
    for (const job of [recrawlJob('succeeded'), recrawlJob('running'), recrawlJob('succeeded', { id: 'recrawl-2', requestedAt: '2026-11-30T04:00:00.000Z' })]) {
      assert.strictEqual(observeRecrawlEvent(newer, 'job-status', job), newer);
    }
    assert.strictEqual(observeRecrawlEvent(newer, 'recrawl-complete', { success: true, count: 500 }), newer);
    assert.strictEqual(observeRecrawlEvent(newer, 'job-status', { ...recrawlJob('running'), type: 'vision-analysis' }), newer);
  });

  assertTest('replaying the previous terminal job cannot confirm a new request whose receipt was lost', () => {
    const job = recrawlJob('succeeded', { result: { visibleCount: 7 } });
    const previous = observeRecrawlEvent(createRecrawlFeedback(), 'job-status', job);
    const request = {}, pending = beginRecrawlRequest(previous, request);
    const duplicate = observeRecrawlEvent(pending, 'job-status', job);
    assert.strictEqual(duplicate, pending);
    assert.equal(finishRecrawlRequest(duplicate, request, null).status, 'unconfirmed');
  });

  assertTest('a strictly newer queued recrawl receipt outranks an older job first observed during its request', () => {
    for (const oldStatus of ['queued', 'running', 'succeeded', 'failed']) {
      const token = {}, pending = beginRecrawlRequest(createRecrawlFeedback(), token);
      const old = recrawlJob(oldStatus, { id: 'old', requestedAt: '2026-11-30T01:00:00Z', result: { visibleCount: 7 } });
      const observed = observeRecrawlEvent(pending, 'job-status', old);
      const newer = recrawlJob('queued', { id: 'requested', requestedAt: '2026-11-30T02:00:00Z', progress: { message: 'Newer queued' } });
      const settled = finishRecrawlRequest(observed, token, { job: newer });
      assert.equal(settled.job.id, 'requested'); assert.equal(settled.status, 'loading');
      assert.equal(settled.message, 'Newer queued'); assert.equal(settled.count, null); assert.equal(settled.request, null);
      assert.equal(observed.job.id, 'old', 'pure admission must not mutate the input');
    }
  });

  assertTest('intervening same-job progress outranks equal or earlier receipt phase but accepts a later lifecycle phase', () => {
    const token = {}, queued = recrawlJob('queued');
    const pending = beginRecrawlRequest(createRecrawlFeedback(), token);
    const running = observeRecrawlEvent(pending, 'job-status', { ...queued, status: 'running', progress: { message: 'Current progress' } });
    for (const job of [queued, { ...queued, status: 'running', progress: { message: 'Earlier progress' } }]) {
      const settled = finishRecrawlRequest(running, token, { job });
      assert.equal(settled.message, 'Current progress'); assert.equal(settled.job.status, 'running'); assert.equal(settled.request, null);
    }
    const completed = finishRecrawlRequest(running, token, { job: { ...queued, status: 'succeeded', result: { visibleCount: 4 } } });
    assert.equal(completed.job.status, 'succeeded'); assert.equal(completed.count, 4);
    assert.strictEqual(observeRecrawlEvent(running, 'job-status', queued), running);
  });

  assertTest('unorderable tied modern identities and unscoped legacy events are not blindly overwritten by receipts', () => {
    const token = {}, pending = beginRecrawlRequest(createRecrawlFeedback(), token);
    const terminal = observeRecrawlEvent(pending, 'job-status', recrawlJob('succeeded', { result: { visibleCount: 9 } }));
    const tied = finishRecrawlRequest(terminal, token, { job: recrawlJob('queued', { id: 'tied-other' }) });
    assert.equal(tied.job.id, terminal.job.id); assert.equal(tied.count, 9);
    const legacy = observeRecrawlEvent(pending, 'recrawl-complete', { success: true, count: 3 });
    const unknownOrder = finishRecrawlRequest(legacy, token, { job: recrawlJob('queued') });
    assert.equal(unknownOrder.job, null); assert.equal(unknownOrder.count, 3); assert.equal(unknownOrder.request, null);
  });

  assertTest('recrawl legacy-only completion and explicit next request remain compatible while obsolete request tokens are ignored', () => {
    const request = {}, oldRequest = {}, legacy = observeRecrawlEvent(beginRecrawlRequest(createRecrawlFeedback(), request), 'recrawl-complete', { success: false, error: 'Legacy refused' });
    const settled = finishRecrawlRequest(legacy, request, null);
    assert.equal(settled.status, 'error'); assert.equal(settled.message, 'Legacy refused');
    assert.strictEqual(finishRecrawlRequest(settled, oldRequest, { job: recrawlJob('succeeded') }), settled);
    const next = {}, pending = beginRecrawlRequest(settled, next);
    const done = finishRecrawlRequest(pending, next, { job: recrawlJob('queued') });
    assert.equal(done.status, 'loading'); assert.equal(done.request, null);
  });

  assertTest('credential save acknowledgements share a pure status projection', () => {
    assert.deepStrictEqual(projectCredentialSaveStatus({ success: true }), {
      status: 'success',
      clearInput: true
    });
    assert.deepStrictEqual(projectCredentialSaveStatus({ success: false }), {
      status: 'error',
      clearInput: false
    });
    assert.strictEqual(projectCredentialSaveStatus({ success: 'true' }), null);
    assert.strictEqual(projectCredentialSaveStatus(null), null);
  });

  assertTest('credential save status exposes a checked unknown-safe contract', () => {
    assert.strictEqual(projectCredentialSaveStatus({ success: undefined }), null);
    assert.strictEqual(projectCredentialSaveStatus('not-an-acknowledgement'), null);
    assert.match(credentialStatusSource, /^\/\/ @ts-check/);
    assert.match(
      credentialStatusSource,
      /@typedef \{\{status: 'success'\|'error', clearInput: boolean\}\} CredentialSaveStatus/
    );
    assert.match(credentialStatusSource, /@param \{unknown\} response/);
    assert.match(credentialStatusSource, /@returns \{CredentialSaveStatus\|null\}/);
  });

  assertTest('photo mutation UI reconciles source-local metadata from the server response', () => {
    assert.deepStrictEqual(
      getConfirmedPhotoPatch('requested-url', { loved: true }, {
        photo: { url: '/api/google-photos/media/picker-1?w=2560&h=1440', loved: true }
      }),
      {
        url: '/api/google-photos/media/picker-1?w=2560&h=1440',
        patch: { loved: true }
      }
    );
    assert.deepStrictEqual(
      getConfirmedPhotoPatch('requested-url', { loved: false }, null),
      { url: 'requested-url', patch: { loved: false } }
    );
  });

  const {
    applyCategorySelection,
    applyFeedSourceConfigPatch,
    applyObservedFeedSource,
    getFeedSourceConfig,
    readFeedSourceReceipt,
    readFeedSourceSnapshot,
    settleFeedSourceEntry,
    getSelectedCategories,
    isCategorySelected,
    normalizeCategorySelection,
    serializeCategorySelection,
    toggleCategorySelection
  } = await importClientModule('./client/src/state/feedMutations.js');
  const { normalizeCategoryName } = await importClientModule('./client/src/state/categorySelection.js');

  assertTest('toggleCategorySelection normalizes commas and toggles without duplicating categories', () => {
    const sourceSelection = [' Scenic Nature ', 'Liminal Space', 'Liminal Space'];

    assert.deepStrictEqual(
      toggleCategorySelection('Liminal Spaces', 'Scenic Nature, Liminal Spaces'),
      ['Scenic Nature']
    );
    assert.deepStrictEqual(
      toggleCategorySelection('AI Creations', 'Scenic Nature, Liminal Spaces'),
      ['Scenic Nature', 'Liminal Spaces', 'AI Creations']
    );
    assert.deepStrictEqual(
      normalizeCategorySelection(' Scenic Nature , Scenic Nature ,AI Creations '),
      ['Scenic Nature', 'AI Creations']
    );
    assert.strictEqual(
      serializeCategorySelection([' Scenic Nature ', 'AI Creations', 'Scenic Nature']),
      'Scenic Nature,AI Creations'
    );
    assert.strictEqual(normalizeCategoryName('AI Creation'), 'AI Creations');
    assert.deepStrictEqual(normalizeCategorySelection(sourceSelection), [
      'Scenic Nature',
      'Liminal Spaces'
    ]);
    assert.deepStrictEqual(sourceSelection, [' Scenic Nature ', 'Liminal Space', 'Liminal Space']);
  });

  assertTest('client category helpers prefer canonical playback selection over stale top-level category strings', () => {
    const snapshot = {
      currentCategory: 'Scenic Nature',
      currentFrame: {
        context: {
          categories: ['AI Creation']
        }
      },
      playback: {
        selectedCategories: ['Liminal Space', 'Google Photos']
      }
    };

    assert.deepStrictEqual(
      getSelectedCategories(snapshot),
      ['Liminal Spaces', 'Google Photos']
    );
    assert.strictEqual(isCategorySelected(snapshot, 'Liminal Spaces'), true);
    assert.strictEqual(isCategorySelected(snapshot, 'AI Creations'), false);
    assert.deepStrictEqual(
      toggleCategorySelection('AI Creations', snapshot),
      ['Liminal Spaces', 'Google Photos', 'AI Creations']
    );
  });

  assertTest('normalizeSnapshot reconciles currentCategory with canonical playback selection', () => {
    const nextSnapshot = normalizeClientSnapshot({
      currentCategory: 'Scenic Nature',
      currentFrame: {
        layout: 'single',
        primary: { url: 'land-1', category: 'Google Photos' },
        secondary: null,
        crop: {
          primaryPercent: 100,
          primaryPositionY: 50,
          secondaryPercent: 50,
          secondaryPositionY: 50
        },
        context: {
          category: 'Google Photos',
          categories: ['AI Creation'],
          photoCount: 1,
          orientation: 'landscape',
          splitEligible: false
        }
      },
      playback: {
        selectedCategories: ['Liminal Space', 'Google Photos']
      }
    });

    assert.strictEqual(nextSnapshot.currentCategory, 'Liminal Spaces,Google Photos');
    assert.deepStrictEqual(nextSnapshot.playback.selectedCategories, ['Liminal Spaces', 'Google Photos']);
    assert.deepStrictEqual(nextSnapshot.currentFrame.context.categories, ['Liminal Spaces', 'Google Photos']);
  });

  assertTest('normalizeSnapshotResponse composes direct and mutation response snapshots without mutation', () => {
    const sourceSnapshot = {
      currentCategory: 'Scenic Nature',
      playback: { selectedCategories: ['Liminal Space'] },
      activePhoto: { url: 'land-1' }
    };
    const direct = normalizeSnapshotResponse(sourceSnapshot);
    const enveloped = normalizeSnapshotResponse({ state: sourceSnapshot });

    assert.deepStrictEqual(enveloped, direct);
    assert.deepStrictEqual(sourceSnapshot, {
      currentCategory: 'Scenic Nature',
      playback: { selectedCategories: ['Liminal Space'] },
      activePhoto: { url: 'land-1' }
    });
    assert.strictEqual(normalizeSnapshotResponse(null), null);
    assert.strictEqual(normalizeSnapshotResponse(undefined), undefined);
  });

  assertTest('applyCategorySelection patches both top-level and nested playback selection state', () => {
    const snapshot = {
      currentCategory: 'Scenic Nature',
      currentFrame: {
        layout: 'single',
        primary: { url: 'land-1' },
        secondary: null,
        crop: {
          primaryPercent: 100,
          primaryPositionY: 50,
          secondaryPercent: 50,
          secondaryPositionY: 50
        },
        context: {
          category: 'Scenic Nature',
          categories: ['Scenic Nature'],
          photoCount: 1,
          orientation: 'landscape',
          splitEligible: false
        }
      },
      playback: {
        selectedCategories: ['Scenic Nature'],
        activePhotoUrl: 'land-1',
        splitSeed: 0,
        lastDirection: 'next'
      }
    };

    const nextSnapshot = applyCategorySelection(snapshot, 'Scenic Nature,Liminal Spaces');
    assert.strictEqual(nextSnapshot.currentCategory, 'Scenic Nature,Liminal Spaces');
    assert.deepStrictEqual(nextSnapshot.playback.selectedCategories, ['Scenic Nature', 'Liminal Spaces']);
    assert.deepStrictEqual(nextSnapshot.currentFrame.context.categories, ['Scenic Nature', 'Liminal Spaces']);
    assert.deepStrictEqual(snapshot.playback.selectedCategories, ['Scenic Nature']);
    assert.deepStrictEqual(snapshot.currentFrame.context.categories, ['Scenic Nature']);
    assert.strictEqual(applyCategorySelection(null, 'Scenic Nature'), null);
  });

  assertTest('source settlement clears only the admitted observation and matching latest request revision', () => {
    const observed = {enabled:true, keywords:['accepted']};
    const snapshot = {searchKeywords:{Pool:[]}, feedConfigs:{Pool:{unsplash:observed}}};
    const request = {pool:'Pool',source:'unsplash',valid:true,revision:1,clearInput:true};
    const entry = {text:'submitted',revision:1,request,receipt:observed};
    const accepted = settleFeedSourceEntry(snapshot,'Pool','unsplash',entry);
    assert.equal(accepted.text,'');assert.equal(accepted.revision,2);assert.equal(accepted.outcome,'accepted');assert.equal(accepted.request,undefined);
    assert.equal(entry.text,'submitted');assert.strictEqual(entry.request,request);
    const newerDraft = settleFeedSourceEntry(snapshot,'Pool','unsplash',{...entry,text:'newer',revision:2});
    assert.equal(newerDraft.text,'newer');assert.equal(newerDraft.outcome,'accepted');
    const newer = {...snapshot,feedConfigs:{Pool:{unsplash:{keywords:['newer canonical']}}}};
    for(const state of [newer,{...snapshot,searchKeywords:{}}]) {
      const refused=settleFeedSourceEntry(state,'Pool','unsplash',entry);
      assert.equal(refused.text,'submitted');assert.equal(refused.error,'changed');assert.equal(refused.outcome,'');
    }
    assert.equal(settleFeedSourceEntry(snapshot,'Pool','unsplash',{...entry,request:{...request,valid:false}}).text,'submitted');
    assert.equal(settleFeedSourceEntry(snapshot,'Pool','wallhaven',entry).error,'changed');
    const pending={...entry,receipt:undefined};assert.strictEqual(settleFeedSourceEntry(snapshot,'Pool','unsplash',pending),pending);
  });
  assertTest('idle source observations retire success cues without locking or erasing fresh drafts and uncertainty', () => {
    const observation={enabled:true,keywords:['old']};
    const entry={text:'unsent',revision:3,observation,outcome:'accepted',error:'request'};
    const snapshot={searchKeywords:{Pool:[]},feedConfigs:{Pool:{unsplash:observation}}};
    assert.strictEqual(settleFeedSourceEntry(snapshot,'Pool','unsplash',entry),entry);
    const next=settleFeedSourceEntry({...snapshot,feedConfigs:{Pool:{unsplash:{enabled:false}}}},'Pool','unsplash',entry);
    assert.equal(next.text,'unsent');assert.equal(next.revision,3);assert.equal(next.outcome,'');assert.equal(next.observation,undefined);
    assert.equal(next.error,'request');assert.equal(entry.outcome,'accepted');
  });

  assertTest('source receipts validate exact pool/provider/patch without adopting full snapshots', () => {
    const observed={enabled:false,keywords:['current'],other:17};
    const receipt={pool:{name:'Pool',feedConfigs:{unsplash:observed}},feedSource:'unsplash',state:{theme:'obsolete'}};
    assert.deepStrictEqual(readFeedSourceReceipt(receipt,'Pool','unsplash',{enabled:false}),observed);
    assert.throws(()=>readFeedSourceReceipt(receipt,'Other','unsplash',{enabled:false}));
    assert.throws(()=>readFeedSourceReceipt(receipt,'Pool','wallhaven',{enabled:false}));
    assert.throws(()=>readFeedSourceReceipt(receipt,'Pool','unsplash',{enabled:true}));
    for(const value of [null,{}, {pool:{name:'Pool',feedConfigs:{unsplash:[]}},feedSource:'unsplash'}])assert.throws(()=>readFeedSourceReceipt(value,'Pool','unsplash',{}));
  });
  assertTest('source observations replace only the scoped source behind an unchanged current observation', () => {
    const snapshot={searchKeywords:{Pool:[]},feedConfigs:{Pool:{unsplash:{enabled:true,keywords:['old'],removed:1},wallhaven:{enabled:true}},Other:{}},theme:'newest',activePhoto:{url:'keep'}};
    const base=snapshot.feedConfigs.Pool.unsplash,observed={enabled:false};
    const next=applyObservedFeedSource(snapshot,'Pool','unsplash',base,observed);
    assert.deepStrictEqual(next.feedConfigs.Pool.unsplash,observed);
    assert.strictEqual(next.feedConfigs.Pool.wallhaven,snapshot.feedConfigs.Pool.wallhaven);
    assert.strictEqual(next.activePhoto,snapshot.activePhoto);assert.equal(next.theme,'newest');
    assert.strictEqual(applyObservedFeedSource(next,'Pool','unsplash',base,{enabled:true}),next);
    assert.strictEqual(applyObservedFeedSource({...snapshot,searchKeywords:{}},'Pool','unsplash',base,observed).feedConfigs,snapshot.feedConfigs);
    assert.deepStrictEqual(snapshot.feedConfigs.Pool.unsplash,base);
    const canonical={...snapshot,config:{searchKeywords:{Pool:[]},feedConfigs:snapshot.feedConfigs}};
    assert.deepStrictEqual(getFeedSourceConfig(canonical,'Pool','unsplash'),base);
  });
  assertTest('source recovery reads runtime only, refuses removed pools and preserves unknown fields', () => {
    const state={searchKeywords:{Pool:[]},feedConfigs:{Pool:{unsplash:{enabled:true,custom:{keep:'value'}}}}};
    assert.deepStrictEqual(readFeedSourceSnapshot({state},'Pool','unsplash'),state.feedConfigs.Pool.unsplash);
    assert.deepStrictEqual(readFeedSourceSnapshot(state,'Pool','unset'),{});
    assert.deepStrictEqual(readFeedSourceSnapshot({...state,config:{feedConfigs:state.feedConfigs}},'Pool','unsplash'),state.feedConfigs.Pool.unsplash);
    assert.throws(()=>readFeedSourceSnapshot(state,'Missing','unsplash'));
    assert.throws(()=>readFeedSourceSnapshot({...state,feedConfigs:{Pool:{unsplash:[]}}},'Pool','unsplash'));
    assert.throws(()=>readFeedSourceSnapshot({},'Pool','unsplash'));
  });

  assertTest('applyFeedSourceConfigPatch merges source patches without dropping sibling fields', () => {
    const snapshot = {
      feedConfigs: {
        'Scenic Nature': {
          reddit: { enabled: false, subreddits: ['EarthPorn'] }
        }
      },
      config: {
        feedConfigs: {
          'Scenic Nature': {
            reddit: { enabled: false, subreddits: ['EarthPorn'] }
          }
        }
      }
    };

    const nextSnapshot = applyFeedSourceConfigPatch(snapshot, 'Scenic Nature', 'reddit', {
      enabled: true,
      subreddits: ['SkyPorn']
    });

    assert.deepStrictEqual(nextSnapshot.feedConfigs['Scenic Nature'].reddit, {
      enabled: true,
      subreddits: ['SkyPorn']
    });
    assert.deepStrictEqual(nextSnapshot.config.feedConfigs['Scenic Nature'].reddit, {
      enabled: true,
      subreddits: ['SkyPorn']
    });
    assert.deepStrictEqual(snapshot.feedConfigs['Scenic Nature'].reddit, {
      enabled: false,
      subreddits: ['EarthPorn']
    });
    assert.strictEqual(applyFeedSourceConfigPatch(snapshot, '', 'reddit', {}), snapshot);
    assert.strictEqual(applyFeedSourceConfigPatch(snapshot, 'Scenic Nature', '', {}), snapshot);
    assert.strictEqual(applyFeedSourceConfigPatch(snapshot, 'Scenic Nature', 'reddit', null), snapshot);
  });

  const originalWindow = global.window;
  const originalFetch = global.fetch;

  try {
    global.window = {
      location: {
        port: '5000',
        protocol: 'http:',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:5000'
      }
    };

    const {
      getStateSnapshot: getClientStateSnapshot,
      saveUseApiToken: saveClientUseApiToken,
      selectCategories: selectClientCategories,
      setScreensaverActive: setClientScreensaverActive,
      startRecrawlJob: startClientRecrawlJob,
      startVisionAnalysisJob: startClientVisionAnalysisJob
    } = await importClientModule('./client/src/api/luminaClient.js');

    const requestCalls = [];
    global.fetch = async (url, options) => {
      requestCalls.push({ url, options });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json; charset=utf-8' },
        json: async () => ({ success: true })
      };
    };
    const readResult = await readJson('/api/environment');
    const postResult = await postJson('/api/environment/settings', { enabled: true });

    assertTest('shared client JSON transport keeps read and post effects at one boundary', () => {
      assert.deepStrictEqual(readResult, { success: true });
      assert.deepStrictEqual(postResult, { success: true });
      assert.deepStrictEqual(requestCalls, [
        {
          url: 'http://127.0.0.1:5000/api/environment',
          options: { method: 'GET', headers: undefined, body: undefined }
        },
        {
          url: 'http://127.0.0.1:5000/api/environment/settings',
          options: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true })
          }
        }
      ]);
    });

    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      json: async () => ({})
    });
    await assertAsyncTest('shared read contract rejects an HTML response before view-specific presentation', async () => {
      await assert.rejects(readJson('/api/environment'), /JSON API unavailable \(200\)/);
    });
    await assertAsyncTest('state snapshot reads use the shared strict JSON contract', async () => {
      await assert.rejects(getClientStateSnapshot(), /JSON API unavailable \(200\)/);
    });

    const emittedEvents = [];
    global.fetch = async () => ({
      ok: false,
      status: 404,
      json: async () => ({})
    });
    const fallbackResult = await selectClientCategories('Scenic Nature,Liminal Spaces', {
      socket: {
        emit: (...args) => emittedEvents.push(args)
      }
    });
    const fallbackSecretResult = await saveClientUseApiToken('secret-123', {
      socket: {
        emit: (...args) => emittedEvents.push(args)
      }
    });
    const fallbackScreensaverResult = await setClientScreensaverActive(false, {
      socket: {
        emit: (...args) => emittedEvents.push(args)
      }
    });
    const fallbackRecrawlResult = await startClientRecrawlJob({ categories: ['Scenic Nature'] }, {
      socket: {
        emit: (...args) => emittedEvents.push(args)
      }
    });
    const fallbackVisionResult = await startClientVisionAnalysisJob({ categories: ['Scenic Nature'] }, {
      socket: {
        emit: (...args) => emittedEvents.push(args)
      }
    });

    assertTest('selectCategories falls back to the legacy socket event when the REST route is missing', () => {
      assert.strictEqual(fallbackResult, null);
      assert.deepStrictEqual(emittedEvents[0], [
        ['change-category', 'Scenic Nature,Liminal Spaces']
      ][0]);
    });

    assertTest('saveUseApiToken falls back to the legacy socket event when the REST route is missing', () => {
      assert.strictEqual(fallbackSecretResult, null);
      assert.deepStrictEqual(emittedEvents[1], ['save-useapi-token', { token: 'secret-123' }]);
    });

    assertTest('the shared client fallback adapter preserves screensaver and job legacy events', () => {
      assert.deepStrictEqual([
        fallbackScreensaverResult,
        fallbackRecrawlResult,
        fallbackVisionResult
      ], [null, null, null]);
      assert.deepStrictEqual(emittedEvents.slice(2), [
        ['set-screensaver-active', false],
        ['trigger-recrawl', { categories: ['Scenic Nature'] }],
        ['trigger-vision-analysis', { categories: ['Scenic Nature'] }]
      ]);
    });

    global.fetch = async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'server unavailable' })
    });
    await assertAsyncTest('the shared client fallback adapter rethrows non-404 REST failures', async () => {
      await assert.rejects(
        setClientScreensaverActive(false, {
          socket: {
            emit: () => { throw new Error('socket fallback should not run'); }
          }
        }),
        /server unavailable/
      );
    });
  } finally {
    global.window = originalWindow;
    global.fetch = originalFetch;
  }

  const socketFamilyEmits = [];
  const compatibilityFallback = () => 'legacy-state-patch';
  const interpretSocketFamily = createSocketCommandSpecInterpreter({
    compatibility: {
      statePatch: compatibilityFallback,
      categorySelection: () => 'legacy-category'
    },
    emitSecretSaveResult: () => {},
    socket: {
      emit: (...args) => socketFamilyEmits.push(args)
    }
  });

  assertTest('socket command-family interpreter keeps its declared vocabulary closed', () => {
    const statePatch = interpretSocketFamily({ family: 'state-patch', event: 'change-theme' });
    const durableCommand = interpretSocketFamily({
      family: 'durable-command',
      event: 'change-category',
      decode: (payload) => ({ type: 'select-categories', payload }),
      fallbackKey: 'categorySelection'
    });
    const asyncJob = interpretSocketFamily({
      family: 'async-job',
      event: 'trigger-recrawl',
      decode: () => ({ type: 'request-recrawl' }),
      unavailableEvent: 'recrawl-complete',
      unavailablePayload: { success: false }
    });
    const unknown = interpretSocketFamily({ family: 'unknown-family', event: 'custom' });
    const inherited = interpretSocketFamily({ family: '__proto__', event: 'custom-inherited' });

    assert.strictEqual(statePatch.fallback, compatibilityFallback);
    assert.deepStrictEqual(durableCommand.decode(['Scenic Nature']), {
      type: 'select-categories',
      payload: ['Scenic Nature']
    });
    assert.strictEqual(durableCommand.fallback(), 'legacy-category');
    asyncJob.fallback();
    assert.deepStrictEqual(socketFamilyEmits, [['recrawl-complete', { success: false }]]);
    assert.deepStrictEqual(unknown, { event: 'custom' });
    assert.deepStrictEqual(inherited, { event: 'custom-inherited' });
  });

  const dispatchedCommands = [];
  const dispatchHarness = createSocketHarness({
    dispatchCommand: async (command) => {
      dispatchedCommands.push(command);
      return null;
    }
  });

  await dispatchHarness.socketHandlers['change-category']('Scenic Nature,Liminal Spaces');
  await dispatchHarness.socketHandlers['rate-photo']({ url: 'land-1', rating: 7 });
  await dispatchHarness.socketHandlers['mark-photo-broken']({ url: 'land-1' });
  await dispatchHarness.socketHandlers['set-photo-crop']({
    url: buildGooglePhotoProxyUrl('picker-123'),
    cropPercent: 62
  });
  await dispatchHarness.socketHandlers['update-keywords']({ category: 'Scenic Nature', keywords: ['forest', 'mist'] });
  await dispatchHarness.socketHandlers['update-feed-config']({
    category: 'Scenic Nature',
    source: 'reddit',
    config: {
      enabled: false,
      subreddits: ['CityPorn']
    }
  });
  await dispatchHarness.socketHandlers['update-excluded-keywords'](['forest', ' mist ']);
  await dispatchHarness.socketHandlers['save-useapi-token']({ token: 'secret-123' });

  assertTest('socket category, pool, photo, excluded-keyword, Google Photos, and admin compatibility events dispatch shared domain commands when available', () => {
    assert.deepStrictEqual(dispatchedCommands, [
      {
        type: 'select-categories',
        payload: {
          categories: 'Scenic Nature,Liminal Spaces'
        }
      },
      {
        type: 'rate-photo',
        payload: {
          url: 'land-1',
          rating: 7
        }
      },
      {
        type: 'mark-photo-broken',
        payload: {
          url: 'land-1'
        }
      },
      {
        type: 'set-photo-crop',
        payload: {
          url: buildGooglePhotoProxyUrl('picker-123'),
          cropPercent: 62
        }
      },
      {
        type: 'set-pool-keywords',
        payload: {
          name: 'Scenic Nature',
          keywords: ['forest', 'mist']
        }
      },
      {
        type: 'merge-pool-feed-config',
        payload: {
          name: 'Scenic Nature',
          source: 'reddit',
          config: {
            enabled: false,
            subreddits: ['CityPorn']
          }
        }
      },
      {
        type: 'update-excluded-keywords',
        payload: {
          keywords: ['forest', ' mist ']
        }
      },
      {
        type: 'save-env-secret',
        payload: {
          envKey: 'USEAPI_TOKEN',
          runtimeFlag: 'hasUseApiToken',
          value: 'secret-123'
        }
      }
    ]);
    assert.deepStrictEqual(
      dispatchHarness.socketEmits.find(([event]) => event === 'useapi-token-saved'),
      ['useapi-token-saved', { success: true }]
    );
  });

  assertTest('socket shared listener-spec table registers every shared command handler', () => {
    const missingEvents = SOCKET_COMMAND_LISTENER_SPECS
      .map(({ event }) => event)
      .filter((event) => typeof dispatchHarness.socketHandlers[event] !== 'function');

    assert.deepStrictEqual(missingEvents, []);
  });

  const statePatchCommands = [];
  const statePatchHarness = createSocketHarness({
    dispatchCommand: async (command) => {
      statePatchCommands.push(command);
      return null;
    }
  });
  await statePatchHarness.socketHandlers['change-theme'](' Cosmic Night ');
  await statePatchHarness.socketHandlers['toggle-auto-location'](true);
  await statePatchHarness.socketHandlers['toggle-widget']({ widgetName: 'clock', visible: 0 });

  assertTest('socket state-patch listener specs dispatch shared patch-state commands declaratively', () => {
    assert.deepStrictEqual(statePatchCommands, [
      {
        type: 'patch-state',
        payload: {
          theme: 'Cosmic Night'
        }
      },
      {
        type: 'patch-state',
        payload: {
          autoLocation: true
        }
      },
      {
        type: 'patch-state',
        payload: {
          widgets: {
            clock: 0
          }
        }
      }
    ]);
  });

  await assertAsyncTest('internal legacy addPool persists, crawls, refreshes and starts injected analysis without loading app', async () => {
    const photo = { url: 'new-photo', title: 'New pool', rating: 8, custom: 'retained' };
    let analysisFinished = false;
    const analysisPending = new Promise(resolve => setImmediate(() => { analysisFinished = true; resolve(); }));
    const keywords = ['mist', 'forest'];
    const harness = createLegacyCategoryHarness(createSocketHarness, {
      crawl: async (collections, feedConfigs, searchKeywords) => {
        assert.strictEqual(collections, harness.collections);
        assert.strictEqual(feedConfigs, harness.state.feedConfigs);
        assert.strictEqual(searchKeywords, harness.state.searchKeywords);
        assert.deepStrictEqual(collections['New Pool'], []);
        return { updatedCollections: { ...collections, 'New Pool': [photo] }, updatedAny: true };
      },
      combineFeedsBalanced: (categories, collections) => {
        harness.events.push('combine');
        assert.deepStrictEqual(categories, ['Scenic Nature', 'New Pool']);
        assert.strictEqual(collections, harness.collections);
        return [photo];
      },
      getSmartPhoto: (direction) => {
        harness.events.push('smart');
        assert.strictEqual(direction, 'next');
        return null; // Retain the first-photo fallback when the selector has no result.
      },
      analyze: () => analysisPending
    });
    harness.state.currentCategory = 'Scenic Nature, New Pool';
    await harness.callLegacyAdd({ name: ' New Pool ', keywords });
    assert.deepStrictEqual(harness.events, ['save', 'broadcast', 'crawl', 'save', 'combine', 'smart', 'broadcast', 'analyze']);
    assert.deepStrictEqual(harness.analysisArgs, [[]]);
    assert.strictEqual(analysisFinished, false, 'The socket handler must not await background analysis');
    assert.deepStrictEqual(harness.saves.map(({ collections }) => collections['New Pool']), [[], [photo]]);
    assert.deepStrictEqual(harness.saves[0].state.searchKeywords['New Pool'], keywords);
    assert.notStrictEqual(harness.state.searchKeywords['New Pool'], keywords);
    assert.deepStrictEqual(harness.state.feedConfigs['New Pool'], Object.fromEntries(
      ['unsplash', 'wallhaven', 'metmuseum', 'artic'].map(source => [source, { enabled: source !== 'artic', keywords }])
    ));
    assert.strictEqual(harness.state.activePhoto, photo);
    assert.deepStrictEqual(harness.ioEmits, [['photo-update', photo]]);
    assert.deepStrictEqual(harness.errors, []);
    assert.ok(!harness.imports.includes('./app.js'));
  });

  await assertAsyncTest('internal legacy addPool keeps unchanged crawls and duplicate guards without refreshing an unrelated selection', async () => {
    const harness = createLegacyCategoryHarness(createSocketHarness, {
      combineFeedsBalanced: () => { throw new Error('Must not refresh an unrelated selection'); },
      getSmartPhoto: () => { throw new Error('Must not select an unrelated photo'); }
    });
    const beforePhoto = harness.state.activePhoto;
    await harness.callLegacyAdd({ name: 'New Pool', keywords: 'mist, forest' });
    assert.deepStrictEqual(harness.events, ['save', 'broadcast', 'crawl', 'broadcast', 'analyze']);
    assert.deepStrictEqual(harness.collections['New Pool'], []);
    assert.strictEqual(harness.state.activePhoto, beforePhoto);
    assert.deepStrictEqual(harness.ioEmits, []);
    harness.state.searchKeywords['Configured Only'] = ['kept'];
    await harness.callLegacyAdd({ name: 'New Pool', keywords: ['ignored'] });
    await harness.callLegacyAdd({ name: 'Configured Only', keywords: ['ignored'] });
    await harness.callLegacyAdd({ name: 'Invalid', keywords: [] });
    assert.strictEqual(harness.events.length, 5);
    assert.deepStrictEqual(harness.state.searchKeywords['New Pool'], ['mist', 'forest']);
    assert.deepStrictEqual(harness.state.searchKeywords['Configured Only'], ['kept']);
    assert.deepStrictEqual(harness.errors, []);
  });

  await assertAsyncTest('internal legacy addPool retains the initial save and broadcast when crawling fails, without starting analysis', async () => {
    const harness = createLegacyCategoryHarness(createSocketHarness, {
      crawl: async () => { throw new Error('crawl unavailable'); }
    });
    await harness.callLegacyAdd({ name: 'New Pool', keywords: ['mist'] });
    assert.deepStrictEqual(harness.events, ['save', 'broadcast', 'crawl']);
    assert.deepStrictEqual(harness.errors, [['Error crawling new category "New Pool":', 'crawl unavailable']]);
    assert.deepStrictEqual(harness.collections['New Pool'], []);
    assert.deepStrictEqual(harness.state.searchKeywords['New Pool'], ['mist']);
    assert.deepStrictEqual(harness.analysisArgs, []);
  });

  await assertAsyncTest('internal legacy addPool reports rejected background analysis separately from crawl failure', async () => {
    const failure = new Error('analysis unavailable');
    const harness = createLegacyCategoryHarness(createSocketHarness, {
      analyze: () => Promise.reject(failure)
    });
    await harness.callLegacyAdd({ name: 'New Pool', keywords: ['mist'] });
    assert.deepStrictEqual(harness.events, ['save', 'broadcast', 'crawl', 'broadcast', 'analyze']);
    assert.deepStrictEqual(harness.errors, [['Error in background image analysis.']]);
    assert.deepStrictEqual(harness.analysisArgs, [[]]);
    assert.strictEqual(harness.saves.length, 1);
  });

  await assertAsyncTest('internal legacy addPool keeps synchronous analysis errors inside the existing crawl boundary', async () => {
    const harness = createLegacyCategoryHarness(createSocketHarness, {
      analyze: () => { throw new Error('analysis threw'); }
    });
    await harness.callLegacyAdd({ name: 'New Pool', keywords: ['mist'] });
    assert.deepStrictEqual(harness.events, ['save', 'broadcast', 'crawl', 'broadcast', 'analyze']);
    assert.deepStrictEqual(harness.errors, [['Error crawling new category "New Pool":', 'analysis threw']]);
  });

  await assertAsyncTest('socket add-category without a dispatcher refuses persistence and acknowledges failure', async () => {
    const harness = createLegacyCategoryHarness(createSocketHarness);
    const before = structuredClone({ state: harness.state, collections: harness.collections });
    const acknowledgements = [];
    await harness.socketHandlers['add-category']({ name: 'New Pool', keywords: ['mist'] }, value => acknowledgements.push(value));
    assert.deepStrictEqual(acknowledgements, [{ success: false }]);
    assert.deepStrictEqual({ state: harness.state, collections: harness.collections }, before);
    assert.deepStrictEqual(harness.events, []);
    assert.ok(!harness.imports.includes('./services/crawler.js'));
  });

  await assertAsyncTest('socket add-category prioritizes dispatcher success and rejection over legacy crawl and analysis', async () => {
    const commands = [];
    const failure = new Error('dispatch unavailable');
    const harness = createLegacyCategoryHarness(createSocketHarness, {
      dispatchCommand: async command => {
        commands.push(command);
        if (commands.length > 1) throw failure;
      }
    });
    const payload = { name: ' New Pool ', keywords: 'mist, forest' };
    const before = structuredClone({ state: harness.state, collections: harness.collections });
    await harness.socketHandlers['add-category'](payload);
    await harness.socketHandlers['add-category'](payload);
    assert.deepStrictEqual(commands, Array.from({ length: 2 }, () => ({
      type: 'add-pool', payload: { name: 'New Pool', keywords: ['mist', 'forest'] }
    })));
    assert.deepStrictEqual(harness.events, []);
    assert.deepStrictEqual({ state: harness.state, collections: harness.collections }, before);
    assert.deepStrictEqual(harness.errors, [['Socket Event: add-category failed:', failure.message]]);
    assert.ok(!harness.imports.includes('./services/crawler.js'));
  });

  const fallbackHarness = createSocketHarness();
  await fallbackHarness.socketHandlers['update-keywords']({
    category: 'Scenic Nature',
    keywords: ['forest', 'mist']
  });
  await fallbackHarness.socketHandlers['update-feed-config']({
    category: 'Scenic Nature',
    source: 'reddit',
    config: { enabled: false }
  });
  await fallbackHarness.socketHandlers['update-pool-policy']({
    category: 'Scenic Nature',
    policy: { retentionDays: 14, maxPhotos: 500 }
  });
  const poolFallbackBroadcasts = fallbackHarness.ioEmits.length;
  await fallbackHarness.socketHandlers['update-keywords']({
    category: 'Missing Pool',
    keywords: ['ignored']
  });

  assertTest('legacy pool compatibility mutations share persistence and broadcast boundaries', () => {
    assert.deepStrictEqual(fallbackHarness.state.searchKeywords['Scenic Nature'], ['forest', 'mist']);
    assert.deepStrictEqual(fallbackHarness.state.feedConfigs['Scenic Nature'].reddit, { enabled: false });
    assert.deepStrictEqual(fallbackHarness.state.poolPolicies['Scenic Nature'], {
      retentionDays: 14,
      maxPhotos: 500,
      schedule: {
        enabled: false,
        start: '22:00',
        end: '06:00',
        priority: 0
      }
    });
    assert.strictEqual(fallbackHarness.ioEmits.length, poolFallbackBroadcasts);
    assert.strictEqual(fallbackHarness.state.searchKeywords['Missing Pool'], undefined);
  });

  const photoFallbackHarness = createSocketHarness();
  const photoBroadcastStart = photoFallbackHarness.ioEmits.length;
  await photoFallbackHarness.socketHandlers['rate-photo']({
    url: 'land-1',
    rating: 7
  });
  await photoFallbackHarness.socketHandlers['set-photo-crop']({
    url: 'land-1',
    cropPercent: 62
  });
  await photoFallbackHarness.socketHandlers['set-photo-prevent-pairing']({
    url: 'land-1',
    preventPairing: true
  });
  const photoBroadcastsAfterMutations = photoFallbackHarness.ioEmits.length;
  await photoFallbackHarness.socketHandlers['mark-photo-broken']({
    url: 'missing-photo'
  });

  assertTest('photo mutations without the persistence dispatcher leave state and broadcasts unchanged', () => {
    assert.strictEqual(photoBroadcastsAfterMutations - photoBroadcastStart, 0);
    assert.deepStrictEqual(photoFallbackHarness.state.photosList[0], { url: 'land-1', title: 'Forest' });
    assert.strictEqual(photoFallbackHarness.ioEmits.length, photoBroadcastsAfterMutations);
  });

  await fallbackHarness.socketHandlers['next-photo']();

  assertTest('socket next-photo fallback still advances the active photo through the legacy smart selector', () => {
    assert.deepStrictEqual(fallbackHarness.state.activePhoto, {
      url: 'next-smart',
      title: 'next smart'
    });
    assert.deepStrictEqual(
      fallbackHarness.ioEmits.find(([event]) => event === 'photo-update'),
      ['photo-update', { url: 'next-smart', title: 'next smart' }]
    );
  });

  const excludedKeywordsFallbackHarness = createSocketHarness({
    combineFeedsBalanced: () => [{ url: 'replacement', title: 'Fresh Skyline' }]
  });
  await excludedKeywordsFallbackHarness.socketHandlers['update-excluded-keywords'](['  forest  ', '', 'mist']);

  assertTest('excluded-keyword mutation without the persistence dispatcher fails closed', () => {
    assert.deepStrictEqual(excludedKeywordsFallbackHarness.state.excludedKeywords, []);
    assert.deepStrictEqual(excludedKeywordsFallbackHarness.state.photosList, [{ url: 'land-1', title: 'Forest' }]);
    assert.deepStrictEqual(excludedKeywordsFallbackHarness.state.activePhoto, { url: 'land-1', title: 'Forest' });
    assert.equal(excludedKeywordsFallbackHarness.ioEmits.some(([event]) => event === 'state-sync'), false);
  });

  const telemetryHarness = createSocketHarness({
    resolveTvDisplayInfo: async () => ({ name: 'HDMI-1', width: 3840, height: 2160 })
  });
  await telemetryHarness.socketHandlers['report-tv-viewport']({ width: 1920, height: 1080 });

  assertTest('socket telemetry listeners keep viewport reporting explicit and lazy-load display info once', () => {
    assert.deepStrictEqual(telemetryHarness.state.tvViewport, {
      width: 1920,
      height: 1080,
      aspectRatio: 1920 / 1080,
      updatedAt: telemetryHarness.state.tvViewport.updatedAt
    });
    assert.deepStrictEqual(telemetryHarness.state.tvDisplayInfo, {
      name: 'HDMI-1',
      width: 3840,
      height: 2160
    });
    assert.strictEqual(typeof telemetryHarness.state.tvViewport.updatedAt, 'number');
    assert.deepStrictEqual(
      telemetryHarness.ioEmits.findLast(([event]) => event === 'state-sync'),
      ['state-sync', telemetryHarness.state]
    );
  });

  assertTest('legacy Google Photos URL refresh is not registered', () => {
    assert.strictEqual(telemetryHarness.socketHandlers['get-active-google-photo'], undefined);
  });

  const googleFallbackHarness = createSocketHarness();
  const originalIsGooglePhotoProxyUrl = googlePhotos.isGooglePhotoProxyUrl;
  const originalUpdateCachedMediaItemMetadata = googlePhotos.updateCachedMediaItemMetadata;
  const originalApplyCachedMediaItemMetadataToState = googlePhotos.applyCachedMediaItemMetadataToState;
  const googleFallbackUrl = buildGooglePhotoProxyUrl('picker-fallback');

  try {
    googlePhotos.isGooglePhotoProxyUrl = (value) => value === googleFallbackUrl;
    googlePhotos.updateCachedMediaItemMetadata = (value, metadata) => (
      value === googleFallbackUrl
        ? { id: 'picker-fallback', url: googleFallbackUrl, ...metadata }
        : null
    );
    googlePhotos.applyCachedMediaItemMetadataToState = (state, value, metadata) => {
      if (value !== googleFallbackUrl) {
        return null;
      }

      state.photosList = [{
        id: 'picker-fallback',
        url: googleFallbackUrl,
        title: 'Picker Photo',
        ...metadata
      }];
      state.activePhoto = { ...state.photosList[0] };
      return state.activePhoto;
    };

    await googleFallbackHarness.socketHandlers['set-photo-crop']({
      url: googleFallbackUrl,
      cropPercent: 48
    });

    assertTest('Google Photos mutation without the persistence dispatcher fails closed', () => {
      assert.deepStrictEqual(googleFallbackHarness.state.photosList, [{ url: 'land-1', title: 'Forest' }]);
      assert.deepStrictEqual(googleFallbackHarness.state.activePhoto, { url: 'land-1', title: 'Forest' });
      assert.equal(googleFallbackHarness.ioEmits.some(([event]) => event === 'state-sync'), false);
    });
  } finally {
    googlePhotos.isGooglePhotoProxyUrl = originalIsGooglePhotoProxyUrl;
    googlePhotos.updateCachedMediaItemMetadata = originalUpdateCachedMediaItemMetadata;
    googlePhotos.applyCachedMediaItemMetadataToState = originalApplyCachedMediaItemMetadataToState;
  }

  const asyncFallbackHarness = createSocketHarness();
  await asyncFallbackHarness.socketHandlers['trigger-recrawl']({});
  await asyncFallbackHarness.socketHandlers['trigger-vision-analysis']({});

  assertTest('socket async job fallback listeners emit explicit failure payloads when no dispatcher is available', () => {
    assert.deepStrictEqual(
      asyncFallbackHarness.socketEmits.findLast(([event]) => event === 'recrawl-complete'),
      ['recrawl-complete', { success: false, error: 'Recrawl dispatcher unavailable.' }]
    );
    assert.deepStrictEqual(
      asyncFallbackHarness.socketEmits.findLast(([event]) => event === 'job-status'),
      ['job-status', {
        type: 'vision-analysis',
        status: 'failed',
        error: 'Vision-analysis dispatcher unavailable.'
      }]
    );
  });

  const secretFailureHarness = createSocketHarness({
    dispatchCommand: async (command) => {
      if (command.type === 'save-env-secret') {
        throw new Error('persist failed');
      }
      return null;
    }
  });
  await secretFailureHarness.socketHandlers['save-tumblr-api-key']({ value: 'tumblr-secret' });

  assertTest('socket secret-save listener specs acknowledge shared command failures without throwing', () => {
    assert.deepStrictEqual(
      secretFailureHarness.socketEmits.findLast(([event]) => event === 'tumblr-api-key-saved'),
      ['tumblr-api-key-saved', { success: false, error: 'persist failed' }]
    );
  });
}

module.exports = { runClientStateTests };
