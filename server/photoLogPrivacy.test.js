// Synthetic socket and collection fixtures: persistence is always a no-op.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

const load = (filename, overrides, globals) => {
  const file = path.join(__dirname, filename), module = { exports: {} }, nativeRequire = createRequire(file);
  const names = Object.keys(globals);
  compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'require', ...names], { filename: file })(
    module, name => Object.hasOwn(overrides, name) ? overrides[name] : nativeRequire(name), ...Object.values(globals)
  );
  return module.exports;
};

test('socket and legacy photo mutation logs omit signed photo URLs', async () => {
  const entries = [], writes = [];
  const consoleFixture = Object.fromEntries(['log', 'warn', 'error'].map(level => [level, (...args) => entries.push(args)]));
  const writer = load('config/collections.js', {
    './collectionsCodec.js': { saveCollectionsSnapshot: input => writes.push(input) }
  }, { process: { env: { NODE_ENV: 'synthetic-fixture' } }, __dirname: path.join(__dirname, 'config'), console: consoleFixture });
  const google = { isGooglePhotoProxyUrl: () => false };
  const compatibility = load('socketLegacyCompatibility.js', {
    './services/googlePhotos.js': google, './config/collections.js': writer, './config/env.js': { persistEnvVars() {} }
  }, { console: consoleFixture });
  const sockets = load('sockets.js', {
    './services/googlePhotos.js': google, './services/notifier.js': {}, './services/system.js': {},
    './socketLegacyCompatibility.js': compatibility
  }, { console: consoleFixture });
  const url = 'https://photos.invalid/private-photo?signature=SYNTHETIC_SIGNATURE';
  const photo = { url, rating: 5 }, collections = { Fixture: [photo] }, state = { photosList: [photo] };
  const handlers = new Map(), commands = [];
  let connect;
  const io = { on: (_event, callback) => { connect = callback; }, emit() {} };
  const setup = dispatchCommand => {
    sockets({ io, state, collections, getLocalIpAddresses: () => [], getSmartPhoto: () => null, dispatchCommand });
    connect({ id: 'synthetic', on: (event, handler) => handlers.set(event, handler), emit() {} });
  };

  setup(command => { commands.push(command); });
  await handlers.get('mark-photo-broken')({ url });
  assert.equal(commands[0].payload.url, url, 'the registered socket receives the original URL');
  setup(undefined);
  // Strict socket mutations require the dispatcher; exercise the legacy writer
  // directly here while the broken-photo socket still uses compatibility.
  for (const [method, args, property, expected] of [
    ['updatePhotoRating', [7], 'rating', 7],
    ['updatePhotoCrop', [60, 40], 'cropPercent', 60],
    ['updatePhotoPreventPairing', [true], 'preventPairing', true]
  ]) {
    writer[method](collections, state, url, ...args);
    assert.equal(collections.Fixture[0][property], expected);
  }
  await handlers.get('mark-photo-broken')({ url });
  assert.equal(collections.Fixture[0].isBroken, true);
  assert.equal(writes.length, 4, 'all mutation logs are exercised with persistence stubbed');
  const logs = JSON.stringify(entries);
  assert.match(logs, /mark-photo-broken received/);
  assert.match(logs, /Saved photo rating/);
  assert.match(logs, /Saved photo crop details/);
  assert.match(logs, /Saved photo pairing preference/);
  assert.match(logs, /Marked photo as broken/);
  assert.ok(!logs.includes(url));
  assert.ok(!logs.includes('SYNTHETIC_SIGNATURE'));
  assert.ok(!logs.includes('private-photo'));
});

test('legacy collection mutations apply memory only after persistence succeeds', () => {
  let fail = true;
  const writer = load('config/collections.js', {
    './collectionsCodec.js': { saveCollectionsSnapshot: () => { if (fail) throw new Error('synthetic write failure'); } }
  }, { process: { env: { NODE_ENV: 'synthetic-fixture' } }, __dirname: path.join(__dirname, 'config'), console: { log() {}, error() {} } });
  const collections = { A: [{ url: 'fixture', rating: 5 }] };
  const state = { photosList: [{ url: 'fixture', rating: 5 }], activePhoto: { url: 'fixture', rating: 5 } };
  const before = JSON.stringify({ collections, state });
  assert.throws(() => writer.updatePhotoRating(collections, state, 'fixture', 1), /synthetic write failure/);
  assert.equal(JSON.stringify({ collections, state }), before);
  fail = false;
  assert.equal(writer.updatePhotoRating(collections, state, 'fixture', 1), true);
  assert.equal(collections.A[0].rating, 1);
  assert.equal(state.photosList.length, 0);
  assert.equal(state.activePhoto.rating, 1);
});

test('duplicate disk refusal leaves legacy mutation memory and file unchanged', t => {
  const os = require('node:os');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-legacy-transaction-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const jsonPath = path.join(directory, 'collections.json');
  const bytes = JSON.stringify({ feeds: { A: [{ url: 'fixture', rating: 5 }, { url: 'fixture', rating: 4 }] } });
  fs.writeFileSync(jsonPath, bytes);
  const codec = require('./config/collectionsCodec.js');
  const writer = load('config/collections.js', {
    './collectionsCodec.js': { saveCollectionsSnapshot: options => codec.saveCollectionsSnapshot({ ...options, jsonPath }) }
  }, { process: { env: { NODE_ENV: 'synthetic-fixture' } }, __dirname: path.join(__dirname, 'config'), console: { log() {}, error() {} } });
  const collections = { A: [{ url: 'fixture', rating: 5 }, { url: 'fixture', rating: 4 }] };
  const state = { photosList: [{ url: 'fixture', rating: 5 }] };
  const before = JSON.stringify({ collections, state });
  assert.throws(() => writer.updatePhotoRating(collections, state, 'fixture', 1), { code: 'DUPLICATE_COLLECTION_URLS' });
  assert.equal(JSON.stringify({ collections, state }), before);
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), bytes);
});
