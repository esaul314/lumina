// Closed Vision fixtures: no production cache, credentials, providers or images.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const path = require('node:path');
const http = require('node:http');
const source = readFileSync(path.join(__dirname, 'vision.js'), 'utf8');

function fixture({ ids = [], config = {}, catalogStatus = 200, fetchImpl, allowFallback = false, sourceCode = source } = {}) {
  const calls = [], writes = [], state = { visionConfig: config, allowOpenAiFallback: allowFallback };
  const fakeFs = { existsSync: () => false, writeFileSync: (_path, body) => writes.push(JSON.parse(body)) };
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (fetchImpl) return fetchImpl(url, options);
    if (url.endsWith('/models')) return { ok: catalogStatus === 200, json: async () => ({ data: ids.map(id => ({ id })) }) };
    if (url === 'https://fixture.invalid/photo.jpg') return { ok: true, arrayBuffer: async () => Buffer.from('fixture image') };
    if (url.endsWith('/chat/completions')) return { ok: true, json: async () => ({ choices: [{ message: { content: '{"isSunny":true,"isCloudy":false,"isRain":false,"isSnowy":false,"isNight":false}' } }] }) };
    throw new Error('Unexpected fixture request');
  };
  const module = { exports: {} };
  const requireFixture = name => name === 'fs' ? fakeFs : name === '../config/state.js' ? { screensaverState: state } : name === 'path' ? path : assert.fail('Unexpected dependency');
  compileFunction(sourceCode, ['module', 'require', '__dirname', 'fetch', 'AbortSignal', 'console'])(module, requireFixture, __dirname, fetch, AbortSignal, { log() {}, warn() {}, error() {} });
  return { ...module.exports, calls, writes };
}

test('explicit live model ID is selected even without a vision naming convention', async () => {
  const f = fixture({ ids: ['gpt-4o', 'other-vl'] });
  assert.equal(await f.discoverVisionModel('https://fixture.invalid/v1', 'gpt-4o', 'fixture-key'), 'gpt-4o');
  assert.equal(f.calls[0].options.headers.Authorization, 'Bearer fixture-key');
  assert.equal(f.calls[0].options.redirect, 'error');
  assert.ok(f.calls[0].options.signal);
});

test('automatic discovery remains conservative and does not invent absent models', async () => {
  const f = fixture({ ids: ['plain-model', 'model-vl'] });
  assert.equal(await f.discoverVisionModel('https://fixture.invalid/v1', 'missing'), 'model-vl');
  assert.equal(f.calls[0].options.headers, undefined);
  const empty = fixture({ ids: ['plain-model'] });
  assert.equal(await empty.discoverVisionModel('https://fixture.invalid/v1', 'missing'), null);
  const denied = fixture({ catalogStatus: 401 });
  assert.equal(await denied.discoverVisionModel('https://fixture.invalid/v1', 'gpt-4o', 'fixture-key'), null);
});

test('analysis uses the configured key for catalog and exact selected model for inference', async () => {
  const f = fixture({ ids: ['gpt-4o'], config: { apiUrl: 'https://fixture.invalid/v1', model: 'gpt-4o', apiKey: 'fixture-key' } });
  const result = await f.analyzeImageContent('https://fixture.invalid/photo.jpg', 'fixture');
  assert.equal(result.isSunny, true);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[0].options.headers.Authorization, 'Bearer fixture-key');
  assert.equal(f.calls[0].options.redirect, 'error');
  assert.equal(f.calls[2].options.headers.Authorization, 'Bearer fixture-key');
  assert.equal(JSON.parse(f.calls[2].options.body).model, 'gpt-4o');
  assert.equal(f.writes.length, 1);
});

test('absent configured model does not fetch the photo or claim analysis', async () => {
  const f = fixture({ ids: ['plain-model'], config: { apiUrl: 'https://fixture.invalid/v1', model: 'missing', apiKey: 'fixture-key' } });
  assert.equal(await f.analyzeImageContent('https://fixture.invalid/photo.jpg', 'fixture'), null);
  assert.equal(f.calls.length, 1);
  assert.equal(f.writes.length, 0);
});

