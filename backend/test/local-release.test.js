const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createAppFetch } = require('./helpers/app-fetch');
const { createReleaseApp } = require('../src/local-release');

async function fixture(t, checkReady = async () => {}) {
  // The installed release is under ~/.local so the parent path contains a dot-directory.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), '.medkey-release-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dist = path.join(root, 'dist');
  await fs.mkdir(path.join(dist, 'assets'), { recursive: true });
  await fs.writeFile(path.join(dist, 'index.html'), '<main>MedKey</main>');
  await fs.writeFile(path.join(dist, 'assets', 'bundle-hash123.js'), 'export default 1;');
  const api = express();
  api.get('/api/v1/sample', (req, res) => res.json({ ok: true }));
  api.get('/demo', (req, res) => res.send('developer tooling'));
  const request = createAppFetch(createReleaseApp({ api, dist, checkReady }));
  return (url, headers = {}) => request(url, { headers: { host: '127.0.0.1:4180', ...headers } });
}

test('release serves the SPA on direct navigation and immutable assets from the build only', async (t) => {
  const request = await fixture(t);
  for (const url of ['/', '/login', '/folders/abc/documents/xyz?tab=notes']) {
    const page = await request(url);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), '<main>MedKey</main>');
    assert.match(page.headers.get('cache-control'), /no-cache/);
  }
  const asset = await request('/assets/bundle-hash123.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('cache-control'), /immutable/);
  for (const url of ['/assets/missing.js', '/demo', '/app.env', '/src/main.jsx']) {
    assert.equal((await request(url)).status, 404);
  }
});

test('release separates API misses and failed storage checks from the HTML app', async (t) => {
  const request = await fixture(t, async () => { throw new Error('unavailable'); });
  const response = await request('/api/v1/sample');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true });
  for (const url of ['/api/v1/missing', '/health/missing']) {
    const missing = await request(url);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { code: 'NOT_FOUND' });
  }
  const down = await request('/health/ready');
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), { code: 'SERVICE_UNAVAILABLE' });
});

test('localhost bookmarks keep one canonical origin for browser keys', async (t) => {
  const request = await fixture(t);
  const res = await request('/folders/abc?tab=members', { host: 'localhost:4180' });
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'http://127.0.0.1:4180/folders/abc?tab=members');
  assert.equal((await request('/', { host: 'example.org' })).status, 421);
  assert.equal((await request('/api/v1/sample', { origin: 'https://example.org' })).status, 403);
});
