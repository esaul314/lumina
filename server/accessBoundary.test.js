// Synthetic transports only: no application config, credentials or data.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const path = require('node:path');
const { Server } = require('socket.io');
const { io: client } = require('../client/node_modules/socket.io-client');
const { chromium } = require('@playwright/test');
const { createAccessBoundary } = require('./accessBoundary.js');

const request = (port, path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
    res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
  });
  req.on('error', reject); req.end();
});

test('HTTP, media and socket boundaries reject foreign origins and unsafe metadata-free requests', async t => {
  const app = express();
  const server = http.createServer(app);
  const admitted = [];
  const access = createAccessBoundary({ getPort: () => server.address().port, remote: 'https://remote.example.test' });
  const io = new Server(server, { allowRequest: (req, done) => done(null, access.allows(req)) });
  io.engine.use(access.middleware);
  app.use(access.middleware);
  app.get('/fixture-client.js', (_req, res) => res.sendFile(path.join(__dirname, '../client/node_modules/socket.io-client/dist/socket.io.min.js')));
  app.use((req, res) => { admitted.push(`${req.method} ${req.url}`); res.end('synthetic'); });
  io.on('connection', socket => socket.on('synthetic', reply => reply('ok')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => io.close(resolve)));
  const port = server.address().port;
  const host = `localhost:${port}`;
  const local = `http://${host}`;
  const remote = 'https://remote.example.test';
  const get = (path, headers = {}) => request(port, path, { headers: { host, ...headers } });
  assert.equal((await get('/api/state')).status, 200);
  assert.equal((await get('/api/google-photos/media/synthetic', { origin: 'https://evil.example.test' })).status, 403);
  assert.equal((await get('/api/state', { host: `evil.example.test:${port}` })).status, 403);
  assert.equal((await get('/api/state', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get('/api/photos?category=synthetic')).status, 403);
  assert.equal((await get('/API/PHOTOS/?category=synthetic')).status, 403);
  assert.equal((await get('/api/photos?category=synthetic', { 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await get('/api/auth/google/sandbox-callback')).status, 403);
  assert.equal((await get('/API/AUTH/GOOGLE/SANDBOX-CALLBACK/')).status, 403);
  assert.equal((await get('/api/auth/google/callback?state=synthetic', { 'sec-fetch-site': 'cross-site' })).status, 200);
  assert.equal((await request(port, '/api/state', { method: 'PATCH', headers: { host } })).status, 403);
  assert.equal((await request(port, '/api/state', { method: 'PATCH', headers: { host, origin: local } })).status, 200);
  assert.equal((await request(port, '/api/auth/google/picker', { method: 'POST', headers: { host } })).status, 403);
  assert.equal((await request(port, '/api/auth/google/picker', { method: 'POST', headers: { host, origin: 'https://evil.example.test' } })).status, 403);
  assert.equal((await request(port, '/api/auth/google/picker', { method: 'POST', headers: { host, origin: local } })).status, 200);
  assert.equal((await get('/api/state', { host: 'remote.example.test', origin: remote })).status, 200);
  assert.equal((await get('/api/state', { host: 'remote.example.test', origin: 'http://remote.example.test' })).status, 403);
  assert.equal((await get('/api/state', { host: 'remote.example.test', origin: 'https://evil.example.test', 'x-forwarded-host': 'remote.example.test' })).status, 403);
  assert.equal((await get('/api/state')).headers['access-control-allow-origin'], undefined);
  assert.equal((await get('/api/state')).headers['cross-origin-resource-policy'], 'same-origin');

  for (const transport of ['polling', 'websocket']) {
    const connect = origin => new Promise(resolve => {
      const socket = client(`http://127.0.0.1:${port}`, {
        transports: [transport], reconnection: false, timeout: 2000,
        extraHeaders: { origin }
      });
      socket.once('connect', () => { socket.close(); resolve(true); });
      socket.once('connect_error', () => { socket.close(); resolve(false); });
    });
    assert.equal(await connect(`http://127.0.0.1:${port}`), true, `${transport} same-origin`);
    assert.equal(await connect('https://evil.example.test'), false, `${transport} foreign origin`);
  }

  const browser = await chromium.launch({ executablePath: process.env.LUMINA_CHROMIUM_PATH || '/usr/bin/chromium-browser', headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.addScriptTag({ url: '/fixture-client.js' });
  const browserResults = await page.evaluate(async () => {
    const patch = await fetch('/api/state', { method: 'PATCH' });
    const photos = await fetch('/api/photos?category=synthetic');
    const socketResult = transport => new Promise(resolve => {
      const socket = window.io({ transports: [transport], reconnection: false, timeout: 3000 });
      const timer = setTimeout(() => { socket.close(); resolve('timeout'); }, 5000);
      const finish = value => { clearTimeout(timer); socket.close(); resolve(value); };
      socket.on('connect', () => socket.emit('synthetic', finish));
      socket.on('connect_error', () => finish('error'));
    });
    return [patch.status, photos.status, await socketResult('polling'), await socketResult('websocket')];
  });
  assert.deepEqual(browserResults, [200, 200, 'ok', 'ok']);
  const attacker = http.createServer((_req, res) => res.end('synthetic attacker'));
  await new Promise(resolve => attacker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => attacker.close(resolve)));
  await page.goto(`http://127.0.0.1:${attacker.address().port}/`);
  admitted.length = 0;
  const attack = await page.evaluate(async target => {
    await fetch(`${target}/api/state`, { method: 'POST', mode: 'no-cors', body: 'synthetic' }).catch(() => {});
    await new Promise(resolve => {
      const image = new Image(); image.onload = image.onerror = resolve;
      image.src = `${target}/api/photos?category=synthetic`;
    });
    return new Promise(resolve => {
      const socket = new WebSocket(target.replace('http:', 'ws:') + '/socket.io/?EIO=4&transport=websocket');
      const timer = setTimeout(() => { socket.close(); resolve('timeout'); }, 3000);
      socket.onopen = () => { clearTimeout(timer); socket.close(); resolve('open'); };
      socket.onerror = () => { clearTimeout(timer); resolve('rejected'); };
    });
  }, `http://127.0.0.1:${port}`);
  assert.equal(attack, 'rejected');
  assert.deepEqual(admitted, []);
});

test('remote origin configuration fails closed', () => {
  for (const remote of ['http://remote.example.test', 'https://remote.example.test/path', 'https://user@remote.example.test', '*']) {
    assert.throws(() => createAccessBoundary({ getPort: () => 5000, remote }));
  }
  const access = createAccessBoundary({ getPort: () => 5000 });
  assert.equal(access.allows({ method: 'GET', headers: { host: 'remote.example.test' } }), false);
});

test('loopback origin support and default-port browser limitation are explicit', () => {
  const access = createAccessBoundary({ getPort: () => 5000 });
  const post = (host, origin) => access.allows({ method: 'POST', url: '/api/auth/google/login', headers: { host, origin } });
  assert.equal(post('localhost:5000', 'http://localhost:5000'), true);
  assert.equal(post('127.0.0.1:5000', 'http://127.0.0.1:5000'), true);
  assert.equal(post('[::1]:5000', 'http://[::1]:5000'), false);
  assert.equal(post('127.0.0.2:5000', 'http://127.0.0.2:5000'), false);
  const port80 = createAccessBoundary({ getPort: () => 80 });
  assert.equal(port80.allows({ method: 'POST', url: '/api/auth/google/login',
    headers: { host: 'localhost', origin: 'http://localhost' } }), false);
  assert.equal(port80.allows({ method: 'POST', url: '/api/auth/google/login',
    headers: { host: 'localhost:80', origin: 'http://localhost' } }), false);
});