// Loopback-only proof that a catalog redirect cannot forward the configured key.
test('authenticated catalog rejects redirect before reaching another origin', async () => {
  let targetCalls = 0, observedAuthorization;
  const target = http.createServer((_req, res) => { targetCalls++; res.end('{}'); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const origin = http.createServer((req, res) => {
    observedAuthorization = req.headers.authorization;
    res.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/models` });
    res.end();
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  try {
    const f = fixture({ fetchImpl: globalThis.fetch });
    await assert.rejects(f.discoverVisionModel(`http://127.0.0.1:${origin.address().port}`, 'fixture-vl', 'fixture-key'));
    assert.equal(observedAuthorization, 'Bearer fixture-key');
    assert.equal(targetCalls, 0);
  } finally {
    origin.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(resolve => origin.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

// Both inference paths carry photo bytes; redirects must never forward them.
test('primary and opted-in fallback reject redirected inference without leaking photo', async () => {
  let leaked = 0;
  const target = http.createServer((req, res) => { leaked++; req.resume(); res.end('{}'); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const origin = http.createServer((req, res) => {
    req.resume();
    res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/capture` });
    res.end();
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${origin.address().port}`;
  try {
    for (const allowFallback of [false, true]) {
      const f = fixture({ allowFallback, config: { apiUrl: base, model: 'fixture-vl', fallbackUrl: base },
        fetchImpl: (url, options) => {
          if (url.endsWith('/models')) return { ok: true, json: async () => ({ data: [{ id: 'fixture-vl' }] }) };
          if (url === 'https://fixture.invalid/photo.jpg') return { ok: true, arrayBuffer: async () => Buffer.from('private fixture') };
          return globalThis.fetch(url, options);
        }
      });
      assert.equal(await f.analyzeImageContent('https://fixture.invalid/photo.jpg'), null);
      const posts = f.calls.filter(call => call.url.endsWith('/chat/completions'));
      assert.equal(posts.length, allowFallback ? 2 : 1);
      assert.ok(posts.every(call => call.options.redirect === 'error'));
      assert.equal(f.writes.length, 0);
    }
    assert.equal(leaked, 0);
  } finally {
    origin.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(resolve => origin.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

// A real 307 with the former fetch options forwards the private request body.
test('old inference redirect behavior forwards photo bytes to target', async () => {
  let received = '';
  const target = http.createServer((req, res) => { req.setEncoding('utf8'); req.on('data', chunk => { received += chunk; }); req.on('end', () => { res.writeHead(500); res.end(); }); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const origin = http.createServer((req, res) => { req.resume(); res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/capture` }); res.end(); });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  try {
    const f = fixture({ sourceCode: source.replace(/\s*redirect: 'error', \/\/ Do not forward photo data to a redirected endpoint\./, ''),
      config: { apiUrl: `http://127.0.0.1:${origin.address().port}`, model: 'fixture-vl' },
      fetchImpl: (url, options) => {
        if (url.endsWith('/models')) return { ok: true, json: async () => ({ data: [{ id: 'fixture-vl' }] }) };
        if (url === 'https://fixture.invalid/photo.jpg') return { ok: true, arrayBuffer: async () => Buffer.from('private fixture') };
        return globalThis.fetch(url, options);
      }
    });
    assert.equal(await f.analyzeImageContent('https://fixture.invalid/photo.jpg'), null);
    assert.match(received, /cHJpdmF0ZSBmaXh0dXJl/);
  } finally {
    origin.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(resolve => origin.close(resolve)), new Promise(resolve => target.close(resolve))]);
  }
});

test('explicit fallback succeeds when the primary inference fails', async () => {
  for (const key of ['', 'fixture-key']) {
    const f = fixture({ allowFallback: true, config: { apiUrl: 'https://primary.invalid/v1', model: 'fixture-vl', fallbackUrl: 'https://fallback.invalid/v1', fallbackApiKey: key },
      fetchImpl: (url) => {
        if (url.endsWith('/models')) return { ok: true, json: async () => ({ data: [{ id: 'fixture-vl' }] }) };
        if (url === 'https://fixture.invalid/photo.jpg') return { ok: true, arrayBuffer: async () => Buffer.from('private fixture') };
        if (url.startsWith('https://primary.invalid/')) return { ok: false, status: 503 };
        if (url.startsWith('https://fallback.invalid/')) return { ok: true, json: async () => ({ choices: [{ message: { content: '{"isSunny":true}' } }] }) };
        throw new Error('Unexpected fixture request');
      }
    });
    assert.equal((await f.analyzeImageContent('https://fixture.invalid/photo.jpg')).isSunny, true);
    const fallback = f.calls.find(call => call.url.startsWith('https://fallback.invalid/'));
    assert.equal(fallback.options.redirect, 'error');
    assert.equal(fallback.options.headers.Authorization, key ? `Bearer ${key}` : undefined);
    assert.equal(f.writes.length, 1);
  }
});
